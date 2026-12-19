import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import {payoutWindow} from '../automatic-payouts.js';
import {initAutomaticPayouts,payoutBalances} from '../payout-service.js';
import {registerPayoutShare} from '../payout-share.js';

const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('shared keep endpoint releases the hold once, preserves ledger and enforces share scope',{skip:!url},async()=>{
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(u.hostname));
 const schema='shared_keep_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});
 await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 process.env.JWT_SECRET='isolated-shared-keep-regression-only';
 const {db,initDb}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');
 const w=payoutWindow(),app=Fastify();let seq=0;
 async function makeItem(period=w.periodKey,amount='7.000'){
  const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES('Keep Test',$1,'active') RETURNING id",['078'+String(++seq).padStart(7,'0')])).rows[0].id;
  await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,20,'PRODUCTION','credit',$2,'{\"type\":\"ORDER\"}')",[id,new Date(new Date(w.cutoffAt).getTime()-86400000)]);
  const item=(await db.query("INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,funding_version,weekly_policy_version,producer_policy_version) VALUES($1,$2,'PRODUCER',$3,1.5,2,1,1) RETURNING id",[period,id,amount])).rows[0].id;
  return {captain:id,item};
 }
 try{
  await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);
  const uid=(await db.query("INSERT INTO users(username,password_hash,role) VALUES('keep-test-admin','test-only','admin') RETURNING id")).rows[0].id;
  await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at) VALUES($1,$2,$3,$3)",[w.periodKey,w.startAt,w.cutoffAt]);
  const prior=payoutWindow(new Date(new Date(w.cutoffAt).getTime()-86400000));
  await db.query("INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at) VALUES($1,$2,$3,$3)",[prior.periodKey,prior.startAt,prior.cutoffAt]);
  const first=await makeItem(),wrong=await makeItem(prior.periodKey),race=await makeItem(w.periodKey,'18.500');
  const staff={preHandler:async(req,reply)=>{if(req.headers['x-test-admin']!=='yes')return reply.code(403).send({error:'forbidden'});req.user={sub:uid}}};
  registerPayoutShare(app,{db,staff,groupName:'Test'});await app.ready();
  const created=await app.inject({method:'POST',url:'/api/automatic-payouts/share',headers:{'x-test-admin':'yes'}});
  assert.equal(created.statusCode,200);
  const auth={authorization:'Bearer '+created.json().path.split('#')[1]};
  const request=(id,endpoint='keep',headers=auth,amount='7.000')=>app.inject({method:'POST',url:'/api/payout-transfer/'+id+'/'+endpoint,headers,payload:{expectedAmount:amount}});
  assert.equal((await request(first.item,'keep',{})).statusCode,403);
  assert.equal((await request(wrong.item)).statusCode,404);
  assert.equal((await request(first.item,'keep',auth,'7.001')).statusCode,409);
  assert.equal((await db.query('SELECT status FROM automatic_payout_items WHERE id=$1',[first.item])).rows[0].status,'reserved');
  const before=await payoutBalances(db,first.captain),ledger=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
  const results=await Promise.all([request(first.item),request(first.item)]);
  assert.ok(results.every(r=>r.statusCode===200));
  assert.equal(results.filter(r=>r.json().already).length,1);
  const after=await payoutBalances(db,first.captain);
  assert.equal(after.total,before.total);assert.equal(after.reserved,'0');
  assert.equal(Number(after.available)-Number(before.available),7);
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,ledger);
  assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='payout.kept' AND entity_id=$1",[String(first.item)])).rowCount,1);
  assert.equal((await db.query('SELECT ledger_entry_id FROM automatic_payout_items WHERE id=$1',[first.item])).rows[0].ledger_entry_id,null);
  const raced=await Promise.all([request(race.item,'keep',auth,'18.500'),request(race.item,'confirm',auth,'18.500')]);
  assert.equal(raced.filter(r=>r.statusCode===200).length,1);
  assert.equal(raced.filter(r=>r.statusCode===409).length,1);
  const racedItem=(await db.query('SELECT status FROM automatic_payout_items WHERE id=$1',[race.item])).rows[0];
  const debits=(await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND reference_type='automatic_payout'",[race.captain])).rowCount;
  assert.equal(debits,racedItem.status==='transferred'?1:0);
  await app.inject({method:'DELETE',url:'/api/automatic-payouts/share',headers:{'x-test-admin':'yes'}});
  assert.equal((await request(first.item)).statusCode,403);
 }finally{await app.close();await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
