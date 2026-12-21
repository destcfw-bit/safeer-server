import test from 'node:test';
import assert from 'node:assert/strict';
import freeze from '../captain-chat-freeze.cjs';
test('freeze state changes are strict, reversible, idempotent and do not touch money',async()=>{
 let frozen=false,periods=0,ended=0,released=0;const sqls=[];
 const client={query:async(sql,args)=>{sqls.push(sql);
  if(sql.startsWith('SELECT id,chat_frozen'))return {rows:[{id:1,chat_frozen:frozen}]};
  if(sql.startsWith('INSERT INTO captain_chat_freeze_periods'))periods++;
  if(sql.startsWith('UPDATE captain_chat_freeze_periods'))ended++;
  if(sql.startsWith('UPDATE captains SET chat_frozen'))frozen=args[1];
  return {rows:[],rowCount:1};
 },release:()=>released++};
 const db={connect:async()=>client};
 await assert.rejects(freeze.setFreeze(db,1,'true','admin'),/غير صالحة/);
 assert.equal(released,0);
 await freeze.setFreeze(db,1,true,'admin');await freeze.setFreeze(db,1,true,'admin');
 assert.equal(frozen,true);assert.equal(periods,1);
 await freeze.setFreeze(db,1,false,'admin');assert.equal(frozen,false);assert.equal(ended,1);
 assert.equal(released,3);assert.doesNotMatch(sqls.join('\n'),/ledger|balance|movement|settlement|DELETE/i);
});
test('freeze notice follows confirmed deletion, retries once, and never sends during history or on reactions',async()=>{
 let deleted=false,reserved=false,deletes=0,notices=0;const calls=[];
 const db={query:async(sql)=>{
  calls.push(sql);
  if(sql.startsWith('SELECT deleted'))return{rows:[{deleted}]};
  if(sql.startsWith('UPDATE captain_chat_freeze_messages SET deleted')){deleted=true;return{rowCount:1}};
  if(sql.startsWith('UPDATE captain_chat_freeze_messages SET notice_reserved')){
   if(reserved)return{rowCount:0};reserved=true;return{rowCount:1}
  }
  throw Error(sql);
 }};
 const target={group:'test@g.us',id:'m1'},io={
  deleteMessage:async()=>{deletes++;return{deleted:true}},
  sendNotice:async text=>{assert.equal(deleted,true);assert.equal(text,'❄️ أنت مجمّد، راجع الإدارة');notices++}
 };
 await freeze.moderateFrozenMessage(db,{...target,live:false},io);
 await freeze.moderateFrozenMessage(db,{...target,deletable:false},io);assert.equal(calls.length,0);
 await freeze.moderateFrozenMessage(db,target,io);await freeze.moderateFrozenMessage(db,target,io);
 assert.equal(deletes,1);assert.equal(notices,1);
 deleted=false;reserved=false;
 await assert.rejects(freeze.moderateFrozenMessage(db,target,{...io,deleteMessage:async()=>({deleted:false})}),/not confirmed/);
 assert.equal(notices,1);assert.equal(deleted,false);assert.equal(reserved,false);
});
test('period checks preserve pre-freeze events and keep already blocked messages blocked after thaw',async()=>{
 const captain={id:1,chat_frozen:false,chat_freeze_started_at:'2026-12-21T10:00Z'};
 let marked=false;const db={query:async(sql,args)=>{
  if(sql.includes('FROM captain_chat_freeze_messages'))return{rowCount:marked?1:0};
  const at=new Date(args[1]).getTime();return {rowCount:at>=Date.parse('2026-12-21T10:00Z')&&at<Date.parse('2026-12-21T11:00Z')?1:0};
 }};
 const args={captain,group:'g@g.us',id:'m'};
 assert.equal(await freeze.freezeForMessage(db,{...args,eventAt:Date.parse('2026-12-21T09:00Z')}),false);
 assert.equal(await freeze.freezeForMessage(db,{...args,eventAt:Date.parse('2026-12-21T10:30Z')}),true);
 assert.equal(await freeze.freezeForMessage(db,{...args,eventAt:Date.parse('2026-12-21T12:00Z')}),false);
 marked=true;assert.equal(await freeze.freezeForMessage(db,{...args,eventAt:Date.parse('2026-12-21T12:00Z')}),true);
});
