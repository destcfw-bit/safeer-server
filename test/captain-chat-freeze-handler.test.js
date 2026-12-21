import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import freeze from '../captain-chat-freeze.cjs';
const source=readFileSync(new URL('../features.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('export async function processGreenEvent('),source.indexOf('export async function reactionPair(')).replace('export async function','async function')+';this.run=processGreenEvent;';
test('actual handler freezes text, recharge commands, media and edits before other moderation or money',async()=>{
 for(const provider of ['DROPCODE_CONNECT','GREEN']){
 for(const type of ['textMessage','imageMessage','audioMessage','videoMessage','documentMessage','editedMessage','reactionMessage']){
 let saved=false,deleted=false,claimed=false,deletes=0,sends=0;
 const context={captainFreeze:freeze,cleanSlateCutoverMs:async()=>0,eventMsFromPayload:()=>Date.now(),
 greenPublicSettings:async()=>({enabled:true,groupId:'g@g.us'}),inventorySourceAccess:()=>({allowed:true,north:false}),getParallelComparisonMode:async()=>({enabled:false}),
 normPhone:x=>String(x),isWahaLid:()=>false,findCaptainByPhone:async()=>({id:1,chat_frozen:true,chat_freeze_started_at:'2026-12-21',protect_from_group_removal:true}),
 reactionEmoji:()=> '👍',setEventStatus:async()=>{},
 db:{query:async(sql,args)=>{
  if(sql.startsWith('SELECT 1 FROM captain_chat_freeze_messages'))return{rowCount:saved?1:0};
  if(sql.includes('FROM captain_chat_freeze_periods'))return{rowCount:1};
  if(sql.startsWith('INSERT INTO captain_chat_freeze_messages')){saved=true;return{rowCount:1}};
  if(sql.startsWith('SELECT deleted'))return{rows:[{deleted}]};
  if(sql.startsWith('UPDATE captain_chat_freeze_messages SET deleted')){deleted=true;return{rowCount:1}};
  if(sql.startsWith('UPDATE captain_chat_freeze_messages SET notice_reserved')){if(claimed)return{rowCount:0};claimed=true;return{rowCount:1}};
  throw Error('Unexpected SQL '+sql)
 }},
 deleteNorthPolicyReply:async p=>{assert.equal(saved,true);assert.equal(p.idMessage,type==='editedMessage'?'original':'m1');deletes++;return{deleted:true}},
 greenDeletePolicyMessage:async(_group,id)=>{assert.equal(saved,true);assert.equal(id,type==='editedMessage'?'original':'m1');deletes++;return{deleted:true}},
 northPolicyApi:async(_payload,_path,_method,body)=>{assert.equal(body.chatId,'g@g.us');assert.equal(body.text,freeze.NOTICE);sends++},
 greenSend:async(group,text)=>{assert.equal(group,'g@g.us');assert.equal(text,freeze.NOTICE);sends++}
 };
 runInNewContext(code,context);
 const payload={idMessage:'m1',_abshirProvider:provider,senderData:{chatId:'g@g.us',sender:'0790000000'},messageData:{typeMessage:type,textMessageData:{textMessage:'!شحن'},editedMessageData:{stanzaId:'original'}}};
 const result=await context.run(payload);assert.equal(result.blocked,true);assert.equal(result.reason,'captain_frozen');
 assert.equal(deletes,type==='reactionMessage'?0:1);assert.equal(sends,type==='reactionMessage'?0:1);
 await context.run(payload);assert.equal(deletes,type==='reactionMessage'?0:1);assert.equal(sends,type==='reactionMessage'?0:1);
 }}
});
test('freeze action is captain-scoped and requires authorized management',()=>{
 const legacy=readFileSync(new URL('../legacy.js',import.meta.url),'utf8');
 const action=legacy.split('case "setCaptainChatFreeze":{')[1].split('case "setCaptainGroupProtection"')[0];
 assert.match(action,/verify\(args\[0\],\["admin","accountant"\]\)/);
 assert.match(action,/setFreeze\(db,captainId,args\[2\],me.sub\)/);
 assert.doesNotMatch(action,/ledger_entries|createMovement|setBalance/);
 const ui=readFileSync(new URL('../Accountant.html',import.meta.url),'utf8');
 assert.match(ui,/toggleCaptainChatFreeze/);assert.match(ui,/إلغاء التجميد/);
});
