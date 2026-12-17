import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {calculatePayout} from '../automatic-payouts.js';import {initAutomaticPayouts,backfillSmallProducerPayouts,producerMinimumHealth,payoutBalances,reviewAutomaticPayout,reserveAutomaticPayouts} from '../payout-service.js';
const base={weekly_work_balance:"100000",id:1,status:'active',production_count:1,consumption_count:0,current_balance:'2',cutoff_balance:'2'};
for(const [net,due] of [['1','0.000'],['1.001','0.001'],['2','1.000'],['5.999','4.999']])test('producer eligible net '+net+' pays '+due,()=>{assert.equal(calculatePayout({...base,current_balance:net,cutoff_balance:net}).proposedAmount,due)});
test('mixed minimum and recharge exclusion are preserved',()=>{
 assert.equal(calculatePayout({...base,consumption_count:1,current_balance:'6',cutoff_balance:'6'}).proposedAmount,'0.000');
 assert.equal(calculatePayout({...base,consumption_count:1,current_balance:'7.143',cutoff_balance:'7.143'}).proposedAmount,'0.000');
 assert.equal(calculatePayout({...base,current_balance:'101',cutoff_balance:'101',recharge_balance:'100',cutoff_recharge_balance:'100'}).proposedAmount,'0.000');
});
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('small-producer current-week backfill respects frozen classifications and prior decisions',{skip:!url},async t=>{
 // Keep implicit startup reconciliation in the fixture week, regardless of the CI calendar.
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-10T21:00:00Z')});
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1','[::1]'].includes(u.hostname));const schema='small_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');const cap={},snapshots=[];let phone=0;const now=new Date('2026-12-10T21:00Z');
 async function captain(name,earned=2,classification='PRODUCER',blocked='below_minimum'){
  const id=(await db.query("INSERT INTO captains(name,phone,status,payout_identifier) VALUES($1,$2,'active','test') RETURNING id",[name,'079'+String(++phone).padStart(7,'0')])).rows[0].id;cap[name]=id;
  await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,$2,'PRODUCTION','credit','2026-12-09T08:00Z','{\"type\":\"ORDER\"}')",[id,earned]);
  snapshots.push({captainId:String(id),classification,blocked});return id;
 }
 async function item(name,status,amount=5){return (await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,payout_identifier,status,funding_version,reviewed_at) VALUES('2026-12-10',$1,'PRODUCER',$2,1,'test',$3,2,CASE WHEN $3 IN ('kept','transferred') THEN NOW() ELSE NULL END) RETURNING id",[cap[name],amount,status])).rows[0].id}
 try{
 await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);await db.query("UPDATE automatic_payout_control SET enabled_at='2026-12-08'");
 await captain('one',1);await captain('one-fils',1.001);await captain('two',2);await captain('capital-only',.5);await captain('mixed',2,'MIXED');await captain('accumulate');await captain('legacy');await captain('inactive');await captain('cancelled',10);await captain('kept',10);await captain('paid',10);await captain('reserved',10);await captain('auto-cancelled',2,'PRODUCER',null);
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at) VALUES($1,100,'RECHARGE','credit','2026-12-09T08:00Z')",[cap['capital-only']]);
 await db.query("INSERT INTO automatic_payout_preferences(captain_id,mode) VALUES($1,'accumulate')",[cap.accumulate]);await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status) VALUES($1,5,'pending')",[cap.legacy]);await db.query("UPDATE captains SET status='disabled' WHERE id=$1",[cap.inactive]);
 await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at,snapshots) VALUES('2026-12-10','2026-12-03T17:00Z','2026-12-10T17:00Z','2026-12-10T21:00Z',$1)",[JSON.stringify(snapshots)]);
 const cancelled=await item('cancelled','cancelled'),kept=await item('kept','kept'),paid=await item('paid','transferred'),reserved=await item('reserved','reserved'),auto=await item('auto-cancelled','cancelled',10);
 await db.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.recharge_excluded','automatic_payout',$1,'{\"status\":\"cancelled\"}')",[String(auto)]);
 const prior=(await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[[cancelled,kept,paid,reserved]])).rows,ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
 await t.test('simultaneous backfills add small earned holds once and restore only system-owned cancellations',async()=>{
  await Promise.all([backfillSmallProducerPayouts(db,now),backfillSmallProducerPayouts(db,now)]);
  const get=async name=>(await db.query('SELECT * FROM automatic_payout_items WHERE captain_id=$1',[cap[name]])).rows[0];
  assert.equal((await get('two')).amount,'1.000');assert.equal((await get('one-fils')).amount,'0.001');assert.equal((await get('auto-cancelled')).status,'reserved');assert.equal((await get('auto-cancelled')).amount,'1.000');
  for(const name of ['one','capital-only','mixed','accumulate','legacy','inactive'])assert.equal(await get(name),undefined,name);
  assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[[cancelled,kept,paid,reserved]])).rows,prior);
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);
  assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.producer_minimum'")).rowCount,3);
  assert.equal((await db.query("SELECT 1 FROM automatic_payout_notifications WHERE kind='producer_minimum_v3'")).rowCount,3);
  assert.equal((await producerMinimumHealth(db,now)).status,'completed');await initAutomaticPayouts(db);
  assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.producer_minimum'")).rowCount,3);
 });
 await t.test('one-fils transfer is valid exactly once and leaves the retained dinar',async()=>{
  const id=(await db.query('SELECT id FROM automatic_payout_items WHERE captain_id=$1',[cap['one-fils']])).rows[0].id;
  await Promise.all([reviewAutomaticPayout(db,id,{action:'transferred',expectedAmount:'0.001'},now),reviewAutomaticPayout(db,id,{action:'transferred',expectedAmount:'0.001'},now)]);
  assert.equal((await payoutBalances(db,cap['one-fils'])).total,'1.000');assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(id)])).rowCount,1);
 });
 await t.test('database still rejects sub-five mixed amounts and zero producer amounts',async()=>{
  await assert.rejects(db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount) VALUES('2026-12-10',$1,'MIXED',4,0)",[cap.mixed]),/check constraint/);
  await assert.rejects(db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount) VALUES('2026-12-10',$1,'PRODUCER',0,0)",[cap.one]),/check constraint/);
 });
 await t.test('zero legacy dues cannot hide producers or mixed captains; positive dues remain blocked',async()=>{
  await captain('zero-legacy',360.75,'PRODUCER','legacy_pending');
  await captain('zero-mixed',20,'MIXED','legacy_pending');
  await captain('positive-legacy',30,'PRODUCER','legacy_pending');
  await captain('zero-accumulate',30,'PRODUCER','legacy_pending');
  await captain('zero-kept',30,'PRODUCER','legacy_pending');
  await captain('zero-recharge',.5,'PRODUCER','legacy_pending');
  const ws=(await db.query("INSERT INTO weekly_settlements(week_start,week_end) VALUES('2026-10-09','2026-10-15') RETURNING id")).rows[0].id;
  for(const name of ['zero-legacy','zero-mixed','positive-legacy','zero-accumulate','zero-kept','zero-recharge'])
   await db.query("INSERT INTO weekly_settlement_items(settlement_id,captain_id,production,net,amount_due,status) VALUES($1,$2,241,241,$3,'due')",[ws,cap[name],name==='positive-legacy'?5:0]);
  await db.query("INSERT INTO automatic_payout_preferences(captain_id,mode) VALUES($1,'accumulate')",[cap['zero-accumulate']]);await item('zero-kept','kept');
  await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at) VALUES($1,100,'RECHARGE','credit','2026-12-09T08:00Z')",[cap['zero-recharge']]);
  await db.query("UPDATE automatic_payout_periods SET snapshots=$1 WHERE period_key='2026-12-10'",[JSON.stringify(snapshots)]);
  await db.query("DELETE FROM system_settings WHERE key='producer_small_payouts_v4_2026-12-10'");
  await db.query("INSERT INTO system_settings(key,value) VALUES('producer_small_payouts_v3_2026-12-10',jsonb_build_object('status','completed')) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
  const before=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,legacy=(await db.query('SELECT * FROM weekly_settlement_items ORDER BY id')).rows;
  await Promise.all([backfillSmallProducerPayouts(db,now),backfillSmallProducerPayouts(db,now)]);
  const get=async name=>(await db.query("SELECT * FROM automatic_payout_items WHERE captain_id=$1 AND period_key='2026-12-10'",[cap[name]])).rows[0];
  assert.equal((await get('zero-legacy')).amount,'359.750');assert.equal(await get('zero-mixed'),undefined);
  for(const name of ['positive-legacy','zero-accumulate','zero-recharge'])assert.equal(await get(name),undefined,name);
  assert.equal((await get('zero-kept')).status,'kept');
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,before);
  assert.deepEqual((await db.query('SELECT * FROM weekly_settlement_items ORDER BY id')).rows,legacy);
  await backfillSmallProducerPayouts(db,now);assert.equal((await db.query("SELECT 1 FROM automatic_payout_items WHERE captain_id=$1",[cap['zero-legacy']])).rowCount,1);
 });
 await t.test('future weekly reservation starts with the producer threshold',async()=>{
  const id=await captain('next',0);await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,1.002,'PRODUCTION','credit','2026-12-15T08:00Z','{\"type\":\"ORDER\"}')",[id]);
  await reserveAutomaticPayouts(db,new Date('2026-12-17T17:00Z'),{floorAmount:0});assert.equal((await db.query("SELECT amount FROM automatic_payout_items WHERE captain_id=$1 AND period_key='2026-12-17'",[id])).rows[0].amount,'0.002');
 });
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});


