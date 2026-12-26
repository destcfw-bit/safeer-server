(()=>{
 'use strict';
 const byId=id=>document.getElementById(id);
 const status=byId('status'),container=byId('rows'),dialog=byId('confirmDialog'),submit=byId('submit'),cancel=byId('cancel'),cliqDialog=byId('cliqDialog');
 const token=location.hash.slice(1);
 let cliqItem=null,pending=new Map(),snapshot=null,selection=null,selectionAction='transferred',sending=false,loading=false,inactive=false,generation=0;
 const message=text=>{status.textContent=text};
 function element(tag,text,cls){
  const node=document.createElement(tag);node.textContent=text;if(cls)node.className=cls;return node;
 }
 function button(text,action,cls){
  const node=element('button',text,cls);node.type='button';node.addEventListener('click',action);return node;
 }
 async function api(path,body){
  const options={method:body?'POST':'GET',cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',headers:{Authorization:'Bearer '+token}};
  if(body){options.headers['Content-Type']='application/json';options.body=JSON.stringify(body)}
  const response=await fetch('/api/payout-transfer/'+path,options);
  if(response.status===403){
   inactive=true;generation++;pending.clear();container.replaceChildren();if(dialog.open)dialog.close();if(cliqDialog.open)cliqDialog.close();
   message('رابط التحويل غير صالح أو انتهت مدته. اطلب رابط الدفعة الحالية من المحاسب.');
   throw Error(status.textContent);
  }
  const data=await response.json();
  if(!response.ok)throw Error(data.message||'تعذّر الاتصال. حدّث الصفحة وحاول مرة ثانية.');
  return data;
 }
 const fils=text=>Math.round(Number(text)*1000);
 const moneyText=value=>(value/1000).toFixed(3);
 // Accept Arabic digits and either decimal mark; at most three decimals, never above the due amount.
 function customAmount(){
  const text=byId('amount').value.trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-1632)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-1776)).replace(/[٫,،]/g,'.');
  if(!text)return {error:'أدخل المبلغ الذي حوّلته'};
  if(!/^(\d{1,9}(\.\d{0,3})?|\.\d{1,3})$/.test(text)||fils(text)<=0)return {error:'أدخل مبلغًا صحيحًا أكبر من صفر'};
  if(fils(text)>fils(selection.amount))return {error:'المبلغ أكبر من المستحق ('+selection.amount+' د.أ)'};
  return {amount:moneyText(fils(text)),remaining:moneyText(fils(selection.amount)-fils(text))};
 }
 function updateAmount(){
  if(!selection||selectionAction!=='partial')return;
  const value=customAmount();submit.disabled=sending||!!value.error;
  byId('error').textContent=value.error&&byId('amount').value.trim()?value.error:'';
  byId('remaining').textContent=value.error?'':'سيُخصم '+value.amount+' د.أ ويبقى '+value.remaining+' د.أ في رصيده';
  submit.textContent=value.error?'تأكيد التحويل':'تأكيد تحويل '+value.amount+' د.أ';
 }
 function openConfirmation(item,action='transferred'){
  selection=item;selectionAction=action;const keeping=action==='kept',partial=action==='partial';
  byId('error').textContent='';byId('receipt').value='';byId('receipt').disabled=keeping;byId('receiptRow').hidden=keeping;
  byId('amountRow').hidden=!partial;byId('amount').value='';byId('remaining').textContent='';submit.disabled=false;
  byId('confirmTitle').textContent=keeping?'إبقاء الرصيد':partial?'تحويل مبلغ معيّن':'تأكيد التحويل';
  submit.textContent=keeping?'تأكيد إبقاء الرصيد':'تأكيد تم التحويل';
  byId('confirmText').textContent=keeping?
   'إبقاء '+item.amount+' د.أ في رصيد '+item.name+' وإلغاء حجز الحوالة؟ سيصبح المبلغ متاحًا للكابتن دون تحويل.':
   partial?'المستحق لـ '+item.name+': '+item.amount+' د.أ.'+(item.identifier?' الكليك: '+item.identifier:''):
   'هل حوّلت '+item.amount+' د.أ إلى '+item.name+'؟'+(item.identifier?' الكليك: '+item.identifier:'');
  dialog.showModal();
  if(partial){updateAmount();byId('amount').focus()}
 }
 function openCliq(item){
  cliqItem=item;byId('cliqText').textContent=item.name+' — سيُحفظ الكليك في حساب الكابتن ويظهر في الدفعات القادمة.';
  byId('cliq').value='';byId('cliqError').textContent='';cliqDialog.showModal();byId('cliq').focus();
 }
 async function saveCliq(){
  if(!cliqItem||sending||inactive)return;
  const item=cliqItem,identifier=byId('cliq').value.trim();
  if(identifier.length<2){byId('cliqError').textContent='أدخل الكليك أولًا';return}
  sending=true;generation++;byId('cliqSave').disabled=true;byId('cliqCancel').disabled=true;byId('cliqError').textContent='';
  try{
   const result=await api(item.id+'/identifier',{identifier});
   cliqDialog.close();snapshot=null;
   render([...pending.values()].map(row=>row.id===item.id?{...row,identifier:result.identifier}:row));
   status.dataset.state='confirmed';message('تم حفظ كليك '+item.name+': '+result.identifier);
  }catch(e){if(cliqDialog.open)byId('cliqError').textContent=e.message}
  finally{sending=false;byId('cliqSave').disabled=false;byId('cliqCancel').disabled=false;void refresh()}
 }
 function whatsappNumber(value){
  let digits=String(value||'').replace(/[٠-٩۰-۹]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.includes(c)?'٠١٢٣٤٥٦٧٨٩'.indexOf(c):'۰۱۲۳۴۵۶۷۸۹'.indexOf(c))).replace(/\D/g,'');
  if(digits.startsWith('00'))digits=digits.slice(2);
  if(/^07\d{8}$/.test(digits))digits='962'+digits.slice(1);
  else if(/^7\d{8}$/.test(digits))digits='962'+digits;
  return /^[1-9]\d{7,14}$/.test(digits)?digits:'';
 }
 function render(items){
  pending=new Map(items.map(item=>[item.id,item]));
  container.replaceChildren(...items.map(item=>{
   const card=document.createElement('article'),top=element('div','','row'),actions=element('div','','actions');
   top.append(element('h2',item.name),element('strong',item.amount+' د.أ'));card.append(top);
   const phone=element('p','رقم الهاتف: ','phone'),number=element('bdi',item.phone||'غير مسجل');number.dir='ltr';phone.append(number);
   const waNumber=whatsappNumber(item.phone);
   if(waNumber)phone.append(button('فتح واتساب',()=>window.open('https://wa.me/'+waNumber,'_blank','noopener,noreferrer'),'whatsapp'));
   card.append(phone);
   const dest=element('p','الكليك: ','identifier');dest.append(element('bdi',item.identifier||'غير مسجل'));card.append(dest);
   if(item.identifier)actions.append(button('نسخ الكليك',async()=>{
    try{await navigator.clipboard.writeText(item.identifier);message('تم نسخ الكليك')}catch{message('يمكنك تحديد الكليك ونسخه من السطر أعلاه')}
   }));
   if(!item.identifier)actions.append(button('إضافة كليك',()=>openCliq(item),'cliq'));
  if(item.needsReview)card.append(element('p','تحتاج مراجعة المحاسب قبل الدفع','review'));
   else actions.append(button('تم التحويل',()=>openConfirmation(item),'primary'),button('تحويل مبلغ معيّن',()=>openConfirmation(item,'partial'),'partial'));
   actions.append(button('إبقاء الرصيد',()=>openConfirmation(item,'kept'),'keep'));
   card.append(actions);return card;
  }));
  if(!items.length)container.append(element('p','لا توجد حوالات معلّقة في هذه الدفعة.'));
 }
 async function refresh(){
  if(loading||inactive||sending)return;
  loading=true;const version=generation;
  try{
   const data=await api('list');
   if(version!==generation||inactive)return;
   byId('title').textContent='تحويل المستحقات — '+data.group;
   byId('period').textContent='دفعة '+data.period;
   const next=JSON.stringify(data.rows);
   if(snapshot!==next){render(data.rows);snapshot=next}
   if(selection&&dialog.open){
    const fresh=pending.get(selection.id);
    if(!fresh||(fresh.needsReview&&selectionAction!=='kept')||fresh.amount!==selection.amount||fresh.identifier!==selection.identifier){
     dialog.close();message('تغيّرت حالة الحوالة. تم تحديث القائمة.');return;
    }
   }
   if(status.dataset.state!=='confirmed')message(new Date(data.visibleAt)>new Date()?'تظهر الحوالات عند موعد فتح الدفعة.':'عدد الحوالات المعلّقة: '+data.rows.length);
  }catch(e){if(version===generation&&!inactive)message(e.message)}
  finally{loading=false}
 }
 function readReceipt(file){
  if(!file)return Promise.resolve(null);
  if(file.size>5*1024*1024)return Promise.reject(Error('أقصى حجم للصورة 5 ميغابايت'));
  return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('تعذر قراءة صورة الحوالة'));reader.readAsDataURL(file)});
 }
 dialog.addEventListener('close',()=>{selection=null});
 dialog.addEventListener('cancel',e=>{if(sending)e.preventDefault()});
 byId('amount').addEventListener('input',updateAmount);
 byId('amount').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();if(!submit.disabled)void submit.onclick()}});
 cliqDialog.addEventListener('close',()=>{cliqItem=null});
 cliqDialog.addEventListener('cancel',e=>{if(sending)e.preventDefault()});
 byId('cliqCancel').onclick=()=>cliqDialog.close();
 byId('cliqSave').onclick=saveCliq;
 byId('cliq').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();void saveCliq()}});
 cancel.onclick=()=>dialog.close();
 submit.onclick=async()=>{
  if(!selection||sending||inactive)return;
  const item=selection,action=selectionAction,custom=action==='partial'?customAmount():null;
  if(custom?.error){byId('error').textContent=custom.error;return}
  sending=true;generation++;submit.disabled=true;cancel.disabled=true;byId('amount').disabled=true;byId('error').textContent='';
  try{
   const receipt=action==='kept'?null:await readReceipt(byId('receipt').files[0]);
   const result=await api(item.id+(action==='kept'?'/keep':custom?'/confirm-partial':'/confirm'),{expectedAmount:item.amount,...(custom?{transferAmount:custom.amount}:{}),...(receipt?{receipt}:{})});
   dialog.close();render([...pending.values()].filter(row=>row.id!==item.id));snapshot=null;
   status.dataset.state='confirmed';message(action==='kept'?(result.already?'تم إبقاء هذه الحوالة سابقًا.':'تم إبقاء '+item.amount+' د.أ في رصيد '+item.name+' وإلغاء الحجز.'):(result.already?'تم اعتماد هذه الحوالة سابقًا.':'تم تسجيل تحويل '+(custom?custom.amount:item.amount)+' د.أ إلى '+item.name+(custom&&fils(custom.remaining)>0?'، وبقي '+custom.remaining+' د.أ في رصيده.':'.')));
  }catch(e){if(dialog.open)byId('error').textContent=e.message}
  finally{sending=false;submit.disabled=false;cancel.disabled=false;byId('amount').disabled=false;void refresh()}
 };
 if(!/^[0-9a-f]{48}\.[A-Za-z0-9_-]{43}$/.test(token)){message('افتح رابط التحويل الكامل الذي أرسله المحاسب.');return}
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh()});
 window.addEventListener('focus',refresh);
 setInterval(()=>{if(!document.hidden)void refresh()},5000);
 void refresh();
})();
