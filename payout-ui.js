(()=>{
 'use strict';
 // Both portals have appScreen; only the captain portal has a home view panel.
 const captainPage=!!document.querySelector('#appScreen [data-view-panel="home"]');
 const token=()=>captainPage?localStorage.getItem('abshir_captain_token'):
 new URLSearchParams(location.search).get('delegated')==='1'?sessionStorage.getItem('abshir_delegated_admin_token'):localStorage.getItem('abshir_accountant_token');
 const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n};
 const cash=v=>Number(v).toFixed(3)+' د.أ';
 const labels={PRODUCER:'منتج',MIXED:'مختلط',reserved:'محجوز',transferred:'تم التحويل',kept:'إبقاء الرصيد',cancelled:'ملغى'};
 const style=el('style');style.textContent=`
 .payout-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:14px 0}
 .payout-card{border:1px solid #8884;border-radius:14px;padding:16px;min-width:0;background:var(--panel,#fff);color:var(--text,#202124)}
 .payout-card strong{display:block;font-size:22px;margin:8px 0}.payout-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
 .payout-record{border:1px solid #8884;border-radius:12px;padding:16px;margin:10px 0;overflow-wrap:anywhere}
 .payout-record .btn{min-height:40px}.payout-line{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}
 #view-settlements .settlement-current,#autoPayoutPreviewPanel,#settlementStats,#noTransferSettlements,
 [data-view="captain-withdrawals"],#view-captain-withdrawals,#captainWithdrawalToggle,#captainWithdrawalPanel{display:none!important}
 `;document.head.append(style);
 const panel=el('section',null,'panel');panel.id='weeklyPayouts';panel.dir='rtl';
 const status=el('p','جاري تحميل المستحقات...');status.setAttribute('role','status');
 const message=text=>{status.textContent=text};
 const button=(text,handler)=>{const b=el('button',text,'btn btn-soft');b.type='button';b.onclick=async()=>{b.disabled=true;try{await handler()}catch(e){message(e.message)}finally{b.disabled=false}};return b};
 async function api(path,body,method='POST'){
  const response=await fetch(path,{method:body===undefined?'GET':method,headers:{Authorization:'Bearer '+token(),'Content-Type':'application/json'},cache:'no-store',...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await response.json();if(!response.ok)throw Error(data.message||data.error||'تعذر إكمال العملية');return data;
 }
 async function copy(text){try{await navigator.clipboard.writeText(String(text));message('تم النسخ')}catch{message('تعذر النسخ؛ يمكنك تحديد البيانات ونسخها يدويًا')}}
 const cards=el('div',null,'payout-cards'),rows=el('div'),archive=el('details');archive.append(el('summary','أرشيف الحوالات'));const archiveRows=el('div');archive.append(archiveRows);
 panel.append(el('h3','المستحقات الأسبوعية'),el('p','الأرضية الأربعاء 12 الظهر بتوقيت الأردن، حسب قانون القروب وبدون تكرار. الخميس 8 مساءً: تصنيف آخر 7 أيام وحجز المستحقات. قائمة الدفع يوم الجمعة. المنتج يتحفظ له دينار، والمختلط 30%، والحد الأدنى للتحويل 5 دنانير.'),status,cards);
 let currentRows=[],busy=false,lastToken='',dashboard;
 const floorStatus=el('p');if(!captainPage)panel.append(floorStatus);
 function renderCards(target,data,profit=false){
  target.replaceChildren();for(const [name,value] of [['الرصيد الإجمالي',data.total],['الرصيد المحجوز',data.reserved],['المتاح للاستهلاك',data.available],...(profit?[['صافي الربح الفعلي المسجل',data.actualProfit]]:[])]){
   const card=el('article',null,'payout-card');card.append(el('span',name),el('strong',value==null?'يحتاج مطابقة':cash(value)));target.append(card);
  }
  if(profit){const note=el('p',data.actualProfit==null?`توجد ${data.unclassifiedCount} حركة تحتاج تصنيفًا قبل اعتماد صافي الربح.`:data.profitBasis);target.append(note)}
 }
 async function showReceipt(item){
  const response=await fetch('/api/automatic-payouts/'+item.id+'/receipt',{headers:{Authorization:'Bearer '+token()},cache:'no-store'});
  if(!response.ok)throw Error('تعذر تحميل صورة التحويل');
  const url=URL.createObjectURL(await response.blob()),dialog=el('dialog'),img=el('img');img.src=url;img.alt='صورة التحويل';img.style.cssText='max-width:85vw;max-height:75vh';
  dialog.append(img,button('إغلاق',()=>dialog.close()));document.body.append(dialog);dialog.addEventListener('close',()=>{URL.revokeObjectURL(url);dialog.remove()},{once:true});dialog.showModal();
 }
 function line(card,label,value){const row=el('div',null,'payout-line');row.append(el('span',label+': '+(value||'غير مسجل')),button('نسخ '+label,()=>copy(value||'')));card.append(row)}
 function renderRows(){
  rows.replaceChildren();archiveRows.replaceChildren();
  const pending=currentRows.filter(r=>r.status==='reserved'),past=currentRows.filter(r=>r.status!=='reserved');
  for(const r of [...pending,...past]){
   const card=el('article',null,'payout-record');card.append(el('h4',(labels[r.classification]||'')+' — '+(r.name||'')+' — '+cash(r.amount)),el('small',r.period_key+' | '+labels[r.status]));
   line(card,'الاسم',r.name);line(card,'الرقم',r.phone);line(card,'الكليك',r.payout_identifier);line(card,'المبلغ',r.amount);
   if(r.has_receipt)card.append(button('عرض صورة التحويل',()=>showReceipt(r)));
   if(!captainPage&&r.status==='reserved'){
    let image=null;const upload=el('input');upload.type='file';upload.accept='image/png,image/jpeg,image/webp';upload.setAttribute('aria-label','صورة التحويل (اختياري)');
    upload.onchange=async()=>{image=null;const file=upload.files[0];if(!file)return;if(file.size>5*1024*1024){message('أقصى حجم للصورة 5 ميغابايت');upload.value='';return}try{image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file)})}catch{message('تعذر قراءة الصورة')}};
    card.append(upload);const actions=el('div',null,'payout-actions');
    for(const [action,label] of [['transferred','تم التحويل'],['cancelled','إلغاء'],['kept','إبقاء الرصيد']])actions.append(button(label,async()=>{
     if(action==='transferred'&&upload.files.length&&!image)throw Error('انتظر اكتمال تحميل الصورة');
     if(!confirm(label+' — '+r.name+' — '+cash(r.amount)+'؟'))return;
     await api('/api/automatic-payouts/'+r.id+'/review',{action,...(action==='transferred'&&image?{receipt:image}:{})});
     await refresh();message('تم حفظ الإجراء وإشعار الكابتن');
    }));card.append(actions);
   }
   (r.status==='reserved'?rows:archiveRows).append(card);
  }
  if(!pending.length)rows.append(el('p',captainPage?'لا توجد مستحقات محجوزة حاليًا.':'لا توجد حوالات مستحقة ظاهرة. تظهر القائمة يوم الجمعة بعد اكتمال الحجز.'));
  if(!past.length)archiveRows.append(el('p','لا توجد حوالات مؤرشفة بعد.'));
 }
 const mode=el('select'),modeNote=el('p','التفضيل يطبّق على الحجوزات القادمة. المبالغ المحجوزة حاليًا تبقى حتى يعالجها المحاسب.');
 if(captainPage){
  const label=el('label','طريقة استلام المستحقات');label.htmlFor='payoutMode';mode.id='payoutMode';
  for(const [value,text] of [['automatic','التحويل التلقائي'],['accumulate','تراكم الرصيد']]){const option=el('option',text);option.value=value;mode.append(option)}
  mode.onchange=async()=>{mode.disabled=true;try{await api('/api/captain/automatic-payouts/preference',{mode:mode.value},'PUT');await refresh();message('تم حفظ طريقة استلام المستحقات')}catch(e){message(e.message)}finally{mode.disabled=false}};
  panel.append(label,mode,modeNote);
  const details=el('details');details.append(el('summary','حفظ بيانات الكليك'));const bank=el('input'),alias=el('input');bank.placeholder='اسم البنك';alias.placeholder='معرّف الكليك';bank.setAttribute('aria-label','اسم البنك');alias.setAttribute('aria-label','معرّف الكليك');
  details.append(bank,alias,button('حفظ الكليك',async()=>{
   const response=await fetch('/legacy-rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method:'saveCaptainCliq',args:[token(),bank.value,alias.value]})});const data=await response.json();if(!response.ok||data.__rpcError||data.__error)throw Error(data.message||data.error||'تعذر حفظ الكليك');message('تم حفظ الكليك');
  }));panel.append(details);
 }
 panel.append(button('تحديث',refresh),rows,archive);
 if(captainPage){document.querySelector('[data-view-panel="home"]')?.append(panel)}else{
  document.getElementById('view-settlements')?.prepend(panel);
  document.querySelector('[data-view="settlements"]')?.replaceChildren(el('span','💸'),' دفع المستحقات');
  // Keep prior pending settlements and the full archive accessible for reconciliation.
  for(const id of ['pendingSettlements','noTransferSettlements']){const old=document.getElementById(id)?.closest('.panel');if(old){const details=el('details');details.append(el('summary','مستحقات سابقة'));old.before(details);details.append(old)}}
  dashboard=el('div',null,'payout-cards');dashboard.id='actualPayoutDashboard';document.getElementById('view-dashboard')?.prepend(dashboard);
 }
 async function refresh(){
  if(busy||!token())return;busy=true;
  try{
   const data=await api(captainPage?'/api/captain/automatic-payouts':'/api/automatic-payouts');currentRows=data.rows;renderRows();
   if(captainPage){renderCards(cards,data);mode.value=data.mode;message(data.notifications?.[0]?.body||'الرصيد والمستحقات محدثة')}
   else{const summary=await api('/api/automatic-payouts/dashboard');renderCards(cards,summary);renderCards(dashboard,summary,true);const fees=await api('/api/automatic-payouts/floors');floorStatus.textContent=fees.run?'أرضية الأربعاء 12 الظهر — أسبوع '+fees.run.period_key+' | تم الخصم: '+fees.run.applied_count+' | موجودة سابقًا: '+fees.run.existing_count+' | تحتاج مراجعة: '+(Number(fees.run.pending_count)+Number(fees.run.conflict_count)):'أرضية الأربعاء 12 الظهر: لم تكتمل المعالجة بعد.';message('عدد الحوالات المحجوزة: '+currentRows.filter(r=>r.status==='reserved').length)}
  }catch(e){message(e.message)}finally{busy=false}
 }
 document.querySelector('[data-view="settlements"]')?.addEventListener('click',refresh);
 setInterval(()=>{const next=token();if(next!==lastToken){lastToken=next;if(!next){currentRows=[];rows.replaceChildren();archiveRows.replaceChildren();cards.replaceChildren();dashboard?.replaceChildren()}else void refresh()}},2000);
 setInterval(()=>{if(!document.hidden)void refresh()},60000);void refresh();
})();
