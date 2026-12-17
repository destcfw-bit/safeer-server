(function(){
 'use strict';
 const el=id=>document.getElementById(id),key='abshir_captain_token';
 const amountInput=el('captainWithdrawalAmount'),submit=el('captainWithdrawalSubmit');
 let state=null,busy=false,loading=false,inflight=null;
 const fixed=n=>Number(n||0).toFixed(3);
 const rpc=async(method,...args)=>{
  const r=await fetch('/legacy-rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,args})});
  const j=await r.json();
  if(!r.ok||j.__rpcError||j.__error)throw Error(j.message||j.error||'تعذر الاتصال');
  return j;
 };
 function validAmount(){
  const value=Number(amountInput.value),mills=Math.round(value*1000);
  return amountInput.value.trim()!==''&&Number.isFinite(value)&&value===mills/1000&&value>=Number(state?.minimum||5)&&value<=Number(state?.maximum||0);
 }
 function validate(){
  const allowed=state?.classification==='both'&&state?.windowOpen&&state?.bankName&&state?.cliqAlias&&validAmount();
  submit.disabled=busy||loading||!allowed;
  amountInput.disabled=busy||loading||!state||state.maximum<Number(state.minimum||5)||!state.windowOpen||state.alreadyRequested;
  amountInput.setCustomValidity(!amountInput.disabled&&!validAmount()?'أدخل مبلغًا من '+fixed(state?.minimum||5)+' إلى '+fixed(state?.maximum)+' د.أ بثلاث منازل عشرية':'');
  submit.title=state?.reason||(!validAmount()?'تحقق من المبلغ المطلوب':'');
 }
 function clear(){
  state=null;amountInput.value='';validate();
  el('captainWithdrawalHomeAvailable').textContent='—';
  el('captainWithdrawalToggle').style.display='none';
 }
 async function refresh(resetAmount=false){
  const token=localStorage.getItem(key);
  if(!token){clear();return}
  if(inflight){await inflight;if(resetAmount&&state){amountInput.value=fixed(state.maximum);validate()}return}
  inflight=(async()=>{
   loading=true;validate();
   try{
    const next=await rpc('getCaptainWithdrawalData',token);
    if(localStorage.getItem(key)!==token){clear();return}
    const first=state===null;state=next;
    window.abshirWeeklyWithdrawalClass=state.classification;
    const labels={producer:'🟢 منتج',consumer:'🚕 مستهلك',both:'🟡 منتج + مستهلك',unclassified:'⚪ بدون حركة'};
    const badge=el('classificationBadge');
    if(badge)badge.textContent=(labels[state.classification]||labels.unclassified)+' — تصنيف السحب';
    const toggle=el('captainWithdrawalToggle');
    toggle.style.display=state.classification==='both'?'block':'none';
    toggle.textContent=(state.windowOpen?'💸 سحب ':'🔒 السحب مغلق • ')+fixed(state.maximum)+' د.أ';
    el('captainWithdrawalHomeAvailable').textContent=fixed(state.maximum)+' د.أ';
    el('captainWithdrawalAvailable').textContent=fixed(state.maximum)+' د.أ';
    el('captainWithdrawalInfo').textContent=(state.classification==='both'?'يمكنك سحب حتى 70% من رصيد العمل وترك 30%؛ رصيد الشحن خارج السحب. ':'')+
     (state.reason||'استقبال الطلبات مفتوح')+' — الحد الأدنى '+fixed(state.minimum||5)+' د.أ';
    amountInput.min=fixed(state.minimum||5);amountInput.max=fixed(state.maximum);
    if(first||resetAmount||Number(amountInput.value)>Number(state.maximum))amountInput.value=fixed(state.maximum);
    el('captainCliqSaved').style.display=state.cliqAlias?'block':'none';
    el('captainCliqForm').style.display=state.cliqAlias?'none':'block';
    if(state.cliqAlias)el('captainCliqSaved').textContent='🔒 البنك: '+state.bankName+' | معرّف كليك: '+state.cliqAlias+' — لا يمكن تعديله إلا من الإدارة';
    const history=el('captainWithdrawalHistory');history.replaceChildren();
    for(const x of state.requests){
     const item=document.createElement('div');item.className='withdraw-history-item';
     item.textContent='#'+x.id+' • '+fixed(x.amount)+' د.أ • '+x.status+' • '+(x.bank_name||'—')+' • '+(x.cliq_alias||'—');
     history.appendChild(item);
    }
    if(!state.requests.length)history.textContent='لا توجد طلبات سحب سابقة';
   }catch(e){
    state=null;amountInput.value='';el('captainWithdrawalHomeAvailable').textContent='تعذر التحديث';
    el('captainWithdrawalAvailable').textContent='—';el('captainWithdrawalInfo').textContent='تعذر تحديث الرصيد. أعد فتح صفحة السحب للمحاولة مجددًا.';
    console.warn('withdrawal unavailable',e);
   }finally{loading=false;validate()}
  })();
  try{await inflight}finally{inflight=null}
 }
 amountInput.addEventListener('input',validate);
 amountInput.addEventListener('blur',()=>{if(validAmount())amountInput.value=fixed(amountInput.value)});
 el('captainWithdrawalToggle').onclick=()=>{
  el('captainWithdrawalPanel').style.display='block';document.body.style.overflow='hidden';refresh(true);
 };
 el('captainWithdrawalClose').onclick=()=>{el('captainWithdrawalPanel').style.display='none';document.body.style.overflow=''};
 el('captainCliqSave').onclick=async()=>{
  const bank=el('captainCliqBank').value.trim(),alias=el('captainCliqAlias').value.trim();
  if(!bank||!alias){el('captainCliqMessage').textContent='أدخل اسم البنك ومعرّف كليك';return}
  if(!confirm('تأكيد حفظ بيانات كليك؟ لن تتمكن من تعديلها لاحقًا إلا عن طريق الإدارة.'))return;
  const btn=el('captainCliqSave');btn.disabled=true;
  try{await rpc('saveCaptainCliq',localStorage.getItem(key),bank,alias);el('captainCliqMessage').textContent='✅ تم تثبيت بيانات كليك بنجاح';await refresh()}
  catch(e){el('captainCliqMessage').textContent=e.message}finally{btn.disabled=false}
 };
 submit.onclick=async()=>{
  if(busy||loading)return;
  // Refresh authoritative availability before confirmation and submission.
  const entered=amountInput.value;
  await refresh();
  if(!state||!state.windowOpen||!state.bankName||!state.cliqAlias||!validAmount()||Number(entered)>state.maximum){alert('تأكد من بيانات كليك والمبلغ وحالة فتح الطلبات');return}
  const amount=Number(entered);
  if(!confirm('إرسال طلب سحب بقيمة '+fixed(amount)+' د.أ إلى '+state.bankName+' / '+state.cliqAlias+'؟'))return;
  busy=true;validate();
  try{await rpc('requestCaptainWithdrawal',localStorage.getItem(key),amount);window.abshirShowSuccess?.('✅ تم إرسال طلب السحب للمحاسب');amountInput.value='';await refresh()}
  catch(e){alert(e.message)}finally{busy=false;await refresh();validate()}
 };
 // The main balance is rendered again after financial activity and sign-in.
 let scheduled;
 const schedule=()=>{clearTimeout(scheduled);scheduled=setTimeout(()=>refresh(),150)};
 if(window.MutationObserver&&el('balanceValue'))new MutationObserver(schedule).observe(el('balanceValue'),{childList:true,characterData:true,subtree:true});
 window.addEventListener('focus',schedule);
 window.addEventListener('storage',event=>{if(event.key===key)schedule()});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)schedule()});
 setInterval(()=>{if(!document.hidden)refresh()},15000);
 setTimeout(()=>refresh(),1800);
})();

