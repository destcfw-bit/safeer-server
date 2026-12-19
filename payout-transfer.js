(()=>{
 'use strict';
 const byId=id=>document.getElementById(id);
 const status=byId('status'),container=byId('rows'),dialog=byId('confirmDialog'),submit=byId('submit'),cancel=byId('cancel');
 const token=location.hash.slice(1);
 let pending=new Map(),snapshot=null,selection=null,selectionAction='transferred',sending=false,loading=false,inactive=false,generation=0;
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
   inactive=true;generation++;pending.clear();container.replaceChildren();if(dialog.open)dialog.close();
   message('رابط التحويل غير صالح أو انتهت مدته. اطلب رابط الدفعة الحالية من المحاسب.');
   throw Error(status.textContent);
  }
  const data=await response.json();
  if(!response.ok)throw Error(data.message||'تعذّر الاتصال. حدّث الصفحة وحاول مرة ثانية.');
  return data;
 }
 function openConfirmation(item,action='transferred'){
  selection=item;selectionAction=action;const keeping=action==='kept';
  byId('error').textContent='';byId('receipt').value='';byId('receipt').disabled=keeping;byId('receiptRow').hidden=keeping;
  byId('confirmTitle').textContent=keeping?'إبقاء الرصيد':'تأكيد التحويل';
  submit.textContent=keeping?'تأكيد إبقاء الرصيد':'تأكيد تم التحويل';
  byId('confirmText').textContent=keeping?
   'إبقاء '+item.amount+' د.أ في رصيد '+item.name+' وإلغاء حجز الحوالة؟ سيصبح المبلغ متاحًا للكابتن دون تحويل.':
   'هل حوّلت '+item.amount+' د.أ إلى '+item.name+'؟'+(item.identifier?' الكليك: '+item.identifier:'');
  dialog.showModal();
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
   if(item.needsReview)card.append(element('p','تحتاج مراجعة المحاسب قبل الدفع','review'));
   else actions.append(button('تم التحويل',()=>openConfirmation(item),'primary'));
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
 cancel.onclick=()=>dialog.close();
 submit.onclick=async()=>{
  if(!selection||sending||inactive)return;
  const item=selection,action=selectionAction;
  sending=true;generation++;submit.disabled=true;cancel.disabled=true;byId('error').textContent='';
  try{
   const receipt=action==='kept'?null:await readReceipt(byId('receipt').files[0]);
   const result=await api(item.id+(action==='kept'?'/keep':'/confirm'),{expectedAmount:item.amount,...(receipt?{receipt}:{})});
   dialog.close();render([...pending.values()].filter(row=>row.id!==item.id));snapshot=null;
   status.dataset.state='confirmed';message(action==='kept'?(result.already?'تم إبقاء هذه الحوالة سابقًا.':'تم إبقاء '+item.amount+' د.أ في رصيد '+item.name+' وإلغاء الحجز.'):(result.already?'تم اعتماد هذه الحوالة سابقًا.':'تم تسجيل تحويل '+item.amount+' د.أ إلى '+item.name+'.'));
  }catch(e){if(dialog.open)byId('error').textContent=e.message}
  finally{sending=false;submit.disabled=false;cancel.disabled=false;void refresh()}
 };
 if(!/^[0-9a-f]{48}\.[A-Za-z0-9_-]{43}$/.test(token)){message('افتح رابط التحويل الكامل الذي أرسله المحاسب.');return}
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh()});
 window.addEventListener('focus',refresh);
 setInterval(()=>{if(!document.hidden)void refresh()},5000);
 void refresh();
})();
