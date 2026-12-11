(function(root,factory){
 const api=factory();
 if(typeof module==='object'&&module.exports)module.exports=api;
 else root.RechargeCode=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
 'use strict';
 function normalizeRechargeCode(value){
  if(typeof value!=='string'||value.length>4096)throw Error('invalid_recharge_code');
  const text=value.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g,'').replace(/[\u2010-\u2015\u2212]/g,'-').replace(/\s*-\s*/g,'-').trim().toUpperCase();
  // Preserve historical codes exactly; do not repair or guess missing symbols.
  if(/^[A-Z0-9]{2,32}(?:-[A-Z0-9]{2,32}){0,3}$/.test(text))return text;
  const matches=[...text.matchAll(/(?<![A-Z0-9-])[A-Z0-9]{2,32}(?:-[A-Z0-9]{2,32}){1,3}(?![A-Z0-9-])/g)].map(m=>m[0]);
  const unique=[...new Set(matches)];
  if(unique.length!==1)throw Error('invalid_recharge_code');
  return unique[0];
 }
 const messages={
  invalid_recharge_code:'كود الشحن غير صحيح. انسخ الكود كاملًا وحاول مرة ثانية.',
  recharge_code_not_active:'هذا الكود غير فعّال أو مستخدم سابقًا. راجع المحاسب.',
  recharge_code_used:'هذا الكود مستخدم سابقًا ولا يمكن شحنه مرة ثانية.',
  recharge_code_cancelled:'هذا الكود ملغى. تواصل مع المحاسب للحصول على كود فعّال.',
  recharge_code_for_other_captain:'هذا الكود مخصص لحساب كابتن آخر. راجع المحاسب.',
  captain_not_found:'حساب الكابتن غير موجود. سجّل الدخول من جديد.'
 };
 function errorMessage(value){const text=String(value||'');return messages[text]||(/[\u0600-\u06FF]/.test(text)?text:'تعذر شحن الرصيد الآن. حاول مرة أخرى أو تواصل مع المحاسب.');}
 return {normalizeRechargeCode,errorMessage};
});
