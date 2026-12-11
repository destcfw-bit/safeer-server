import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('recharge preserves ownership, cancelled/used states and exactly-once credit under concurrent submissions',{skip:!url},async()=>{
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(u.hostname));const schema='recharge_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb,redeemRechargeCode}=await import('../db.js');
 try{await initDb();const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES('recharge-test','0790000001','active') RETURNING id")).rows[0].id,other=(await db.query("INSERT INTO captains(name,phone,status) VALUES('other','0790000002','active') RETURNING id")).rows[0].id;
 await db.query("INSERT INTO recharge_codes(code,amount,assigned_captain_id) VALUES('3ZWA-XQ6C-XYHH',10,$1),('SF-ABCD2345',5,$1),('ABSH-1234-ABCD',2,NULL)",[id]);await db.query("INSERT INTO recharge_codes(code,amount,status) VALUES('3ZWA-CANC-ELLE',20,'cancelled')");
 const results=await Promise.allSettled([redeemRechargeCode({captainId:id,code:'إرسال شحن الآن 3ZWA-XQ6C-XYHH'}),redeemRechargeCode({captainId:id,code:'3zwa-xq6c-xyhh'})]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.match(results.find(x=>x.status==='rejected').reason.message,/recharge_code_used/);
 await assert.rejects(redeemRechargeCode({captainId:other,code:'SF-ABCD2345'}),/recharge_code_for_other_captain/);
 await assert.rejects(redeemRechargeCode({captainId:id,code:'3ZWA-CANC-ELLE'}),/recharge_code_cancelled/);
 await assert.rejects(redeemRechargeCode({captainId:id,code:'3ZWA-AAAA-BBBB'}),/invalid_recharge_code/);
 await assert.rejects(redeemRechargeCode({captainId:id,code:'SF-ABCD2345 و ABSH-1234-ABCD'}),/invalid_recharge_code/);
 assert.equal((await db.query('SELECT SUM(amount)::text total FROM ledger_entries WHERE captain_id=$1',[id])).rows[0].total,'10.000');
 await redeemRechargeCode({captainId:id,code:'ABSH-1234-ABCD'});assert.equal((await db.query("SELECT COUNT(*)::int n FROM ledger_entries WHERE reference_type='recharge_code'")).rows[0].n,2);
 assert.equal((await db.query("SELECT status FROM recharge_codes WHERE code='SF-ABCD2345'")).rows[0].status,'active');assert.equal((await db.query("SELECT status FROM recharge_codes WHERE code='3ZWA-CANC-ELLE'")).rows[0].status,'cancelled');
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
