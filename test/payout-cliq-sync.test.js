import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

// Friday payouts read captains.payout_identifier first (payout-service.js). A CliQ saved through the
// withdrawal settings must reach that field, without ever overwriting payout details set by the admin.
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('captain and admin CliQ saves reach the Friday payout field',{skip:!url},async()=>{
 const parsed=new URL(url);assert.match(parsed.pathname,/_payout_test$/);assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname));
 const schema='cliq_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=parsed.toString();process.env.PGSSL='disable';
 const {db,initDb}=await import('../db.js');
 try{
  await initDb();
  let phone=0;
  const captain=async(name,method=null,identifier=null)=>(await db.query('INSERT INTO captains(name,phone,status,payout_method,payout_identifier) VALUES($1,$2,$3,$4,$5) RETURNING id',[name,'079'+String(++phone).padStart(7,'0'),'active',method,identifier])).rows[0].id;
  const payout=async id=>(await db.query('SELECT payout_method,payout_identifier,payout_name FROM captains WHERE id=$1',[id])).rows[0];

  // A captain who saved a CliQ before the sync existed: only the withdrawal settings hold it.
  const legacy=await captain('legacy');
  const adminSet=await captain('admin-bank','BANK','JO00BANK0001');
  await db.query(`CREATE TABLE captain_withdrawal_settings (captain_id BIGINT PRIMARY KEY REFERENCES captains(id), classification TEXT NOT NULL DEFAULT 'consumer', announcement_seen_at TIMESTAMPTZ, bank_name TEXT, cliq_alias TEXT)`);
  await db.query("INSERT INTO captain_withdrawal_settings(captain_id,bank_name,cliq_alias) VALUES($1,'Arab Bank','LEGACY01'),($2,'Arab Bank','OTHER01')",[legacy,adminSet]);

  const {ensureWithdrawalTables,saveCaptainCliq,adminUpdateCaptainCliq,captainWithdrawalData}=await import('../withdrawal-service.js');
  await ensureWithdrawalTables();
  const {initAutomaticPayouts}=await import('../payout-service.js');await initAutomaticPayouts(db);
  assert.deepEqual(await payout(legacy),{payout_method:'CLIQ',payout_identifier:'LEGACY01',payout_name:'legacy'},'backfill fills an empty payout field');
  assert.equal((await payout(adminSet)).payout_identifier,'JO00BANK0001','backfill never overwrites admin payout details');

  // Captain self-service save fills the empty payout field in the same transaction.
  const fresh=await captain('fresh');
  await saveCaptainCliq(fresh,'Arab Bank','FRESH77');
  assert.deepEqual(await payout(fresh),{payout_method:'CLIQ',payout_identifier:'FRESH77',payout_name:'fresh'});
  await assert.rejects(()=>saveCaptainCliq(fresh,'Arab Bank','CHANGED1'),/التعديل متاح للإدارة فقط/);
  assert.equal((await payout(fresh)).payout_identifier,'FRESH77','a rejected second save changes nothing');

  // Captain self-service save keeps admin-set payout details.
  const keep=await captain('keep','BANK','JO00BANK0002');
  await saveCaptainCliq(keep,'Arab Bank','KEEP001');
  assert.equal((await payout(keep)).payout_identifier,'JO00BANK0002');
  const shown=await captainWithdrawalData(keep);
  assert.equal(shown.payoutIdentifier,'JO00BANK0002','captain sees the destination the payout will actually use');
  assert.equal(shown.payoutMethod,'BANK');

  // Admin CliQ correction replaces a stale payout identifier, atomically with the settings row.
  await adminUpdateCaptainCliq(fresh,'Housing Bank','NEWCLIQ9');
  assert.equal((await payout(fresh)).payout_identifier,'NEWCLIQ9');
  assert.equal((await db.query('SELECT cliq_alias FROM captain_withdrawal_settings WHERE captain_id=$1',[fresh])).rows[0].cliq_alias,'NEWCLIQ9');
  await assert.rejects(()=>adminUpdateCaptainCliq(fresh,'Housing Bank','bad alias!'),/معرّف كليك غير صالح/);
  assert.equal((await payout(fresh)).payout_identifier,'NEWCLIQ9','invalid admin input changes nothing');
 }finally{
  await db.end();
  await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();
 }
});

