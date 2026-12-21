import test from 'node:test';
import assert from 'node:assert/strict';
import {isMixedRequestText,mixedRequestBlocked,enforceMixedRequest} from '../mixed-request-policy.js';
for(const text of ['السعر 10 اوردر وراكب','السعر ١٠ راكب وأوردر','10\nأوردر + راكب','السعر 20 اوردرين وراكبين','أُورْدَر و رَاكِب','اوردروراكب السعر 10','راكبواوردر السعر 10','order and passenger 10'])
 test('mixed request recognized: '+text,()=>assert.equal(isMixedRequestText(text),true));
for(const text of ['السعر 10 اوردرين','السعر 10 راكبين','السعر 10 اوردر بدون راكب','السعر 10 راكب مش اوردر','السعر 10 اوردر لبنت','عندي استفسار',''])
 test('single request remains allowed: '+text,()=>assert.equal(isMixedRequestText(text),false));
test('historical requests keep their original accounting rules',()=>{
 assert.equal(mixedRequestBlocked('السعر 10 اوردر وراكب','2026-12-20T10:00Z'),false);
 assert.equal(mixedRequestBlocked('السعر 10 اوردر وراكب','2026-12-21T10:00Z'),true);
});
test('mixed rejection persists before deletion, retries safely and suppresses recovery mutations',async()=>{
 let state={},deletes=0;const sequence=[];
 const args={text:'السعر 10 اوردر وراكب',eventAt:'2026-12-21T10:00Z',loadState:async()=>state,saveState:async x=>{state=x;sequence.push('saved')},deleteMessage:async()=>{assert.equal(state.blocked,true);sequence.push('deleted');deletes++}};
 const a=await enforceMixedRequest(args),b=await enforceMixedRequest(args);
 assert.equal(a.blocked,true);assert.equal(b.deleted,true);assert.equal(deletes,1);assert.deepEqual(sequence,['saved','deleted','saved']);
 state={};await enforceMixedRequest({...args,live:false});assert.equal(deletes,1);assert.equal(state.blocked,true);
 state={};await enforceMixedRequest({...args,protectedMember:true});assert.equal(deletes,1);
 state={};await assert.rejects(enforceMixedRequest({...args,deleteMessage:async()=>{throw Error('offline')}}),/offline/);
 assert.equal(state.blocked,true);assert.equal(state.deleted,false);
});
