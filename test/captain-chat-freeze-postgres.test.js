import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import freeze from '../captain-chat-freeze.cjs';
const url=process.env.PAYOUT_TEST_DATABASE_URL;
test('PostgreSQL freeze/thaw and notification reservation are atomic',{skip:!url},async()=>{
 const parsed=new URL(url);assert.match(parsed.pathname,/_payout_test$/);assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const pg=await import('pg');const Pool=pg.default.Pool;
 const schema='chat_freeze_'+randomUUID().replaceAll('-','');const admin=new Pool({connectionString:url});await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public');const db=new Pool({connectionString:parsed.toString()});
 try{
  await db.query('CREATE TABLE captains(id BIGSERIAL PRIMARY KEY,updated_at TIMESTAMPTZ DEFAULT NOW())');
  const source=readFileSync(new URL('../db.js',import.meta.url),'utf8');
  const migration=source.slice(source.indexOf('ALTER TABLE captains ADD COLUMN IF NOT EXISTS chat_frozen'),source.indexOf(');',source.indexOf('CREATE TABLE IF NOT EXISTS captain_chat_freeze_messages'))+2);
  await db.query(migration);
  const id=(await db.query('INSERT INTO captains DEFAULT VALUES RETURNING id')).rows[0].id;
  await Promise.all([freeze.setFreeze(db,id,true,'admin'),freeze.setFreeze(db,id,true,'admin')]);
  assert.equal((await db.query('SELECT 1 FROM captain_chat_freeze_periods WHERE ended_at IS NULL')).rowCount,1);
  const cap=(await db.query('SELECT * FROM captains WHERE id=$1',[id])).rows[0];
  assert.equal(cap.chat_frozen,true);
  assert.equal(await freeze.freezeForMessage(db,{captain:cap,group:'g@g.us',id:'1',eventAt:Date.now()}),true);
  await freeze.recordBlockedMessage(db,{captainId:id,group:'g@g.us',id:'1'});
  await db.query("UPDATE captain_chat_freeze_messages SET deleted=TRUE WHERE message_id='1'");
  let sent=0;
  const io={deleteMessage:async()=>{throw Error('already deleted')},sendNotice:async()=>{sent++}};
  await Promise.all([freeze.moderateFrozenMessage(db,{group:'g@g.us',id:'1'},io),freeze.moderateFrozenMessage(db,{group:'g@g.us',id:'1'},io)]);
  assert.equal(sent,1);
  await freeze.setFreeze(db,id,false,'admin');
  const thawed=(await db.query('SELECT * FROM captains WHERE id=$1',[id])).rows[0];
  assert.equal(thawed.chat_frozen,false);assert.equal((await db.query('SELECT 1 FROM captain_chat_freeze_periods WHERE ended_at IS NULL')).rowCount,0);
  assert.equal(await freeze.freezeForMessage(db,{captain:thawed,group:'g@g.us',id:'1',eventAt:Date.now()}),true);
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
