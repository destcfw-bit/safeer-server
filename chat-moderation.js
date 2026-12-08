// Deliberately conservative: ambiguous text may be a location-only order.
// This module has no send-message, kick-member or financial callbacks.
export const SILENT_CHAT_POLICY_VERSION='20261208.1';
const normalized=value=>String(value||'').normalize('NFKC').replace(/[ًٌٍَُِّْـ]/gu,'').replace(/[أإآ]/gu,'ا').replace(/ى/gu,'ي').replace(/ة/gu,'ه').toLowerCase().replace(/\s+/gu,' ').trim();
const work=/(?:طلب|طلبي|اوردر|اردر|راكب|ركاب|طرد|طرود|توصيل|توصيله|مشوار|حموله|شحن|كليك|حوال|رصيد|عمول|حساب|تحويل|سعر|دينار|دنانير|استلام|تسليم|زبون|عنوان|موقع|لوكيشن|كابتن|كباتن|فاضي|فاضيه|متوفر|جاهز|مطار|عمان|اربد|الزرقا|زرقاء|الرمثا|جرش|عجلون|السلط|الكرك|العقبه|مادبا|المفرق|الطفيله|معان|order|parcel|delivery|pickup|dropoff|price|location)/iu;

export function sideChatKind(payload={},md=payload.messageData||{}){
 const type=String(md.typeMessage||'').toLowerCase();
 if(type==='reactionmessage')return '';
 const raw=String(payload?._dropcode?.message?.type||type).toLowerCase();
 const mime=String(md.fileMessageData?.mimeType||payload?._dropcode?.message?.media?.mimetype||'').toLowerCase();
 if(type==='stickermessage'||raw==='sticker'||raw==='stickermessage')return 'ستيكر';
 if(type==='videomessage'||raw==='video'||raw==='videomessage'||mime.startsWith('video/'))return 'فيديو';
 if(!['textmessage','extendedtextmessage'].includes(type))return '';
 // Any quoted reply can be an acceptance in the existing accounting protocol.
 if(md.extendedTextMessageData?.stanzaId||md.quotedMessage?.stanzaId)return '';
 const text=String(md.textMessageData?.textMessage||md.extendedTextMessageData?.text||'').trim();
 if(!text)return '';
 const value=normalized(text);
 if(/^[!\/#]/u.test(value)||/^(?:تم|done)(?:\s|[.!،,؟?]|$)/iu.test(value)||work.test(value))return '';
 // Prices, phone numbers and map coordinates must never be inferred as chat.
 if(/^[+\d٠-٩][\d٠-٩\s+.,٫،:()\/-]*$/u.test(text)||/^\d+(?:[.,]\d+)?\s/u.test(value))return '';
 const emojiRemainder=text.replace(/[0-9#*]\uFE0F?\u20E3/gu,'').replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\uFE0E\u200D\u20E3\s]/gu,'');
 if(/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(text)&&!emojiRemainder)return 'إيموجيات';
 const words=value.replace(/[\p{P}\p{S}]/gu,' ').replace(/\s+/gu,' ').trim();
 if(/^(?:(?:السلام عليكم|وعليكم السلام|ورحمه الله|وبركاته|صباح الخير|صباح النور|مساء الخير|مساء النور|مرحبا|اهلا|وسهلا|يا شباب|يا جماعه|شباب|جماعه|كيفكم|كيفكو|كيفك|شلونكم|شو اخباركم)(?: |$))+$/u.test(words))return 'دردشة جانبية';
 if(/^(?:(?:السلام عليكم|وعليكم السلام)(?: ورحمه الله(?: وبركاته)?)?|صباح (?:الخير|النور|الورد)|مساء (?:الخير|النور)|مرحبا|اهلا(?: وسهلا)?|هاي|هلا|hi|hello|good morning|good evening)[\s!?.،]*$/iu.test(words))return 'دردشة جانبية';
 if(/^(?:(?:يا )?(?:شباب|جماعه)\s+)?(?:كيف(?:ك|كم|كو)|شلون(?:ك|كم)|شو اخبار(?:ك|كم|كو)|وين(?:ك|كم|كو))(?:\s+(?:يا\s+)?(?:شباب|جماعه|حبايب|حبيب|حبيبي|اخوان))*$/u.test(words))return 'دردشة جانبية';
 if(/^(?:[هخح]{3,}|(?:ha){2,}|lol|lmao|هههه+|ههه+)(?:\s|[هخح!?.،])*$/iu.test(words))return 'دردشة جانبية';
 if(/^(?:جمعه مباركه|جمعه طيبه|تصبحون علي خير|تصبح علي خير|كل عام وانتم بخير|مبروك(?: النجاح| التخرج)?|الله يبارك فيك|يسعد صباح(?:ك|كم)|يسعد مساء(?:ك|كم))$/u.test(words))return 'دردشة جانبية';
 if(/(?:المباراه|مباراه|كوره|الدوري|ريال مدريد|برشلونه|فيلم|مسلسل|بلايستيشن|ببجي)/u.test(words)&&/(?:مين|شو|شفت|حضرت|حضر|فاز|خسر|بشجع|بحضر|يلعب|نلعب|مباراه|فيلم|مسلسل)/u.test(words))return 'دردشة جانبية';
 return '';
}

function identity(value){
 if(value&&typeof value==='object')return identity(value._serialized||value.jid||value.id||(value.user?value.user+(value.server?'@'+value.server:''):''));
 return String(value||'');
}
function phone(value){
 const id=identity(value);if(/@lid|@g\.us/iu.test(id))return '';
 let n=id.replace(/@(?:c\.us|s\.whatsapp\.net)$/iu,'').replace(/[^0-9]/gu,'');
 if(n.startsWith('00962'))n=n.slice(5);else if(n.startsWith('962'))n=n.slice(3);else if(n.startsWith('0'))n=n.slice(1);
 return /^7[789]\d{7}$/u.test(n)?n:'';
}
export function isVerifiedOrdinaryMember(rows,{sender,identities=[]}={}){
 if(!Array.isArray(rows))return false;
 const ids=identities.map(identity).filter(Boolean),number=phone(sender);
 const matching=rows.filter(p=>[p.id,p.jid,p.participant,p.phoneJid,p.phoneNumber,p.phone,p.pn].filter(Boolean).some(v=>ids.includes(identity(v))||(number&&phone(v)===number)));
 if(matching.length!==1)return false;
 const p=matching[0];
 if(p.admin||p.isAdmin||p.isSuperAdmin||p.isSuperadmin||/admin|owner/iu.test(String(p.role||'')))return false;
 return (Object.hasOwn(p,'admin')&&(p.admin===null||p.admin===false||p.admin===''))||p.isAdmin===false||p.role==='member';
}

export async function moderateSilentChat({payload={},md=payload.messageData||{},group,id,protectedMember=false,comparisonMode=false,repairMode=false,safeRecovery=false,force=false,isAuthorized=async()=>false,isOrdinaryMember=async()=>false,loadState=async()=>({}),saveState=async()=>{},deleteMessage}={}){
 const fromMe=payload?._dropcode?.sender?.fromMe===true||payload?._waha?.fromMe===true||payload.senderData?.fromMe===true||payload.fromMe===true||/^outgoing/iu.test(String(payload.typeWebhook||''));
 if(protectedMember||comparisonMode||repairMode||safeRecovery||force||fromMe||payload._abshirHistoryRecovery||payload._abshirOutageRecovery)return {handled:false};
 if(!String(group||'').endsWith('@g.us')||group!==payload.senderData?.chatId||!id||String(id)!==String(payload.idMessage||''))return {handled:false};
 const kind=sideChatKind(payload,md);if(!kind)return {handled:false};
 const saved=(await loadState())||{};
 if(saved.deleted)return {handled:true,moderated:true,deleted:true,already:true,warningSent:false,kind};
 let allowed=false;
 try{allowed=!await isAuthorized()&&await isOrdinaryMember()===true}catch{}
 if(!allowed)return {handled:true,ignored:true,reason:'moderation_role_exempt_or_unknown',warningSent:false,kind};
 const result=await deleteMessage();
 if(result?.deleted!==true)throw Error('silent_chat_delete_not_confirmed');
 await saveState({...saved,deleted:true,kind,mode:'silent-delete',policyVersion:SILENT_CHAT_POLICY_VERSION});
 return {handled:true,moderated:true,deleted:true,warningSent:false,kind};
}
