import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';import Fastify from 'fastify';
import {buildCaptainStatement,registerCaptainStatement,statementRange} from '../captain-statement.js';
test('statement validates calendar dates and uses whole Jordan days',()=>{
 assert.deepEqual(statementRange('2026-12-09','2026-12-10'),{from:'2026-12-09',to:'2026-12-10',start:'2026-12-08T21:00:00.000Z',end:'2026-12-10T21:00:00.000Z'});
 for(const [a,b] of [['2026-02-30','2026-03-01'],['2026-02-29',''],['2026-12-10','2026-12-09'],['bad','']])assert.throws(()=>statementRange(a,b),/invalid_date_range/);
});
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('read-only captain statements reconcile opening, each movement, selected closing and current balance',{skip:!url},async t=>{
 const parsed=new URL(url);assert.match(parsed.pathname,/_payout_test$/);assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname));
 const schema='statement_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public');const db=new pg.Pool({connectionString:parsed.toString()});let app;
 try{
 await db.query('CREATE TABLE captains(id bigint PRIMARY KEY,name text,phone text,status text); CREATE TABLE ledger_entries(id bigserial PRIMARY KEY,captain_id bigint,entry_type text,amount numeric(12,3),description text,created_at timestamptz,reference_type text,reference_id text,metadata jsonb,reversed_at timestamptz)');
 await db.query("INSERT INTO captains VALUES(1,'تجربة','0790000001','active')");
 const facts=[['2026-12-08T20:59:59.999Z',10,'RECHARGE'],['2026-12-08T21:00:00Z',5,'PRODUCTION'],['2026-12-09T09:00:00Z',-1.5,'WEEKLY_DEDUCTION'],['2026-12-09T10:00:00Z',-10,'CLEAN_START_RESET'],['2026-12-10T08:00:00Z',1.5,'REVERSAL'],['2026-12-10T20:59:59.999Z',.125,'MANUAL_CREDIT'],['2026-12-10T21:00:00Z',-3,'WITHDRAWAL']];
 for(const [date,value,type] of facts)await db.query('INSERT INTO ledger_entries(captain_id,entry_type,amount,created_at,metadata) VALUES(1,$1,$2,$3,$4)',[type,value,date,{}]);
 await db.query("UPDATE ledger_entries SET reversed_at='2026-12-10T08:00Z' WHERE entry_type='WEEKLY_DEDUCTION'");
 const original=(await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows;
 await t.test('both date boundaries, resets and reversals reconcile exactly to fils',async()=>{
  const d=await buildCaptainStatement(db,'1','2026-12-09','2026-12-10');assert.equal(d.opening_balance,10);assert.equal(d.closing_balance,5.125);assert.equal(d.current_balance,2.125);assert.deepEqual(d.totals,{credit:6.625,debit:11.5});assert.equal(d.rows.length,5);
  assert.deepEqual(d.rows.map(r=>[r.balance_before,r.running_balance]),[[10,15],[15,13.5],[13.5,3.5],[3.5,5],[5,5.125]]);
  assert.equal(d.opening_balance+d.totals.credit-d.totals.debit,d.closing_balance);
 });
 await t.test('unbounded dates start at zero, empty periods carry the prior balance',async()=>{
  const all=await buildCaptainStatement(db,'1');assert.equal(all.opening_balance,0);assert.equal(all.closing_balance,2.125);assert.equal(all.rows.length,7);
  const empty=await buildCaptainStatement(db,'1','2026-12-12','2026-12-12');assert.equal(empty.rows.length,0);assert.equal(empty.opening_balance,2.125);assert.equal(empty.closing_balance,2.125);assert.deepEqual(empty.totals,{credit:0,debit:0});
  const through=await buildCaptainStatement(db,'1',null,'2026-12-08');assert.equal(through.closing_balance,10);assert.equal(through.rows.length,1);
 });
 await t.test('route remains staff-only, rejects bad dates, and returns missing captains safely',async()=>{
  app=Fastify();registerCaptainStatement(app,{db,requireRoles:(...roles)=>async(req,reply)=>{if(!roles.includes(req.headers['x-role']))return reply.code(403).send({error:'forbidden'})}});
  assert.equal((await app.inject('/captains/1/statement')).statusCode,403);
  assert.equal((await app.inject({url:'/captains/1/statement',headers:{'x-role':'captain'}})).statusCode,403);
  assert.equal((await app.inject({url:'/captains/1/statement?from=2026-02-30',headers:{'x-role':'accountant'}})).statusCode,400);
  assert.equal((await app.inject({url:'/captains/999/statement',headers:{'x-role':'admin'}})).statusCode,404);
  const ok=await app.inject({url:'/captains/1/statement?from=2026-12-09&to=2026-12-10',headers:{'x-role':'accountant'}});assert.equal(ok.statusCode,200);assert.equal(ok.json().closing_balance,5.125);
 });
 assert.deepEqual((await db.query('SELECT * FROM ledger_entries ORDER BY id')).rows,original);
 }finally{await app?.close();await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
