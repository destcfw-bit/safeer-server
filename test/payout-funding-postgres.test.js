import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {calculatePayout,previewAutomaticPayouts} from '../automatic-payouts.js';
import {payoutFundingRows} from '../payout-funding.js';
import {initAutomaticPayouts,reconcileRechargeReservations,reserveAutomaticPayouts,reviewAutomaticPayout,payoutBalances,listAutomaticPayouts,payoutFundingHealth} from '../payout-service.js';
const basic={weekly_work_balance:"100000",id:1,status:'active',production_count:1,consumption_count:1,current_balance:'25.000',cutoff_balance:'25.000',recharge_balance:'10.000',cutoff_recharge_balance:'10.000'};
test('mixed net work remains outside automatic payouts',()=>{const r=calculatePayout(basic);assert.equal(r.proposedAmount,'0.000');assert.equal(r.eligibleBalance,'15.000');assert.equal(r.protectedRechargeBalance,'10.000');assert.equal(r.policyReserve,'4.500')});
test('capital cannot create minimum eligibility and later recharge cannot increase payout',()=>{
 assert.equal(calculatePayout({...basic,current_balance:'100',cutoff_balance:'100',recharge_balance:'99',cutoff_recharge_balance:'99'}).proposedAmount,'0.000');
 assert.equal(calculatePayout({...basic,current_balance:'125',recharge_balance:'110'}).proposedAmount,'0.000');
 assert.equal(calculatePayout({...basic,production_count:1,consumption_count:0}).proposedAmount,'14.000');
 assert.equal(calculatePayout({...basic,funding_unresolved_count:1}).blocked,'funding_needs_review');
});
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('funding-source accounting and pending-reservation correction on isolated PostgreSQL',{skip:!url},async t=>{
 // Keep implicit startup reconciliation in the fixture week, regardless of the CI calendar.
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-10T21:00:00Z')});
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1','[::1]'].includes(u.hostname));
 const schema='funding_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb,reverseLedgerEntry}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');
 const cutoff=new Date('2026-12-10T17:00Z'),open=new Date('2026-12-10T21:00Z'),cap={};let phone=0;
 async function entry(id,amount,type,reference=null,date='2026-12-09T08:00Z',metadata={type:'ORDER'}){return (await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',[id,amount,type,amount>=0?'credit':'debit',reference,date,metadata])).rows[0].id}
 async function captain(name,production=20,consumption=5,recharge=10){const id=(await db.query("INSERT INTO captains(name,phone,status,payout_identifier) VALUES($1,$2,'active','test') RETURNING id",[name,'079'+String(++phone).padStart(7,'0')])).rows[0].id;cap[name]=id;if(production)await entry(id,production,'PRODUCTION');if(consumption)await entry(id,-consumption,'CONSUMPTION');if(recharge)await entry(id,recharge,'RECHARGE');return id}
 try{
 await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);await db.query("UPDATE automatic_payout_control SET enabled_at='2026-12-08'");
 await captain('mixed');await captain('producer',20,0,100);await captain('below',1,2,20);await captain('paid');await captain('refund',20,5,0);await captain('chain',20,5,0);await captain('code',20,5,0);await captain('late',20,5,0);await captain('prior-paid');
 const refill=await entry(cap.refund,10,'RECHARGE');await reverseLedgerEntry({entryId:refill,reason:'cancelled top-up'});
 const chain=await entry(cap.chain,10,'RECHARGE');const rv=await reverseLedgerEntry({entryId:chain,reason:'refund'});await reverseLedgerEntry({entryId:rv.entry.id,reason:'refund cancelled'});
 await entry(cap.code,10,'MANUAL_CREDIT','recharge_code');await entry(cap.late,100,'RECHARGE',null,'2026-12-10T18:00Z');await entry(cap['prior-paid'],-7,'WITHDRAWAL');
 await t.test('net recharge, reversal chains, code credits, prior payments and cutoff reconcile',async()=>{
  const f=await payoutFundingRows(db,Object.values(cap),cutoff);
  assert.equal(Number(f.get(String(cap.mixed)).recharge_balance),10);assert.equal(Number(f.get(String(cap.refund)).recharge_balance),0);assert.equal(Number(f.get(String(cap.refund)).cutoff_recharge_balance),0);
  assert.equal(Number(f.get(String(cap.chain)).recharge_balance),10);assert.equal(Number(f.get(String(cap.code)).recharge_balance),10);
  assert.equal(Number(f.get(String(cap.late)).recharge_balance),100);assert.equal(Number(f.get(String(cap.late)).cutoff_recharge_balance),0);
  assert.equal(Number(f.get(String(cap['prior-paid'])).current_balance)-Number(f.get(String(cap['prior-paid'])).recharge_balance),8);
  const preview=await previewAutomaticPayouts(db,cutoff);assert.equal(preview.rows.find(r=>r.captainId===String(cap.mixed)).proposedAmount,'0.000');assert.equal(preview.rows.find(r=>r.captainId===String(cap['prior-paid'])).proposedAmount,'0.000');
 });
 await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at) VALUES('2026-12-10','2026-12-03T17:00Z',$1,$2)",[cutoff,open]);
 async function old(name,amount,classification='MIXED',status='reserved'){return (await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,payout_identifier,status) VALUES('2026-12-10',$1,$2,$3,1,'test',$4) RETURNING id",[cap[name],classification,amount,status])).rows[0].id}
 const mixed=await old('mixed',17.5),producer=await old('producer',119,'PRODUCER'),below=await old('below',13.3),paid=await old('paid',17.5,'MIXED','transferred');
 const paidBefore=(await db.query('SELECT * FROM automatic_payout_items WHERE id=$1',[paid])).rows[0];
 const ledgerBefore=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
 await t.test('concurrent correction reduces/cancels pending holds only, without ledger changes',async()=>{
  assert.equal((await listAutomaticPayouts(db,{now:open})).rows.filter(r=>r.status==='reserved').length,0);
  await Promise.all([reconcileRechargeReservations(db),reconcileRechargeReservations(db)]);
  assert.equal((await db.query('SELECT status FROM automatic_payout_items WHERE id=$1',[mixed])).rows[0].status,'kept');
  assert.equal((await db.query('SELECT amount FROM automatic_payout_items WHERE id=$1',[producer])).rows[0].amount,'19.000');
  assert.equal((await db.query('SELECT status FROM automatic_payout_items WHERE id=$1',[below])).rows[0].status,'kept');
  assert.deepEqual((await db.query('SELECT * FROM automatic_payout_items WHERE id=$1',[paid])).rows[0],paidBefore);
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledgerBefore);
  assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.recharge_excluded'")).rowCount,1);
  assert.equal((await db.query("SELECT 1 FROM automatic_payout_notifications WHERE kind='recharge_excluded_v2'")).rowCount,1);
  assert.equal((await payoutFundingHealth(db)).status,'completed');
  await initAutomaticPayouts(db);assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.recharge_excluded'")).rowCount,1);
 });
 await t.test('mixed stale confirmations stay rejected and corrected producer pays once',async()=>{
  await assert.rejects(reviewAutomaticPayout(db,mixed,{action:'transferred',expectedAmount:'17.500'},open),/payout_already_reviewed/);
  await assert.rejects(reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'119.000'},open),/تغيّر مبلغ/);
  await Promise.all([reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'19.000'},open),reviewAutomaticPayout(db,producer,{action:'transferred',expectedAmount:'19.000'},open)]);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(producer)])).rowCount,1);
  const b=await payoutBalances(db,cap.producer);assert.equal(b.total,'101.000');assert.equal(b.reserved,'0');
 });
 await t.test('spending cannot turn protected recharge into a paid withdrawal',async()=>{
  // The original legacy producer hold is 19 earned dinars; later work spending leaves only 18 earned.
  await captain('spend-producer',20,0,100);const spendId=await old('spend-producer',19,'PRODUCER');await db.query('UPDATE automatic_payout_items SET funding_version=2,weekly_policy_version=1 WHERE id=$1',[spendId]);
  await entry(cap['spend-producer'],-2,'CONSUMPTION',null,'2026-12-10T18:00Z');
  await assert.rejects(reviewAutomaticPayout(db,spendId,{action:'transferred',expectedAmount:'19.000'},open),/رصيد الشحن محمي/);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE reference_type='automatic_payout' AND reference_id=$1",[String(spendId)])).rowCount,0);
 });
 await t.test('database guard blocks an old writer from withdrawing recharge directly',async()=>{
  await assert.rejects(entry(cap.below,-5,'WITHDRAWAL','automatic_payout'),/payout_recharge_protected/);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND reference_type='automatic_payout'",[cap.below])).rowCount,0);
 });
 await t.test('future reservations use earned basis and new funding version from the start',async()=>{
  await captain('next-mixed',0,0,0);await entry(cap['next-mixed'],20,'PRODUCTION',null,'2026-12-15T08:00Z');await entry(cap['next-mixed'],-5,'CONSUMPTION',null,'2026-12-15T08:00Z');await entry(cap['next-mixed'],100,'RECHARGE',null,'2026-12-15T08:00Z');
  await reserveAutomaticPayouts(db,new Date('2026-12-17T17:00Z'),{floorAmount:0});
  const row=(await db.query("SELECT amount,funding_version FROM automatic_payout_items WHERE captain_id=$1",[cap['next-mixed']])).rows[0];assert.equal(row,undefined);
 });
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});


