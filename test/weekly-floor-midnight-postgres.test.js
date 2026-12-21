import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {initAutomaticPayouts} from '../payout-service.js';
import {weeklyFloorWindowForPeriod,runWeeklyFloorScheduler} from '../weekly-floors.js';
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('midnight floor transition delays charging, includes transition activity, and deduplicates old-provider floors',{skip:!url},async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-21T10:00Z')});
 const u=new URL(url);assert.match(u.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(u.hostname));
 const schema='floor_midnight_'+randomUUID().replaceAll('-',''),admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 u.searchParams.set('options','-csearch_path='+schema+',public');process.env.DATABASE_URL=u.toString();process.env.PGSSL='disable';
 const {db,initDb}=await import('../db.js');const {ensureWithdrawalTables}=await import('../withdrawal-service.js');
 let phone=0;
 async function cap(name,at){
  const id=(await db.query("INSERT INTO captains(name,phone,status) VALUES($1,$2,'active') RETURNING id",[name,'078'+String(++phone).padStart(7,'0')])).rows[0].id;
  await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at) VALUES($1,20,'RECHARGE','credit','2026-12-15T10:00Z')",[id]);
  await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,0.25,'PRODUCTION','credit',$2,'{\"type\":\"ORDER\"}')",[id,at]);return id;
 }
 try{
  await initDb();await ensureWithdrawalTables();await initAutomaticPayouts(db);
  await db.query("UPDATE automatic_payout_control SET enabled_at='2026-12-15T00:00Z'");
  const old=weeklyFloorWindowForPeriod('2026-12-17');
  await db.query("INSERT INTO weekly_floor_runs(period_key,scheduled_at,start_at,status) VALUES($1,$2,$3,'completed')",[old.periodKey,old.scheduledAt,old.startAt]);
  const gap=await cap('transition activity','2026-12-16T15:00Z'),legacy=await cap('already charged','2026-12-23T12:00Z');
  const existing=(await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,description,metadata,created_at) VALUES($1,-0.75,'WEEKLY_DEDUCTION','debit','weekly_floor_wednesday_noon','2026-12-24','existing floor','{\"type\":\"WEEKLY_FLOOR\",\"weekEnd\":\"2026-12-24\"}','2026-12-23T09:00Z') RETURNING *",[legacy])).rows[0];
  const policy={floorAmount:0.75};
  await runWeeklyFloorScheduler(db,new Date('2026-12-23T09:00Z'),policy);
  await runWeeklyFloorScheduler(db,new Date('2026-12-23T20:59:59.999Z'),policy);
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND entry_type='WEEKLY_DEDUCTION'",[gap])).rowCount,0);
  assert.equal((await db.query("SELECT 1 FROM weekly_floor_runs WHERE period_key='2026-12-24'")).rowCount,0);
  const midnight=new Date('2026-12-23T21:00Z');
  await Promise.all([runWeeklyFloorScheduler(db,midnight,policy),runWeeklyFloorScheduler(db,midnight,policy)]);
  await runWeeklyFloorScheduler(db,new Date('2026-12-24T08:00Z'),policy);
  const charged=(await db.query("SELECT * FROM ledger_entries WHERE captain_id=$1 AND entry_type='WEEKLY_DEDUCTION'",[gap])).rows;
  assert.equal(charged.length,1);assert.equal(charged[0].amount,'-0.750');assert.equal(charged[0].created_at.toISOString(),midnight.toISOString());
  assert.equal(charged[0].metadata.source,'THURSDAY_MIDNIGHT');
  assert.equal((await db.query("SELECT 1 FROM ledger_entries WHERE captain_id=$1 AND entry_type='WEEKLY_DEDUCTION'",[legacy])).rowCount,1);
  assert.deepEqual((await db.query('SELECT * FROM ledger_entries WHERE id=$1',[existing.id])).rows[0],existing);
  assert.equal((await db.query("SELECT status FROM weekly_floor_items WHERE period_key='2026-12-24' AND captain_id=$1",[legacy])).rows[0].status,'existing');
  assert.equal((await db.query("SELECT scheduled_at FROM weekly_floor_runs WHERE period_key='2026-12-17'")).rows[0].scheduled_at.toISOString(),old.scheduledAt);
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
