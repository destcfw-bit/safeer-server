import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sideChatKind,isVerifiedOrdinaryMember,moderateSilentChat,SILENT_CHAT_POLICY_VERSION} from '../chat-moderation.js';

const phone='962790000001@c.us',sender='790000001',group='123@g.us';
const text=(value,extra={})=>({idMessage:'chat-1',senderData:{chatId:group,sender:phone},messageData:{typeMessage:'textMessage',textMessageData:{textMessage:value}},...extra});
const media=type=>({...text(''),messageData:{typeMessage:type}});
for(const value of ['مرحبا','صباح الخير','صباح الخير يا شباب','السلام عليكم كيفكم شباب','كيفكم يا شباب','شو اخباركم','وينكم','هههههههه','هههه 😂','hello','good morning','جمعه مباركه','كل عام وانتم بخير','مين شاف المباراة','مين بشجع برشلونة','شو رأيكم بالمسلسل']){
 test('recognizes clear off-topic chat: '+value,()=>assert.equal(sideChatKind(text(value)),'دردشة جانبية'));
}
for(const value of ['تم','تم يا شباب','done','راكب','أوردر','طلب جديد','السعر 15','١٥','15','0790000001','31.955,35.945','!شحن','!رصيدي','!أرشيفي','السلام عليكم مين فاضي من اربد لعمان','صباح الخير عندي طرد','مين بعرف موقع الزبون','توصيل للمباراة','👍 10','لو سمحتوا التفاصيل','جبل الحسين للدوار السابع']){
 test('preserves accounting/work/ambiguous message: '+value,()=>assert.equal(sideChatKind(text(value)),''));
}
test('reactions and quoted acceptance replies are always preserved',()=>{
 for(const emoji of ['👍','❤️','🚫','2️⃣'])assert.equal(sideChatKind({...text(''),messageData:{typeMessage:'reactionMessage',reactionMessageData:{text:emoji,stanzaId:'request'}}}), '');
 for(const value of ['تم','هههه','👍','مرحبا'])assert.equal(sideChatKind({...text(''),messageData:{typeMessage:'extendedTextMessage',extendedTextMessageData:{text:value,stanzaId:'request'}}}), '');
});
test('random emoji, stickers and videos are candidates but voice, documents, maps and images remain available',()=>{
 for(const value of ['😂😂','👍','❤️','1️⃣','🇯🇴'])assert.equal(sideChatKind(text(value)),'إيموجيات');
 assert.equal(sideChatKind(media('stickerMessage')),'ستيكر');assert.equal(sideChatKind(media('videoMessage')),'فيديو');
 for(const type of ['audioMessage','imageMessage','documentMessage','locationMessage','contactMessage','deletedMessage','editedMessage'])assert.equal(sideChatKind(media(type)),'');
});
test('membership must be explicit and unique; admins and unresolved roles are protected',()=>{
 for(const row of [{id:phone,admin:null},{id:phone,isAdmin:false},{id:{user:'962790000001',server:'c.us'},role:'member'},{jid:'962790000001@s.whatsapp.net',admin:false}])assert.equal(isVerifiedOrdinaryMember([row],{sender}),true);
 for(const rows of [[],[{id:phone}],[{id:phone,admin:'admin'}],[{id:phone,isAdmin:true}],[{id:phone,admin:null,isSuperAdmin:true}],[{id:phone,admin:null,role:'owner'}],[{id:phone,role:'member'},{id:phone,role:'member'}],[{id:'999999999999999@lid',role:'member'}]])assert.equal(isVerifiedOrdinaryMember(rows,{sender}),false);
 assert.equal(isVerifiedOrdinaryMember([{id:'999999999999999@lid',role:'member'}],{sender,identities:['999999999999999@lid']}),true);
});

function fixture(overrides={}){
 const payload=text('صباح الخير'),calls=[],state={};
 const args={payload,group,id:payload.idMessage,isAuthorized:async()=>false,isOrdinaryMember:async()=>true,
 loadState:async()=>state.saved||{},saveState:async saved=>{calls.push('save');state.saved=saved},deleteMessage:async()=>{calls.push('delete');return {deleted:true}},...overrides};
 return {args,calls,state};
}
test('first and repeated messages are deleted silently without warnings, penalties or removal',async()=>{
 const f=fixture();for(let i=0;i<4;i++){
  f.args.payload=text('صباح الخير',{idMessage:'chat-'+i});f.args.id='chat-'+i;delete f.state.saved;
  const result=await moderateSilentChat(f.args);assert.equal(result.deleted,true);assert.equal(result.warningSent,false);assert.equal(f.state.saved.mode,'silent-delete');assert.equal(f.state.saved.policyVersion,SILENT_CHAT_POLICY_VERSION);
 }
 assert.deepEqual(f.calls,['delete','save','delete','save','delete','save','delete','save']);
});
test('successful deletion is persisted and retry never repeats it',async()=>{
 const f=fixture();await moderateSilentChat(f.args);assert.equal((await moderateSilentChat(f.args)).already,true);assert.deepEqual(f.calls,['delete','save']);
});
test('failed or unconfirmed provider deletion is never marked as successful',async()=>{
 for(const fn of [async()=>{throw Error('provider down')},async()=>({deleted:false}),async()=>({ok:true})]){
  const f=fixture({deleteMessage:fn});await assert.rejects(moderateSilentChat(f.args));assert.equal(f.state.saved,undefined);
 }
 const f=fixture();f.args.saveState=async()=>{throw Error('persistence failed')};await assert.rejects(moderateSilentChat(f.args),/persistence failed/);
});
test('no moderation side effects during recovery, comparison, forced replay, private chat or bot output',async()=>{
 const options=[{protectedMember:true},{comparisonMode:true},{repairMode:true},{safeRecovery:true},{force:true},
 {payload:text('مرحبا',{_abshirHistoryRecovery:true})},{payload:text('مرحبا',{_abshirOutageRecovery:true})},
 {payload:text('مرحبا',{typeWebhook:'outgoingAPIMessageReceived'})},{payload:text('مرحبا',{_dropcode:{sender:{fromMe:true}}})},
 {payload:text('مرحبا',{fromMe:true})},{group:'other@g.us'},{group:phone},{id:'other-event'}];
 for(const option of options){const f=fixture({...option,isAuthorized:async()=>{throw Error('must not query roles')}});assert.equal((await moderateSilentChat(f.args)).handled,false);assert.deepEqual(f.calls,[])}
});
test('authorized staff, group admins and unknown roles are not deleted or warned',async()=>{
 for(const options of [{isAuthorized:async()=>true},{isOrdinaryMember:async()=>false},{isOrdinaryMember:async()=>{throw Error('roster unavailable')}}]){
  const f=fixture(options);const r=await moderateSilentChat(f.args);assert.equal(r.ignored,true);assert.equal(r.warningSent,false);assert.deepEqual(f.calls,[]);
 }
});

const source=readFileSync(new URL('../features.js',import.meta.url),'utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
test('real event-handler block deletes through its own provider and writes only event metadata',async()=>{
 const block=source.split('  // Silent side-chat moderation: live messages only; no warning, fine or removal.\n')[1].split('  // End silent side-chat moderation.')[0];assert.ok(block);
 for(const provider of ['DROPCODE_CONNECT','WAHA','GREEN']){
  const payload=text('كيفكم',{_abshirProvider:provider}),calls=[];
  const deps={moderateSilentChat,payload,md:payload.messageData,group,id:payload.idMessage,sender,
   captainMessageProtected:false,comparisonMode:false,repairMode:false,safeRecovery:false,force:false,captain:{id:10},
   cancellationAuthorized:async()=>false,verifiedModerationMember:async()=>true,eventById:async()=>null,
   deleteNorthPolicyReply:async p=>{calls.push(['north',p.senderData.chatId,p.idMessage]);return {deleted:true}},
   greenDeletePolicyMessage:async(g,id)=>{calls.push(['regular',g,id]);return {deleted:true}},
   db:{query:async(sql,args)=>{assert.match(sql,/^UPDATE whatsapp_events SET raw_payload/);calls.push(['persist',args[0]])}},
   setEventStatus:async(id,status,note)=>{assert.equal(status,'ignored');assert.match(note,/حذف صامت/);calls.push(['status',id])}};
  const r=await new AsyncFunction(...Object.keys(deps),block)(...Object.values(deps));assert.equal(r.deleted,true);assert.equal(r.warningSent,false);
  assert.deepEqual(calls[0],[provider==='DROPCODE_CONNECT'?'north':'regular',group,payload.idMessage]);assert.equal(calls.length,3);
 }
 assert.doesNotMatch(block,/greenSend|sendText|sendWarning|removeMember|ledger_entries/);
 assert.doesNotMatch(source,/await moderateSpam\(/,'old warning/removal path must not run');
});
test('provider role verification uses the actual group and session and protects admin aliases',async()=>{
 const helper=source.split('async function verifiedModerationMember(')[1].split('\nexport async function processGreenEvent')[0];assert.ok(helper);
 const body=helper.slice(helper.indexOf('{')+1).trim().replace(/}\s*$/,'');
 for(const provider of ['DROPCODE_CONNECT','WAHA','GREEN']){
  const payload=text('مرحبا',{_abshirProvider:provider}),calls=[];
  const deps={payload,group,sender,isVerifiedOrdinaryMember,process:{env:{}},AbortSignal,console,
   wahaSettingsRaw:async()=>({apiUrl:'https://provider.invalid',apiKey:'test-only',session:'group-session'}),
   fetch:async(url)=>{assert.ok(url.includes(encodeURIComponent(group)));assert.ok(url.includes('group-session'));calls.push('dropcode');return {ok:true,json:async()=>({participants:[{id:phone,admin:null}]})}},
   whatsappProvider:async()=>provider.toLowerCase(),wahaRaw:async path=>{assert.ok(path.includes(encodeURIComponent(group)));assert.ok(path.includes('group-session'));calls.push('waha');return [{id:{_serialized:phone},isAdmin:false}]},
   greenRaw:async(method,verb,data)=>{assert.equal(method,'getGroupData');assert.equal(data.groupId,group);calls.push('green');return {participants:[{id:phone,role:'member'}]}}};
  assert.equal(await new AsyncFunction(...Object.keys(deps),body)(...Object.values(deps)),true);assert.equal(calls.length,1);
 }
});
