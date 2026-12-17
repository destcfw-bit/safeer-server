import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {calculatePayout,payoutWindow} from '../automatic-payouts.js';
import {closedWeekClassifications,releaseMixedReservations} from '../payout-classification.js';
import {initAutomaticPayouts,reserveAutomaticPayouts,listAutomaticPayouts,reviewAutomaticPayout} from '../payout-service.js';

test('mixed payouts use a manual request rather than automatic reservation',()=>{
 const row={id:1,status:'active',production_count:2,consumption_count:1,current_balance:'20',cutoff_balance:'20',weekly_work_balance:'20'};
 assert.equal(calculatePayout(row).proposedAmount,'0.000');
 assert.equal(calculatePayout(row).blocked,'manual_withdrawal');
 assert.equal(calculatePayout({...row,consumption_count:0}).proposedAmount,'19.000');
});

const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('producer-only list, mixed migration and 70% requests on PostgreSQL',{skip:!url},async t=>{
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['127.0.0.1','localhost'].includes(u.hostname));
 const schema='producer_only_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb}=await import('../db.js');
 const {ensureWithdrawalTables,captainWithdrawalData,requestCaptainWithdrawal,reviewWithdrawal,setWithdrawalControl,saveCaptainCliq}=await import('../withdrawal-service.js');
 const now=new Date('2026-12-10T21:00:00Z'),window=payoutWindow(now);let phone=0;
 async function cap(name,production=20,consumption=0){
  const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES($1,$2,'active') RETURNING id",[name,'079'+String(++phone).padStart(7,'0')])).rows[0].id;
  if(production)await entry(id,production,'PRODUCTION');if(consumption)await entry(id,-consumption,'CONSUMPTION');
  await saveCaptainCliq(id,'Test Bank','test-cliq');return id;
 }
 async function entry(id,amount,type,date='2026-12-08T10:00:00Z',extra={}){
  return(await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata,reference_type,reversed_entry_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',[id,amount,type,amount>0?'credit':'debit',date,{type:'ORDER'},extra.reference||null,extra.reversed||null])).rows[0].id;
 }
 async function item(captain,status='reserved',classification='MIXED',amount='7'){
  return(await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,status,funding_version,weekly_policy_version) VALUES($1,$2,$3,$4,3,$5,2,1) RETURNING id",[window.periodKey,captain,classification,amount,status])).rows[0].id;
 }
 try{
  await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);
  await db.query("UPDATE automatic_payout_control SET enabled_at='2026-12-01T00:00Z'");
  const producer=await cap('producer'),mixed=await cap('mixed',20,5),consumer=await cap('consumer',0,5),oldOnly=await cap('old-only',0);
  await entry(oldOnly,100,'PRODUCTION','2026-11-30T10:00Z');
  await entry(producer,-1,'CONSUMPTION','2026-12-10T18:00Z');
  await entry(mixed,100,'PRODUCTION','2026-12-10T18:00Z');
  await t.test('classification uses the closed week, not lifetime or current-week activity',async()=>{
   const classes=await closedWeekClassifications(db,now);assert.equal(classes.get(producer),'producer');assert.equal(classes.get(mixed),'both');assert.equal(classes.get(consumer),'consumer');assert.equal(classes.get(oldOnly),undefined);
   await reserveAutomaticPayouts(db,new Date(window.cutoffAt),{floorAmount:0});
   const pending=(await listAutomaticPayouts(db,{now})).rows.filter(r=>r.status==='reserved');assert.deepEqual(pending.map(r=>r.captain_id),[producer]);assert.equal(pending[0].classification,'PRODUCER');
  });
  const migrated=await cap('migration',20,5),paid=await cap('paid-history'),cancelled=await cap('cancel-history'),kept=await cap('kept-history');
  const pendingId=await item(migrated),paidId=await item(paid,'transferred'),cancelId=await item(cancelled,'cancelled'),keptId=await item(kept,'kept');
  await t.test('concurrent migration releases only unpaid mixed holds without changing ledger or terminal history',async()=>{
   const ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
   const ids=[paidId,cancelId,keptId],history=(await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[ids])).rows;
   await Promise.all([releaseMixedReservations(db),releaseMixedReservations(db)]);
   assert.equal((await db.query('SELECT status FROM automatic_payout_items WHERE id=$1',[pendingId])).rows[0].status,'kept');
   assert.equal((await db.query("SELECT COUNT(*)::int n FROM audit_logs WHERE action='payout.mixed_manual' AND entity_id=$1",[String(pendingId)])).rows[0].n,1);
   assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);
   assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[ids])).rows,history);
  });
  const manual=await cap('manual',20,10),rounding=await cap('rounding',10.001,0.001),closed=await cap('closed',20,10),noCliq=await cap('no-cliq',20,10);
  const recharge=await entry(manual,50,'RECHARGE');await entry(manual,-20,'REVERSAL','2026-12-08T11:00Z',{reversed:recharge});
  const uid=(await db.query("INSERT INTO users(username,password_hash,role) VALUES('test-admin','test','admin') RETURNING id")).rows[0].id;
  await t.test('manual control, mixed-only eligibility, protected net recharge and rounding',async()=>{
   await setWithdrawalControl(false);await assert.rejects(requestCaptainWithdrawal(closed,7,now),/مغلقة/);
   await setWithdrawalControl(true);await assert.rejects(requestCaptainWithdrawal(producer,1,now),/للمختلط/);await assert.rejects(requestCaptainWithdrawal(consumer,1,now),/للمختلط/);await assert.rejects(requestCaptainWithdrawal(oldOnly,1,now),/للمختلط/);
   await db.query('DELETE FROM captain_withdrawal_settings WHERE captain_id=$1',[noCliq]);await assert.rejects(requestCaptainWithdrawal(noCliq,7,now),/كليك/);
   const data=await captainWithdrawalData(manual,now);assert.equal(data.classification,'both');assert.equal(data.rechargeBalance,30);assert.equal(data.eligibleBalance,10);assert.equal(data.maximum,7);
   assert.equal((await captainWithdrawalData(rounding,now)).maximum,7);
   await assert.rejects(requestCaptainWithdrawal(manual,7.001,now),/المبلغ/);
  });
  await t.test('simultaneous requests create one hold, charge once on transfer, retain 30% and freeze classification',async()=>{
   const result=await Promise.allSettled([requestCaptainWithdrawal(manual,7,now),requestCaptainWithdrawal(manual,7,now)]);
   assert.equal(result.filter(r=>r.status==='fulfilled').length,1);const request=result.find(r=>r.status==='fulfilled').value;
   assert.equal((await db.query('SELECT classification_at_request FROM captain_withdrawal_requests WHERE id=$1',[request.id])).rows[0].classification_at_request,'both');
   const before=(await db.query('SELECT COUNT(*)::int n FROM ledger_entries WHERE captain_id=$1',[manual])).rows[0].n;
   await reviewWithdrawal(request.id,'transferred',uid);await assert.rejects(reviewWithdrawal(request.id,'transferred',uid),/مسبق/);
   assert.equal((await db.query('SELECT COUNT(*)::int n FROM ledger_entries WHERE captain_id=$1',[manual])).rows[0].n,before+1);
   const data=await captainWithdrawalData(manual,now);assert.equal(data.balance,33);assert.equal(data.eligibleBalance,3);assert.equal(data.maximum,0);
   await assert.rejects(requestCaptainWithdrawal(manual,1,now),/بالفعل/);
  });
  await t.test('spent funds cause approval to fail without a debit; cancelling is debit-free',async()=>{
   const id=await cap('spend',20,10),request=await requestCaptainWithdrawal(id,7,now);await entry(id,-5,'CONSUMPTION','2026-12-10T22:00Z');
   await assert.rejects(reviewWithdrawal(request.id,'transferred',uid),/لا يمكن تحويل/);
   assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND entry_type='WITHDRAWAL'",[id])).rowCount,0);
   await reviewWithdrawal(request.id,'cancelled',uid);assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND entry_type='WITHDRAWAL'",[id])).rowCount,0);
  });
  await t.test('stale mixed automatic actions and direct ledger writers cannot bypass the manual path',async()=>{
   const id=await cap('stale',20,10),legacy=await item(id);
   assert.equal((await listAutomaticPayouts(db,{now})).rows.some(r=>r.id===legacy),false);
   await db.query("UPDATE automatic_payout_items SET status='transferred' WHERE id=$1",[legacy]);
   await assert.rejects(db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,created_at) VALUES($1,-7,'WITHDRAWAL','debit','automatic_payout',$2,$3)",[id,String(legacy),now]),/payout_weekly_period_invalid/);
   await db.query("UPDATE automatic_payout_items SET status='reserved' WHERE id=$1",[legacy]);
   await assert.rejects(reviewAutomaticPayout(db,legacy,{action:'transferred',expectedAmount:'7'},now));
   assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND entry_type='WITHDRAWAL'",[id])).rowCount,0);
  });

  await t.test('carried mixed work remains eligible across an empty weekly close without changing ledger',async()=>{
   const carry=await cap('carry-forward',11.750,3.750);
   await entry(carry,9.750,'RECHARGE');
   const beforeClose=new Date('2026-12-17T16:59:59Z'),afterClose=new Date('2026-12-17T17:00:01Z');
   const ledgerBefore=(await db.query('SELECT * FROM ledger_entries WHERE captain_id=$1 ORDER BY id',[carry])).rows;
   for(const at of [beforeClose,afterClose]){
    const data=await captainWithdrawalData(carry,at);
    assert.equal(data.balance,17.750);
    assert.equal(data.rechargeBalance,9.750);
    assert.equal(data.eligibleBalance,8);
    assert.equal(data.classification,'both');
    assert.equal(data.maximum,5.6);
    assert.equal(data.minimum,5);
   }
   assert.deepEqual((await db.query('SELECT * FROM ledger_entries WHERE captain_id=$1 ORDER BY id',[carry])).rows,ledgerBefore);
   await assert.rejects(requestCaptainWithdrawal(carry,4.999,afterClose),/المبلغ/);
   await assert.rejects(requestCaptainWithdrawal(carry,5.601,afterClose),/المبلغ/);
   await assert.rejects(requestCaptainWithdrawal(carry,5.6001,afterClose),/المبلغ/);
   await requestCaptainWithdrawal(carry,5,afterClose);
   assert.equal((await captainWithdrawalData(carry,afterClose)).maximum,0);
  });
  await t.test('empty close retains producer automatic route and blocks consumers and recharge-only funds',async()=>{
   const at=new Date('2026-12-17T17:00:01Z');
   const p=await cap('carry-producer',10),c=await cap('carry-consumer',0,1),r=await cap('recharge-only',0);
   await entry(r,50,'RECHARGE');
   for(const id of [p,c,r])await assert.rejects(requestCaptainWithdrawal(id,5,at),/للمختلط/);
   assert.equal((await captainWithdrawalData(p,at)).classification,'producer');
   assert.equal((await captainWithdrawalData(c,at)).classification,'consumer');
   assert.equal((await captainWithdrawalData(r,at)).maximum,0);
  });
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});

