import {applyWeeklyFloorPeriod,weeklyFloorWindow,weeklyFloorReport,runWeeklyFloorScheduler} from '../weekly-floors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import {payoutListHealth,initAutomaticPayouts,reserveAutomaticPayouts,reviewAutomaticPayout,payoutBalances,listAutomaticPayouts,setPayoutPreference,runPayoutScheduler,validateReceipt} from '../payout-service.js';
import {registerPayoutRoutes,payoutDashboard,deliverPayoutNotifications,runPayoutTick} from '../payout-routes.js';

const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('weekly payouts on isolated PostgreSQL, including concurrency and legacy writers',{skip:!url},async t=>{
 // Keep implicit startup reconciliation in the fixture week, regardless of the CI calendar.
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-10T21:00:00Z')});
 const parsed=new URL(url);assert.match(parsed.pathname,/_payout_test$/);assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname));
 const schema='payout_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=parsed.toString();process.env.PGSSL='disable';
 const {db,initDb,createMovement,createMovementBatch,reverseLedgerEntry,setCaptainBalanceExact}=await import('../db.js');
 const {ensureWithdrawalTables,requestCaptainWithdrawal,setWithdrawalControl}=await import('../withdrawal-service.js');
 const {initAdminWithdrawalsSchema}=await import('../admin-withdrawals.js');
 const repo=new URL('../',import.meta.url).pathname.split('/').filter(Boolean).at(-1),safeer=repo==='safeer-server';
 const policy={floorAmount:safeer?1:.75,floorConsumersOnly:safeer};
 const cutoff=new Date('2026-12-10T17:00:00Z'),friday=new Date('2026-12-10T18:00:00Z'),at='2026-12-09T08:00:00Z';
 let app;
 try{
 await initDb();await ensureWithdrawalTables();await initAdminWithdrawalsSchema(db);await initAutomaticPayouts(db);await initAutomaticPayouts(db);
 await db.query("UPDATE automatic_payout_control SET enabled_at='2026-12-08T00:00:00Z'");
 const uid=(await db.query("INSERT INTO users(username,password_hash,role) VALUES('payout-admin','isolated-test','admin') RETURNING id")).rows[0].id;
 const cap={};let phone=0;
 async function entry(id,amount,type='RECHARGE',date=at,metadata={},reference=null){return (await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata,reference_type) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',[id,amount,type,amount>=0?'credit':'debit',date,metadata,reference])).rows[0].id}
 async function captain(name,balance,production=1,consumption=0,status='active'){
  const id=(await db.query("INSERT INTO captains(name,phone,status,payout_identifier) VALUES($1,$2,$3,'test-cliq') RETURNING id",[name,'079'+String(++phone).padStart(7,'0'),status])).rows[0].id;cap[name]=id;
  const earnedOpening=balance-production+consumption;await entry(id,earnedOpening,earnedOpening>=0?'PRODUCTION':'CONSUMPTION',production>0?'2026-12-08T08:00:00Z':'2026-11-30T08:00:00Z',{type:'ORDER'});if(production)await entry(id,production,'PRODUCTION',at,{type:'ORDER'});if(consumption)await entry(id,-consumption,'CONSUMPTION',at,{type:'PASSENGER'});return id;
 }
 await captain('race',10);await captain('producer',10);await captain('mixed',10,1,1);await captain('consumer',10,0,1);await captain('inactive',10,0,0);await captain('negative',-2);await captain('frozen',10,1,0,'frozen');await captain('disabled',10,1,0,'disabled');
 await captain('accumulate',10);await setPayoutPreference(db,cap.accumulate,'accumulate');
 await captain('minimum',6+(safeer?0:.75));await captain('below',5.999+(safeer?0:.75));
 await captain('mixed-minimum',7.143+policy.floorAmount,1,1);await captain('rounding',10.001+policy.floorAmount,1,1);
 await captain('late-income',10);await entry(cap['late-income'],20,'PRODUCTION','2026-12-10T17:00:01Z',{type:'ORDER'});
 await captain('late-spend',10);await entry(cap['late-spend'],-2,'CONSUMPTION','2026-12-10T17:00:01Z',{type:'ORDER'});
 await captain('missing-cliq',10);await db.query('UPDATE captains SET payout_identifier=NULL WHERE id=$1',[cap['missing-cliq']]);
 await captain('kept',10);await captain('cancelled',10);await captain('old-request',10);await captain('old-settlement',10);
 await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status) VALUES($1,5,'pending')",[cap['old-request']]);
 const ws=(await db.query("INSERT INTO weekly_settlements(week_start,week_end) VALUES('2026-11-27','2026-12-03') RETURNING id")).rows[0].id;
 await db.query("INSERT INTO weekly_settlement_items(settlement_id,captain_id,production,consumption,net,amount_due,status) VALUES($1,$2,10,0,10,10,'due')",[ws,cap['old-settlement']]);
 await captain('reversed-floor',10,1,1);const reversedFloor=await entry(cap['reversed-floor'],-policy.floorAmount,'WEEKLY_DEDUCTION','2026-12-09T08:30:00Z',{type:'WEEKLY_FLOOR',weekEnd:'2026-12-10'});await reverseLedgerEntry({entryId:reversedFloor,createdBy:uid,reason:'intentional isolated floor reversal'});
 await captain('legacy-no-week',10,1,1);await entry(cap['legacy-no-week'],-policy.floorAmount,'WEEKLY_DEDUCTION','2026-12-09T09:00:00Z',{type:'WEEKLY_FLOOR'});
 await captain('existing-floor',10,1,1);await entry(cap['existing-floor'],-policy.floorAmount,'WEEKLY_DEDUCTION','2026-12-10T00:00:00+03:00',{type:'WEEKLY_FLOOR',weekEnd:'2026-12-10'});
 const originalCount=(await db.query('SELECT COUNT(*)::int n FROM ledger_entries')).rows[0].n;
 await t.test('activation never back-charges a completed historical week',async()=>{assert.equal((await reserveAutomaticPayouts(db,new Date('2026-12-04'),policy)).reason,'before_activation');assert.equal((await db.query('SELECT COUNT(*)::int n FROM ledger_entries')).rows[0].n,originalCount)});
 await t.test('Wednesday noon catch-up applies missing fees before reservation and preserves prior/reversed fees',async()=>{
  const tick=await runPayoutTick(db,new Date('2026-12-10T16:00:00Z'),{policy,ready:async()=>false});assert.equal(tick.payouts,null);
  const [a,b]=await Promise.all([applyWeeklyFloorPeriod(db,weeklyFloorWindow(cutoff),policy,cutoff),applyWeeklyFloorPeriod(db,weeklyFloorWindow(cutoff),policy,cutoff)]);
  assert.equal(a.status,'completed');assert.equal(b.status,'completed');
  assert.equal((await db.query('SELECT COUNT(*)::int n FROM automatic_payout_periods')).rows[0].n,0);
  const report=await weeklyFloorReport(db,'2026-12-10');assert.equal(report.run.status,'completed');
  const old=report.items.find(i=>String(i.captain_id)===String(cap['existing-floor']));assert.equal(old.status,'existing');assert.equal(report.items.find(i=>String(i.captain_id)===String(cap['legacy-no-week'])).status,'existing');
  assert.equal(report.items.find(i=>String(i.captain_id)===String(cap['reversed-floor'])).status,'reversed');
  const consumer=(await db.query("SELECT amount,created_at FROM ledger_entries WHERE captain_id=$1 AND reference_type='weekly_floor_wednesday_noon'",[cap.consumer])).rows;
  assert.equal(consumer.length,1);assert.equal(consumer[0].amount,(-policy.floorAmount).toFixed(3));assert.equal(consumer[0].created_at.toISOString(),'2026-12-09T09:00:00.000Z');
  for(const name of ['inactive','disabled'])assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND reference_type='weekly_floor_wednesday_noon'",[cap[name]])).rowCount,0);
  assert.equal((await applyWeeklyFloorPeriod(db,weeklyFloorWindow(cutoff),policy,cutoff)).newlyApplied,0);
 });
 let result;
 await t.test('two simultaneous scheduler ticks commit exactly one atomic period',async()=>{
  const simultaneous=await Promise.allSettled([entry(cap.race,-2,'CONSUMPTION','2026-12-10T17:00:01Z',{type:'ORDER'}),reserveAutomaticPayouts(db,cutoff,policy),reserveAutomaticPayouts(db,cutoff,policy)]);
  const funds=await payoutBalances(db,cap.race);assert.ok(Number(funds.total)>=Number(funds.reserved));
  const results=simultaneous.slice(1).map(r=>{assert.equal(r.status,'fulfilled');return r.value});assert.equal(results.filter(r=>r.already).length,1);result=results.find(r=>!r.already);
 });
 const snapshot=name=>result.snapshots.find(x=>x.captainId===String(cap[name]));
 const item=async name=>(await db.query('SELECT * FROM automatic_payout_items WHERE captain_id=$1 ORDER BY id LIMIT 1',[cap[name]])).rows[0];
 await t.test('classification and each group floor are applied before reserve/minimum',async()=>{
  assert.equal(snapshot('producer').classification,'PRODUCER');assert.equal(snapshot('producer').proposedAmount,safeer?'9.000':'8.250');assert.equal(snapshot('producer').floorCharged,'0.000');
  assert.equal(snapshot('mixed').classification,'MIXED');assert.equal(snapshot('mixed').proposedAmount,'0.000');
  assert.equal(snapshot('consumer').classification,'CONSUMER');assert.equal(snapshot('consumer').proposedAmount,'0.000');assert.equal(snapshot('consumer').floorCharged,'0.000');
  for(const name of ['inactive','negative','frozen','disabled','accumulate','old-request','old-settlement'])assert.equal(snapshot(name).proposedAmount,'0.000',name);
  assert.equal(snapshot('below').proposedAmount,'4.999');assert.equal(snapshot('minimum').proposedAmount,'5.000');assert.equal(snapshot('mixed-minimum').proposedAmount,'0.000');assert.equal(snapshot('rounding').proposedAmount,'0.000');
  assert.equal(snapshot('late-income').proposedAmount,safeer?'9.000':'8.250');assert.equal(snapshot('late-spend').proposedAmount,safeer?'7.000':'6.250');
  assert.equal(snapshot('existing-floor').floorCharged,'0.000');assert.equal(snapshot('missing-cliq').requiresPayoutDetails,true);
  assert.equal((await db.query("SELECT COUNT(*)::int n FROM ledger_entries WHERE captain_id=$1 AND metadata->>'type'='WEEKLY_FLOOR'",[cap['existing-floor']])).rows[0].n,1);
 });
 await t.test('existing Friday periods advance without repeating financial operations',async()=>{
  const ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,items=(await db.query('SELECT * FROM automatic_payout_items ORDER BY id')).rows;
  await db.query("UPDATE automatic_payout_periods SET visible_at='2026-12-10T21:00Z' WHERE period_key='2026-12-10'");
  await initAutomaticPayouts(db);await initAutomaticPayouts(db);
  assert.equal((await db.query("SELECT visible_at FROM automatic_payout_periods WHERE period_key='2026-12-10'")).rows[0].visible_at.toISOString(),'2026-12-10T18:00:00.000Z');
  assert.equal((await listAutomaticPayouts(db,{now:new Date('2026-12-10T17:59:59.999Z')})).rows.length,0);
  await assert.rejects(reviewAutomaticPayout(db,(await item('producer')).id,{action:'transferred',userId:uid},new Date('2026-12-10T17:59:59.999Z')),/payout_list_not_open/);
  assert.equal((await payoutListHealth(db,friday)).listOpen,true);
  assert.equal((await payoutListHealth(db,friday)).schedule,'Thursday 21:00 Asia/Amman');
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);
  assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items ORDER BY id')).rows,items);
 });
 await t.test('Thursday 21:00 visibility, producer-first sorting and captain ownership',async()=>{
  assert.equal((await listAutomaticPayouts(db,{now:cutoff})).rows.length,0);
  const fridayRows=(await listAutomaticPayouts(db,{now:friday})).rows;assert.ok(fridayRows.length>0);
  let mixed=false,last=Infinity;for(const r of fridayRows){if(r.classification==='MIXED'&&!mixed){mixed=true;last=Infinity}assert.ok(!mixed||r.classification==='MIXED');assert.ok(Number(r.amount)<=last);last=Number(r.amount)}
  assert.equal((await listAutomaticPayouts(db,{captainId:cap.producer,now:cutoff})).rows.length,1);
  await assert.rejects(reviewAutomaticPayout(db,(await item('producer')).id,{action:'transferred',userId:uid},cutoff),/payout_list_not_open/);
 });
 await t.test('all debit writers, manual batch, exact-balance edits and reversals respect holds',async()=>{
  const id=cap.producer,funds=await payoutBalances(db,id),held=funds.reserved;
  await assert.rejects(entry(id,-(Number(funds.available)+.001),'CONSUMPTION'),/automatic_payout_funds_reserved/);
  await assert.rejects(createMovement({captainId:id,kind:'consumption',amount:Number(funds.available)+.001}),/automatic_payout_funds_reserved/);
  await assert.rejects(setCaptainBalanceExact({captainId:id,targetBalance:Number(held)-.001,createdBy:uid,reason:'test'}),/automatic_payout_funds_reserved/);
  await assert.rejects(createMovementBatch({captainId:id,movements:[{kind:'consumption',amount:.5},{kind:'consumption',amount:Number(funds.available)}]}),/automatic_payout_funds_reserved/);
  assert.equal((await payoutBalances(db,id)).reserved,held);assert.equal((await payoutBalances(db,id)).total,funds.total);
  const credit=(await db.query("SELECT id FROM ledger_entries WHERE captain_id=$1 AND entry_type='PRODUCTION' ORDER BY id",[id])).rows[0].id;
  await assert.rejects(reverseLedgerEntry({entryId:credit,createdBy:uid,reason:'test hold'}),/automatic_payout_funds_reserved/);
  await entry(id,-Number(funds.available),'CONSUMPTION','2026-12-11T10:00:00Z',{type:'ORDER'});assert.equal((await payoutBalances(db,id)).available,'0.000');
 });
 const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1UAAAAASUVORK5CYII=';
 await t.test('receipt input rejects scripts, wrong signatures and oversized payloads',async()=>{
  assert.equal(validateReceipt(png).mime,'image/png');for(const bad of ['data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,ZmFrZQ==','x'.repeat(7*1024*1024+1)])assert.throws(()=>validateReceipt(bad));
 });
 await t.test('simultaneous transfer clicks post one debit and keep a receipt archive',async()=>{
  const x=await item('producer'),before=(await payoutBalances(db,cap.producer)).total;
  const results=await Promise.all([reviewAutomaticPayout(db,x.id,{action:'transferred',userId:uid,receipt:png},friday),reviewAutomaticPayout(db,x.id,{action:'transferred',userId:uid,receipt:png},friday)]);
  assert.equal(results.filter(r=>r.already).length,1);assert.equal((await db.query("SELECT COUNT(*)::int n FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(x.id)])).rows[0].n,1);
  const after=await payoutBalances(db,cap.producer);assert.equal(Math.round(Number(before)*1000)-Math.round(Number(x.amount)*1000),Math.round(Number(after.total)*1000));assert.equal(after.reserved,'0');
  const paid=await item('producer');assert.equal(paid.status,'transferred');assert.ok(paid.receipt_data);
  await assert.rejects(reviewAutomaticPayout(db,x.id,{action:'kept',userId:uid},friday),/payout_already_reviewed/);
  await assert.rejects(reverseLedgerEntry({entryId:paid.ledger_entry_id,createdBy:uid,reason:'test double spend'}),/automatic_payout_requires_reconciliation/);
 });
 await t.test('cancel and keep release reservations without ledger entries or a second debit',async()=>{
  for(const [name,action] of [['kept','kept'],['cancelled','cancelled']]){const x=await item(name),before=await payoutBalances(db,cap[name]);await reviewAutomaticPayout(db,x.id,{action,userId:uid},friday);await reviewAutomaticPayout(db,x.id,{action,userId:uid},friday);const after=await payoutBalances(db,cap[name]);assert.equal(after.total,before.total);assert.equal(after.reserved,'0');assert.equal((await item(name)).ledger_entry_id,null)}
  assert.equal((await reserveAutomaticPayouts(db,cutoff,policy)).already,true);assert.equal((await item('kept')).status,'kept');
 });
 await t.test('preference changes affect future cycles without releasing existing holds',async()=>{
  const before=await payoutBalances(db,cap.mixed);await setPayoutPreference(db,cap.mixed,'accumulate');assert.deepEqual(await payoutBalances(db,cap.mixed),before);await assert.rejects(setPayoutPreference(db,cap.mixed,'bad'),/invalid_payout_mode/);
  await setWithdrawalControl(true);await assert.rejects(requestCaptainWithdrawal(cap.producer,5,friday),/للمختلط/);
 });
 await t.test('notifications persist and deliver once even when retried',async()=>{
  await db.query("CREATE TABLE captain_notification_inbox(id BIGSERIAL PRIMARY KEY,captain_id BIGINT,kind TEXT,title TEXT,body TEXT,url TEXT)");
  const expected=(await db.query('SELECT COUNT(*)::int n FROM automatic_payout_notifications')).rows[0].n;assert.ok(expected>0);
  await Promise.all([deliverPayoutNotifications(db),deliverPayoutNotifications(db)]);await deliverPayoutNotifications(db);
  assert.equal((await db.query('SELECT COUNT(*)::int n FROM captain_notification_inbox')).rows[0].n,expected);
 });
 await t.test('authenticated API guards, receipts and captain preference ownership',async()=>{
  app=Fastify();const requireRoles=(...roles)=>async(req,reply)=>{const role=req.headers['x-test-role'];req.user={role,sub:uid,captainId:req.headers['x-captain-id']||cap.producer};if(!roles.includes(role))return reply.code(403).send({error:'forbidden'})};registerPayoutRoutes(app,{db,requireRoles});await app.ready();
  assert.equal((await app.inject({method:'POST',url:'/api/automatic-payouts/'+(await item('producer')).id+'/review',headers:{'x-test-role':'admin'},payload:{action:'transferred'}})).statusCode,409);
  for(const role of ['captain','none'])for(const path of ['/api/automatic-payouts','/api/automatic-payouts/dashboard','/api/automatic-payouts/floors'])assert.equal((await app.inject({url:path,headers:{'x-test-role':role}})).statusCode,403);
  const paid=await item('producer');assert.equal((await app.inject({url:'/api/automatic-payouts/'+paid.id+'/receipt',headers:{'x-test-role':'captain','x-captain-id':String(cap.mixed)}})).statusCode,404);
  const receipt=await app.inject({url:'/api/automatic-payouts/'+paid.id+'/receipt',headers:{'x-test-role':'captain','x-captain-id':String(cap.producer)}});assert.equal(receipt.statusCode,200);assert.match(receipt.headers['content-type'],/image\/png/);
  const response=await app.inject({url:'/api/captain/automatic-payouts',headers:{'x-test-role':'captain','x-captain-id':String(cap.mixed)}});assert.equal(response.json().mode,'accumulate');assert.ok(response.json().rows.every(r=>String(r.captain_id)===String(cap.mixed)));
  const denied=await app.inject({method:'POST',url:'/api/automatic-payouts/'+paid.id+'/review',headers:{'x-test-role':'captain'},payload:{action:'kept'}});assert.equal(denied.statusCode,403);
 });
 await t.test('actual profit uses posted income/cost/expense facts and excludes reservations',async()=>{
  const before=await payoutDashboard(db);await setPayoutPreference(db,cap.consumer,'accumulate');assert.equal((await payoutDashboard(db)).actualProfit,before.actualProfit);
  assert.ok(before.actualProfit!==null);const value=Number(before.actualProfit);
  await db.query("INSERT INTO admin_withdrawals(expense_date,category,title,reason,amount,request_id) VALUES('2026-12-11','operations','test','isolated test',2,$1)",[randomUUID()]);assert.equal(Number((await payoutDashboard(db)).actualProfit),Number((value-2).toFixed(3)));
  await db.query("INSERT INTO admin_withdrawals(expense_date,category,title,reason,amount,request_id) VALUES('2026-12-11','owner','test','isolated test',3,$1)",[randomUUID()]);assert.equal(Number((await payoutDashboard(db)).actualProfit),Number((value-2).toFixed(3)));
 });
 await t.test('conflicting fees block payout; other missing fees post once and resume safely',async()=>{
  for(const name of ['late-spend','race'])await entry(cap[name],policy.floorAmount,'RECHARGE','2026-12-12T12:00:00Z');
  await captain('bad-next-period',10,0,0);const id=cap['bad-next-period'];await entry(id,1,'PRODUCTION','2026-12-12T12:00:00Z',{type:'ORDER'});await entry(id,-1,'CONSUMPTION','2026-12-12T12:00:00Z',{type:'ORDER'});
  for(let i=0;i<2;i++)await entry(id,-policy.floorAmount,'WEEKLY_DEDUCTION','2026-12-16T12:00:00Z',{type:'WEEKLY_FLOOR',weekEnd:'2026-12-17'});
  await assert.rejects(reserveAutomaticPayouts(db,new Date('2026-12-17T17:00:00Z'),policy),/weekly_floor_incomplete/);
  assert.equal((await db.query("SELECT 1 FROM automatic_payout_periods WHERE period_key='2026-12-17'")).rowCount,0);
  let report=await weeklyFloorReport(db,'2026-12-17');assert.equal(report.run.status,'partial');assert.equal(report.items.find(i=>String(i.captain_id)===String(id)).status,'conflict');
  assert.equal((await applyWeeklyFloorPeriod(db,weeklyFloorWindow('2026-12-17T17:00:00Z'),policy,new Date('2026-12-17T17:00:00Z'))).newlyApplied,0);
  const extra=(await db.query("SELECT id FROM ledger_entries WHERE captain_id=$1 AND metadata->>'weekEnd'='2026-12-17' ORDER BY id DESC LIMIT 1",[id])).rows[0].id;
  await reverseLedgerEntry({entryId:extra,createdBy:uid,reason:'isolated duplicate fixture correction'});
  await runPayoutScheduler(db,new Date('2026-12-17T18:00:00Z'),policy);assert.equal((await db.query("SELECT 1 FROM automatic_payout_periods WHERE period_key='2026-12-17'")).rowCount,1);
  report=await weeklyFloorReport(db,'2026-12-17');assert.equal(report.run.status,'completed');
  assert.equal((await runPayoutScheduler(db,new Date('2026-12-17T18:00:00Z'),policy)).processed,0);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='weekly_floor_wednesday_noon' GROUP BY captain_id,reference_id HAVING COUNT(*)>1")).rowCount,0);
 });

 }finally{await app?.close();await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});


