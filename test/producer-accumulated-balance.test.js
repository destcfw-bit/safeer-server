import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {calculatePayout,payoutWindow} from '../automatic-payouts.js';
import {producerPolicyAt} from '../producer-balance-policy.js';
import {reconcileProducerPayouts} from '../weekly-payout-policy.js';
import {initAutomaticPayouts,reviewAutomaticPayout} from '../payout-service.js';
const now=new Date('2026-12-18T10:00:00Z'),policy=producerPolicyAt(now);
test('producer transfers accumulated work, protects recharge and retains exactly 1.500',()=>{
 const row={id:1,status:'active',production_count:1,consumption_count:0,current_balance:'128',cutoff_balance:'128',recharge_balance:'100',cutoff_recharge_balance:'100',weekly_work_balance:'8'};
 const p=calculatePayout(row,policy);
 assert.equal(p.proposedAmount,'26.500');assert.equal(p.policyReserve,'1.500');assert.equal(p.proposedAvailableBalance,'101.500');
 assert.equal(calculatePayout({...row,current_balance:'138'},policy).proposedAmount,'36.500');
 assert.equal(calculatePayout({...row,current_balance:'101.5'},policy).proposedAmount,'0.000');
 assert.equal(calculatePayout({...row,current_balance:'101.501'},policy).proposedAmount,'0.001');
 assert.equal(calculatePayout({...row,consumption_count:1},policy).proposedAmount,'0.000');
 assert.equal(calculatePayout({...row,funding_unresolved_count:1},policy).proposedAmount,'0.000');
 assert.equal(calculatePayout(row,producerPolicyAt(new Date('2026-12-17T10:00Z'))).proposedAmount,'7.000');
});
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('current producer repricing, complete transfer and retained-balance database protection',{skip:!url},async t=>{
 t.mock.timers.enable({apis:['Date'],now});
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(u.hostname));
 const schema='producer_accum_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');
 const w=payoutWindow(now);let seq=0;
 async function cap(name){
  const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES($1,$2,'active') RETURNING id",[name,'078'+String(++seq).padStart(7,'0')])).rows[0].id;
  for(const [amount,type,at] of [[100,'RECHARGE','2026-11-29T10:00Z'],[20,'PRODUCTION','2026-11-30T10:00Z'],[8,'PRODUCTION','2026-12-16T10:00Z']])
   await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,$2,$3,'credit',$4,'{\"type\":\"ORDER\"}')",[id,amount,type,at]);
  return id;
 }
 async function item(id,status='reserved'){
  return (await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,status,funding_version,weekly_policy_version) VALUES($1,$2,'PRODUCER',7,1,$3,2,1) RETURNING id",[w.periodKey,id,status])).rows[0].id;
 }
 try{
  await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);
  const pending=await cap('pending'),missing=await cap('missing'),paid=await cap('paid'),kept=await cap('kept'),cancelled=await cap('cancelled'),held=await cap('held');
  const ids=[pending,missing,paid,kept,cancelled,held];
  await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at,snapshots) VALUES($1,$2,$3,$4,$5::jsonb)",[w.periodKey,w.startAt,w.cutoffAt,w.listVisibleAt,JSON.stringify(ids.map(id=>({captainId:id,classification:'PRODUCER'})))]);
  const pendingItem=await item(pending),paidItem=await item(paid,'transferred'),keptItem=await item(kept,'kept'),cancelledItem=await item(cancelled,'cancelled'),heldItem=await item(held);
  await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status) VALUES($1,5,'pending')",[held]);
  const historyIds=[paidItem,keptItem,cancelledItem];
  const history=(await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[historyIds])).rows;
  const ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
  const period=(await db.query('SELECT * FROM automatic_payout_periods')).rows;
  await Promise.all([reconcileProducerPayouts(db,now),reconcileProducerPayouts(db,now)]);
  const read=async id=>(await db.query('SELECT * FROM automatic_payout_items WHERE captain_id=$1',[id])).rows[0];
  assert.equal((await read(pending)).amount,'26.500');assert.equal((await read(missing)).amount,'26.500');assert.equal((await read(held)).amount,'21.500');
  assert.equal((await read(pending)).reserve_amount,'1.500');
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);
  assert.deepEqual((await db.query('SELECT * FROM automatic_payout_periods')).rows,period);
  assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[historyIds])).rows,history);
  assert.equal((await db.query("SELECT * FROM audit_logs WHERE action='payout.producer_balance_v1'")).rowCount,3);
  await assert.rejects(reviewAutomaticPayout(db,pendingItem,{action:'transferred',expectedAmount:'7'},now),/تغيّر مبلغ/);
  const c=await db.connect();
  try{
   await c.query('BEGIN');await c.query("UPDATE automatic_payout_items SET amount=27,status='transferred' WHERE id=$1",[pendingItem]);
   await assert.rejects(c.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,created_at) VALUES($1,-27,'WITHDRAWAL','debit','automatic_payout',$2,$3)",[pending,String(pendingItem),now]),/payout_weekly_work_protected/);
  }finally{await c.query('ROLLBACK');c.release()}
  await Promise.all([reviewAutomaticPayout(db,pendingItem,{action:'transferred',expectedAmount:'26.500'},now),reviewAutomaticPayout(db,pendingItem,{action:'transferred',expectedAmount:'26.500'},now)]);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(pendingItem)])).rowCount,1);
  assert.equal((await db.query('SELECT SUM(amount)::text total FROM ledger_entries WHERE captain_id=$1',[pending])).rows[0].total,'101.500');
  assert.equal((await read(held)).amount,'21.500');
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});

