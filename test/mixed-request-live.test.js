import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {enforceMixedRequest,mixedRequestBlocked,isMixedRequestText} from '../mixed-request-policy.js';
const features=readFileSync(new URL('../features.js',import.meta.url),'utf8');
const processCode=features.slice(features.indexOf('export async function processGreenEvent('),features.indexOf('export async function reactionPair(')).replace('export async function','async function')+'\nthis.process=processGreenEvent;';
test('live mixed producer request is deleted before normal moderation or accounting, while history sends no deletes',async()=>{
 let deleted=0,normal=0,state={};const statuses=[];
 const context={
  cleanSlateCutoverMs:async()=>0,eventMsFromPayload:p=>Number(p.timestamp)*1000,
  greenPublicSettings:async()=>({enabled:true,groupId:'test@g.us'}),inventorySourceAccess:()=>({allowed:true,north:false}),
  getParallelComparisonMode:async()=>({enabled:false}),msgText:md=>md.textMessageData?.textMessage||'',
  normPhone:x=>String(x),isWahaLid:()=>false,findCaptainByPhone:async()=>({id:1,phone:'0791111111'}),
  targetId:md=>md.stanzaId||'',parseFare:text=>/السعر\s*10/u.test(text)?{fare:10}:null,
  enforceMixedRequest,mixedRequestBlocked,isMixedRequestText,
  eventById:async()=>({raw_payload:{_abshirMixedRequestBlocked:state}}),
  db:{query:async(_sql,params)=>{state=JSON.parse(params[1]);return {rows:[],rowCount:1}}},
  greenDeletePolicyMessage:async()=>{assert.equal(state.blocked,true);deleted++;return {deleted:true}},
  setEventStatus:async(...args)=>statuses.push(args),
  moderateSilentChat:async()=>{normal++;return {handled:true,deleted:false}},cancellationAuthorized:async()=>false
 };
 runInNewContext(processCode,context);
 const payload={idMessage:'mixed-1',timestamp:Date.parse('2026-12-21T10:00Z')/1000,senderData:{chatId:'test@g.us',sender:'0791111111'},messageData:{typeMessage:'textMessage',textMessageData:{textMessage:'السعر 10 اوردر وراكب'}}};
 const first=await context.process(payload);
 assert.equal(first.blocked,true);assert.equal(first.deleted,true);assert.equal(deleted,1);assert.equal(normal,0);
 await context.process(payload);assert.equal(deleted,1);
 state={};await context.process({...payload,idMessage:'recovery'},{safeRecovery:true});assert.equal(deleted,1);
 state={};await context.process({...payload,idMessage:'order',messageData:{...payload.messageData,textMessageData:{textMessage:'السعر 10 اوردر'}}});
 assert.equal(normal,1);assert.equal(deleted,1);
 assert.ok(statuses.some(x=>x[1]==='blocked'));
});
