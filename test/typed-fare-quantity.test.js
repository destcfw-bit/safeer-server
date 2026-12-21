import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source=readFileSync(new URL('../features.js',import.meta.url),'utf8');
const helpers=source.slice(source.indexOf('function n(v)'),source.indexOf('function msgText('));
const parser=source.slice(source.indexOf('function parseFare('),source.indexOf('export async function repairOrphanedWeeklyFloor(')).replaceAll('export ','');
const policies=source.slice(source.indexOf('export function northReplyBalancePolicy('),source.indexOf('async function northPolicyApi(')).replaceAll('export ','');
const context={COMM:{PASSENGER:.75,ORDER:1},REPLY_BALANCE_RESERVE:1.5,isWahaLid:()=>false,targetId:md=>md.extendedTextMessageData?.stanzaId||''};
runInNewContext(helpers+parser+policies+';this.api={parseFare,detectComponents,northReplyBalancePolicy,northReplyBalanceWarning};',context);
const {parseFare,detectComponents,northReplyBalancePolicy,northReplyBalanceWarning}=context.api;
const plain=value=>JSON.parse(JSON.stringify(value));
const expectedRequired=2;
const example='اوردر 5\nمن الزرقاء\nالى\nاربد     تكون نازل';
test('request heading numbers are fares; North derives quantity from fare instead of treating fare as count',()=>{
 for(const [text,type,quantity] of [
  [example,'ORDER',1],['أوردر ١٠\nمن الزرقاء إلى إربد','ORDER',2],
  ['اردر: 15','ORDER',3],['اوردر 25 من الزرقاء الساعة 8','ORDER',5],
  ['راكب ٥','PASSENGER',1],['ركاب ١٥','PASSENGER',3],
  ['راكبة 10','PASSENGER',2],['اوردر 5.000','ORDER',1],
  ['اوردر ٥٫٠٠٠','ORDER',1],['اوردر 5، من الزرقاء','ORDER',1]
 ])assert.deepEqual(plain(detectComponents(text,{north:true})),[{type,quantity}],text);
});
test('explicit fare labels win; route/time digits cannot inflate a priced request',()=>{
 assert.equal(parseFare('اوردر 10\nالسعر 5').fare,5);
 assert.deepEqual(plain(detectComponents('اوردر 10\nالسعر 5',{north:true})),[{type:'ORDER',quantity:1}]);
 assert.deepEqual(plain(detectComponents('السعر 5\nعدد 10 اوردرات\nمن دوار 8 الساعة 12',{north:true})),[{type:'ORDER',quantity:1}]);
 for(const text of ['اوردر من دوار 5','راكب شارع 10','من الزرقاء\nاوردر 5','اوردر 5شارع','اوردر -5'])assert.equal(parseFare(text),null,text);
 // Do not opt ordinary groups into North's established fare/5 rule.
 assert.deepEqual(plain(detectComponents('اوردر 5')),[{type:'ORDER',quantity:5}]);
});
test('the reported order has 1.000 commission and retains the existing system reserve',()=>{
 const md={extendedTextMessageData:{text:'تم',stanzaId:'request'}};
 const parts=detectComponents(example,{north:true});
 const policy=northReplyBalancePolicy(md,0,parts);
 assert.equal(policy.commission,1);assert.equal(policy.required,expectedRequired);assert.equal(policy.shortfall,expectedRequired);
 assert.match(northReplyBalanceWarning({phone:'0790000000'},policy),/العمولة: \*1\.00/);
 assert.ok(northReplyBalanceWarning({phone:'0790000000'},policy).includes('للشحن: *'+expectedRequired.toFixed(2)));
 assert.equal(northReplyBalancePolicy(md,expectedRequired,parts).blocked,false);
});
test('the actual live reply path uses the same price-derived commission and warning',async()=>{
 const block=source.split('  // North checks the complete request commission before accepting a live reply.')[1].split('  // LIVE policy for visible group messages.')[0];
 const sends=[];
 const deps={deletedTam:async()=>false,sender:'0790000000',force:false,sourceAccess:{north:true},targetId:context.targetId,
 md:{extendedTextMessageData:{text:'تم',stanzaId:'request'}},comparisonMode:false,repairMode:false,group:'north@g.us',
 resolveWahaStoredMessageId:async()=> 'request',eventById:async id=>id==='request'?{message_text:example}:null,msgText:()=>'',detectComponents,northReplyBalancePolicy,
 captain:{id:1,phone:'0790000000',balance:0,available_balance:0},captainMessageProtected:false,db:{query:async()=>({rows:[],rowCount:1})},
 id:'reply',setEventStatus:async()=>{},safeRecovery:false,payload:{idMessage:'reply',_abshirProvider:'DROPCODE_CONNECT',senderData:{chatId:'north@g.us'}},
 deleteNorthPolicyReply:async()=>({deleted:true}),greenDeletePolicyMessage:async()=>{throw Error('wrong provider')},northReplyBalanceWarning,
 northPolicyApi:async(_p,_path,_method,body)=>sends.push(body),greenSend:async()=>{throw Error('wrong provider')}};
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 const result=await new AsyncFunction(...Object.keys(deps),block)(...Object.values(deps));
 assert.equal(result.commission,1);assert.equal(result.shortfall,expectedRequired);assert.equal(result.warningSent,true);
 assert.equal(sends.length,1);assert.equal(sends[0].chatId,'north@g.us');assert.ok(sends[0].text.includes('*'+expectedRequired.toFixed(2)+' د.أ*'));
});
