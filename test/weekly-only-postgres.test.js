import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import fs from 'node:fs/promises';import pg from 'pg';
import {calculatePayout} from '../automatic-payouts.js';import {payoutFundingRows} from '../payout-funding.js';import {initAutomaticPayouts,reviewAutomaticPayout,listAutomaticPayouts,payoutBalances} from '../payout-service.js';import {reconcileWeeklyPayouts,weeklyPayoutHealth} from '../weekly-payout-policy.js';
test('weekly earned cap excludes top-ups and old work independently',()=>{
 const base={id:1,status:'active',production_count:1,current_balance:'112',cutoff_balance:'112',recharge_balance:'10',cutoff_recharge_balance:'10',weekly_work_balance:'2'};
 assert.equal(calculatePayout(base).proposedAmount,'1.000');assert.equal(calculatePayout({...base,weekly_work_balance:'0'}).proposedAmount,'0.000');
 assert.equal(calculatePayout({...base,consumption_count:1,weekly_work_balance:'15'}).proposedAmount,'10.500');
 assert.equal(calculatePayout({...base,weekly_work_balance:undefined}).proposedAmount,'0.000');
});
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('closed-week correction and payment preserve historical balances on PostgreSQL',{skip:!url},async t=>{
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(u.hostname));const schema='weekly_only_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb,reverseLedgerEntry}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');const now=new Date('2026-12-10T21:00Z'),cutoff=new Date('2026-12-10T17:00Z');let seq=0;const caps={};
 async function entry(id,amount,type,date='2026-12-09T10:00Z',metadata={type:'ORDER'}){return(await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",[id,amount,type,amount>=0?'credit':'debit',date,metadata])).rows[0].id}
 async function cap(name,work=20,cost=0){const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES($1,$2,'active') RETURNING id",[name,'078'+String(++seq).padStart(7,'0')])).rows[0].id;caps[name]=id;await entry(id,100,'PRODUCTION','2026-11-30T10:00Z');await entry(id,10,'RECHARGE');if(work)await entry(id,work,'PRODUCTION');if(cost)await entry(id,-cost,'CONSUMPTION');return id}
 async function item(name,amount,period='2026-12-10',status='reserved',classification='PRODUCER'){return(await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,status,funding_version) VALUES($1,$2,$3,$4,1,$5,2) RETURNING id",[period,caps[name],classification,amount,status])).rows[0].id}
 try{await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);
 await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at) VALUES('2026-12-03','2026-11-26T17:00Z','2026-12-03T17:00Z','2026-12-03T21:00Z'),('2026-12-10','2026-12-03T17:00Z','2026-12-10T17:00Z','2026-12-10T21:00Z')");
 await cap('producer');await cap('mixed',20,5);await cap('old-only',0);await cap('paid');await cap('cancelled');await cap('kept');await cap('late');await entry(caps.late,300,'PRODUCTION','2026-12-10T18:00Z');await cap('reverse');const toReverse=await entry(caps.reverse,10,'PRODUCTION');await reverseLedgerEntry({entryId:toReverse,reason:'cancel current week work'});await cap('small',2);await cap('prior-paid');await entry(caps['prior-paid'],-30,'WITHDRAWAL');
 const producer=await item('producer',99),old=await item('producer',10,'2026-12-03'),mixed=await item('mixed',80,'2026-12-10','reserved','MIXED'),none=await item('old-only',99),small=await item('small',99),late=await item('late',99);
 const paid=await item('paid',19,'2026-12-03','transferred'),cancelled=await item('cancelled',19,'2026-12-10','cancelled'),kept=await item('kept',19,'2026-12-10','kept');
 const untouched=(await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[[paid,cancelled,kept]])).rows,ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
 await t.test('source sums use only signed weekly work and exclude post-cutoff work and recharge',async()=>{
  const funds=await payoutFundingRows(db,Object.values(caps),cutoff);assert.equal(funds.get(String(caps.producer)).weekly_work_balance,'20.000');assert.equal(funds.get(String(caps.mixed)).weekly_work_balance,'15.000');assert.equal(funds.get(String(caps['old-only'])).weekly_work_balance,'0');assert.equal(funds.get(String(caps.late)).weekly_work_balance,'20.000');assert.equal(funds.get(String(caps.reverse)).weekly_work_balance,'20.000');assert.equal(funds.get(String(caps.small)).weekly_work_balance,'2.000');assert.equal(funds.get(String(caps['prior-paid'])).weekly_work_balance,'20.000');
 });
 await t.test('concurrent correction releases old holds and reduces current holds once without ledger changes',async()=>{
  await Promise.all([reconcileWeeklyPayouts(db,now),reconcileWeeklyPayouts(db,now)]);
  const get=async id=>(await db.query('SELECT * FROM automatic_payout_items WHERE id=$1',[id])).rows[0];assert.equal((await get(old)).status,'kept');assert.equal((await get(producer)).amount,'19.000');assert.equal((await get(mixed)).amount,'10.500');assert.equal((await get(none)).status,'cancelled');assert.equal((await get(late)).amount,'19.000');assert.equal((await get(small)).amount,'1.000');
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items WHERE id=ANY($1::bigint[]) ORDER BY id',[[paid,cancelled,kept]])).rows,untouched);
  const count=(await db.query("SELECT 1 FROM audit_logs WHERE action='payout.weekly_only'")).rowCount;await reconcileWeeklyPayouts(db,now);assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.weekly_only'")).rowCount,count);
  const list=await listAutomaticPayouts(db,{now});assert.ok(list.rows.filter(r=>r.status==='reserved').every(r=>r.period_key==='2026-12-10'));assert.equal((await weeklyPayoutHealth(db)).status,'completed');
 });
 await t.test('database guard and stale clicks cannot transfer old earnings; valid current amount posts once',async()=>{
  await assert.rejects(db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,created_at) VALUES($1,-10,'WITHDRAWAL','debit','automatic_payout',$2,$3)",[caps.producer,String(old),now]),/payout_weekly_period_invalid/);
  await db.query('UPDATE automatic_payout_items SET amount=30 WHERE id=$1',[producer]);
  await assert.rejects(db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,created_at) VALUES($1,-30,'WITHDRAWAL','debit','automatic_payout',$2,$3)",[caps.producer,String(producer),now]),/payout_weekly_work_protected/);
  await db.query('UPDATE automatic_payout_items SET amount=19 WHERE id=$1',[producer]);
  await assert.rejects(reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'99.000'},now),/تغيّر مبلغ/);
  await Promise.all([reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'19.000'},now),reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'19.000'},now)]);
  assert.equal((await payoutBalances(db,caps.producer)).total,'111.000');assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(producer)])).rowCount,1);
 });
 await t.test('rollover releases previous pending holds and paid/cancel/keep history remains intact',async()=>{
  const before=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;await reconcileWeeklyPayouts(db,new Date('2026-12-17T21:00Z'));assert.equal((await payoutBalances(db,caps.mixed)).reserved,'0');const list=await listAutomaticPayouts(db,{now:new Date('2026-12-17T21:00Z')});assert.equal(list.rows.filter(r=>r.status==='reserved').length,0);assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,before);
 });
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
