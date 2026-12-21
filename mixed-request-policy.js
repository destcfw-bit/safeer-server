export const MIXED_REQUEST_POLICY_START='2026-12-21T00:00:00+03:00';
export function isMixedRequestText(value){
 let text=String(value||'').normalize('NFKC').toLowerCase().replace(/[\u064b-\u065f\u0670\u0640]/g,'').replace(/[أإآ]/g,'ا').replace(/ة/g,'ه');
 const order='(?:اوردر(?:ات|ين|ان)?|اردر(?:ات|ين|ان)?|orders?)';
 const passenger='(?:راكب(?:ه|ات|ين|ان)?|ركاب|passengers?)';
 // A recipient described as a girl/man is not itself a passenger booking.
 text=text.replace(new RegExp('('+order+')(?=و'+passenger+')','gu'),'$1 ')
  .replace(new RegExp('('+passenger+')(?=و'+order+')','gu'),'$1 ');
 text=text.replace(new RegExp('(?:بدون|بلا|دون|مش|ليس|مو|ما\\s*في|لا\\s+يوجد)\\s+(?:'+order+'|'+passenger+')(?=$|[^\\p{L}])','gu'),' ');
 const has=term=>new RegExp('(?:^|[^\\p{L}])(?:و|ف)?'+term+'(?=$|[^\\p{L}])','u').test(text);
 return has(order)&&has(passenger);
}
export function mixedRequestBlocked(text,at=Date.now()){
 let date=at;
 if(typeof date==='number'&&date>0&&date<1e11)date*=1000;
 return new Date(date)>=new Date(MIXED_REQUEST_POLICY_START)&&isMixedRequestText(text);
}
export async function enforceMixedRequest({text,eventAt,live=true,protectedMember=false,loadState=async()=>({}),saveState=async()=>{},deleteMessage=async()=>{}}){
 if(!mixedRequestBlocked(text,eventAt))return {handled:false};
 let state=await loadState()||{};
 if(!state.blocked){state={...state,blocked:true,deleted:false};await saveState(state)}
 if(live&&!protectedMember&&!state.deleted){
  await deleteMessage();
  state={...state,deleted:true};await saveState(state);
 }
 return {handled:true,blocked:true,reason:'mixed_request',deleted:!!state.deleted,protectedFromDeletion:!!protectedMember};
}

export const MIXED_REQUEST_NOTICE="⚠️ *يرجى فصل الطلبات*\n\nتم حذف رسالتك لأنها تجمع أوردر وراكب بنفس الرسالة، وهذا يسبب خطأ في احتساب الطلبات.\n\n📦 انشر الأوردر برسالة لحاله.\n🚗 وانشر الراكب برسالة ثانية.\n💰 حدّد سعر كل طلب برسالته.\n\nشكرًا لتعاونك 🌹";
