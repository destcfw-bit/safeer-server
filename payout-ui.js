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
 .payout-card{border:1px solid #8884;border-radius:14px;padding:16px;min-width:0;background:#0f243f;color:#eff2f6}
 .payout-card strong{display:block;font-size:22px;margin:8px 0}.payout-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
 .payout-record{border:1px solid #8884;border-radius:12px;padding:16px;margin:10px 0;overflow-wrap:anywhere}
 html body #appScreen :is(#weeklyPayouts,#actualPayoutDashboard) .payout-card{background:linear-gradient(145deg,rgba(40,144,200,.10),transparent 70%),var(--lx-s2,#0f243f)!important;color:var(--lx-text,#eff2f6)!important;border:1px solid var(--lx-line2,rgba(255,255,255,.13))!important;box-shadow:0 10px 26px rgba(0,0,0,.18)!important}
 html body #appScreen :is(#weeklyPayouts,#actualPayoutDashboard) .payout-card>span{color:var(--lx-muted,#b9afb7)!important;font-size:14px}
 html body #appScreen :is(#weeklyPayouts,#actualPayoutDashboard) .payout-card>strong{color:var(--lx-text,#eff2f6)!important;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
 html body #appScreen #weeklyPayouts .payout-record{background:var(--lx-s1,#0d2038)!important;color:var(--lx-text,#eff2f6)!important;border-color:var(--lx-line2,rgba(255,255,255,.13))!important}
 html body #appScreen #weeklyPayouts select,html body #appScreen #weeklyPayouts input{background:var(--lx-s2,#0f243f)!important;color:var(--lx-text,#eff2f6)!important;border:1px solid var(--lx-line2,rgba(255,255,255,.13))!important;border-radius:10px;padding:10px;color-scheme:dark}
 #weeklyPayouts [hidden]{display:none!important}
 .payout-record .btn{min-height:40px}.payout-line{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}
 #view-settlements .settlement-current,#autoPayoutPreviewPanel,#settlementStats,#noTransferSettlements{display:none!important}
 `;document.head.append(style);
 const panel=el('section',null,'panel');panel.id='weeklyPayouts';panel.dir='rtl';
 const status=el('p','جاري تحميل المستحقات...');status.setAttribute('role','status');
 const message=text=>{status.textContent=text};
 const button=(text,handler)=>{const b=el('button',text,'btn btn-soft');b.type='button';b.onclick=async()=>{b.disabled=true;try{await handler()}catch(e){const reason=e?.message||'تعذر إكمال العملية';message(reason);window.alert(reason)}finally{b.disabled=false}};return b};
 async function api(path,body,method='POST'){
  const response=await fetch(path,{method:body===undefined?'GET':method,headers:{Authorization:'Bearer '+token(),'Content-Type':'application/json'},cache:'no-store',...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await response.json();if(!response.ok)throw Error(data.message||data.error||'تعذر إكمال العملية');return data;
 }
 async function copy(text){try{await navigator.clipboard.writeText(String(text));message('تم النسخ')}catch{message('تعذر النسخ؛ يمكنك تحديد البيانات ونسخها يدويًا')}}
 const cards=el('div',null,'payout-cards'),rows=el('div'),archive=el('details');archive.append(el('summary','أرشيف الحوالات'));const archiveRows=el('div');archive.append(archiveRows);
 panel.append(el('h3','المستحقات الأسبوعية'),el('p','الأرضية ليلة الأربعاء على الخميس 12 منتصف الليل بتوقيت الأردن، 1.000 د.أ على المستهلك والمختلط فقط؛ المنتج فقط معفى، وبدون تكرار. الخميس 8 مساءً: تصنيف آخر 7 أيام وحجز المستحقات. قائمة الدفع الخميس الساعة 9:00 مساءً بتوقيت الأردن. المنتج يبقى له 1.500 دينار ويُحوَّل باقي رصيد العمل المتراكم، دون حدّ 5 دنانير. القائمة للمنتج فقط: إنتاج بدون استهلاك خلال الأسبوع المنتهي. المختلط يطلب سحب 70% من زر سحب الرصيد ويحتفظ بـ30%. رصيد الشحن محمي ولا يدخل في السحب؛ حوالة المنتج تشمل صافي رصيد العمل المتراكم من الأسابيع السابقة، بعد خصم الحجوزات الأخرى وإبقاء 1.500 دينار؛ رصيد الشحن خارج التحويل.'),status,cards);
 // Link holders can confirm only this group's current weekly payouts.
 if(!captainPage){
  panel.append(button('طلبات سحب المختلط',()=>document.querySelector('[data-view="captain-withdrawals"]')?.click()));
  const tools=el('div',null,'payout-actions'),feedback=el('p');
  feedback.setAttribute('role','status');
  const fallback=el('input');fallback.readOnly=true;fallback.hidden=true;
  fallback.setAttribute('aria-label','رابط التحويل للنسخ');fallback.dir='ltr';
  const share=button('نسخ رابط التحويل',async()=>{
   try{
    const data=await api('/api/automatic-payouts/share',{});
    const url=new URL(data.path,location.origin).href;
    try{await navigator.clipboard.writeText(url);fallback.hidden=true;fallback.value='';feedback.textContent='تم نسخ رابط تحويل دفعة '+data.period}
    catch{fallback.hidden=false;fallback.value=url;fallback.focus();fallback.select();feedback.textContent='انسخ رابط التحويل المحدد'}
   }catch(error){feedback.textContent=error.message}
  });
  const revoke=button('إيقاف الرابط',async()=>{
   if(!confirm('إيقاف رابط التحويل الحالي عند كل من استلمه؟'))return;
   try{await api('/api/automatic-payouts/share',{},'DELETE');fallback.value='';fallback.hidden=true;feedback.textContent='تم إيقاف الرابط. يمكنك نسخ رابط جديد.'}
   catch(error){feedback.textContent=error.message}
  });
  share.className='btn btn-primary';tools.append(share,revoke);
  const shareControls=el('div');shareControls.id='weekly-payout-share';
  shareControls.append(tools,feedback,fallback);
  const header=document.querySelector('#appScreen main.main > header');
  if(header)header.after(shareControls);else panel.prepend(shareControls);
 }
 const periodLabel=el('p');panel.append(periodLabel);
 let currentRows=[],busy=false,lastToken='',dashboard;
 const search=el('input');search.type='search';search.id='payoutSearch';search.placeholder='ابحث بالاسم أو الرقم أو الكليك';search.setAttribute('aria-label','بحث في المستحقات');search.style.cssText='flex:1;min-width:180px;max-width:100%';
 const searchSummary=el('p'),searchEmpty=el('p','لا توجد مستحقات مطابقة للبحث.');searchSummary.setAttribute('role','status');searchEmpty.hidden=true;
 let renderedRecords=[];
 const normalize=v=>String(v||'').normalize('NFKC').toLowerCase().replace(/[أإآ]/g,'ا').replace(/[ًٌٍَُِّْـ]/g,'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
 function applySearch(){
  const query=normalize(search.value).trim(),digits=query.replace(/[^0-9]/g,''),phoneQuery=/^[+0-9\s-]+$/.test(query)?digits.replace(/^(?:00962|962|0)/,''):'';
  let pending=0,past=0;
  for(const {card,item} of renderedRecords){const text=normalize([item.name,item.phone,item.payout_identifier].join(' '));const match=!query||text.includes(query)||!!phoneQuery&&String(item.phone||'').replace(/\D/g,'').includes(phoneQuery);card.hidden=!match;if(match){if(item.status==='reserved')pending++;else past++}}
  searchSummary.textContent=query?'نتائج البحث: '+pending+' مستحق حالي، '+past+' حوالة مؤرشفة':'';
  searchEmpty.hidden=!query||pending+past>0;if(query&&past)archive.open=true;
 }
 if(!captainPage){const tools=el('div');tools.style.cssText='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:14px 0';tools.append(search,button('بحث',applySearch),button('مسح البحث',()=>{search.value='';applySearch()}));panel.append(tools,searchSummary,searchEmpty);search.oninput=applySearch}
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
  rows.replaceChildren();archiveRows.replaceChildren();renderedRecords=[];
  const pending=currentRows.filter(r=>r.status==='reserved'),past=currentRows.filter(r=>r.status!=='reserved');
  for(const r of [...pending,...past]){
   const card=el('article',null,'payout-record');card.append(el('h4',(labels[r.classification]||'')+' — '+(r.name||'')+' — '+cash(r.amount)),el('small',r.period_key+' | '+labels[r.status]));
   line(card,'الاسم',r.name);line(card,'الرقم',r.phone);line(card,'الكليك',r.payout_identifier);line(card,'المبلغ',r.amount);
   const needsReview=r.status==='reserved'&&(r.current_review_limit??r.policy_limit_at_reopen)!=null&&Number((r.current_review_limit??r.policy_limit_at_reopen))<Number(r.amount);
   if(needsReview)card.append(el('p','مراجعة قبل الدفع — المستحق الأصلي '+cash(r.amount)+'، والمتاح حسب قاعدة الأسبوع حاليًا '+cash((r.current_review_limit??r.policy_limit_at_reopen))+'.'));
   const wholeMessage=[(labels[r.classification]||'')+' — '+(r.name||'')+' — '+cash(r.amount),r.period_key+' | '+labels[r.status],...['الاسم','الرقم','الكليك','المبلغ'].map((label,i)=>label+': '+([r.name,r.phone,r.payout_identifier,r.amount][i]||'غير مسجل'))].join('\n');
   card.append(button('نسخ الرسالة كاملة',()=>copy(wholeMessage)));
   renderedRecords.push({card,item:r});
   if(r.has_receipt)card.append(button('عرض صورة التحويل',()=>showReceipt(r)));
   if(!captainPage&&r.status==='reserved'){
    let image=null;const upload=el('input');upload.type='file';upload.accept='image/png,image/jpeg,image/webp';upload.setAttribute('aria-label','صورة التحويل (اختياري)');
    upload.onchange=async()=>{image=null;const file=upload.files[0];if(!file)return;if(file.size>5*1024*1024){message('أقصى حجم للصورة 5 ميغابايت');upload.value='';return}try{image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file)})}catch{message('تعذر قراءة الصورة')}};
    card.append(upload);const actions=el('div',null,'payout-actions');
    for(const [action,label] of [['transferred','تم التحويل'],['cancelled','إلغاء'],['kept','إبقاء الرصيد']])actions.append(button(label,async()=>{
     if(action==='transferred'&&upload.files.length&&!image)throw Error('انتظر اكتمال تحميل الصورة');
     if(!confirm(label+' — '+r.name+' — '+cash(r.amount)+'؟'))return;
     await api('/api/automatic-payouts/'+r.id+'/review',{action,expectedAmount:r.amount,...(action==='transferred'&&image?{receipt:image}:{})});
     await refresh();message('تم حفظ الإجراء وإشعار الكابتن');
    }));card.append(actions);
   }
   (r.status==='reserved'?rows:archiveRows).append(card);
  }
  if(!pending.length)rows.append(el('p',captainPage?'لا توجد مستحقات محجوزة حاليًا.':'لا توجد حوالات مستحقة ظاهرة. تظهر القائمة الخميس الساعة 9:00 مساءً بتوقيت الأردن بعد اكتمال الحجز.'));
  if(!past.length)archiveRows.append(el('p','لا توجد حوالات مؤرشفة بعد.'));
  applySearch();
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
  // Keep history accessible in the archive; old pending lists are not payable this week.
  for(const id of ['pendingSettlements','noTransferSettlements']){const old=document.getElementById(id)?.closest('.panel');if(old){const details=el('details');details.hidden=true;details.append(el('summary','مستحقات سابقة'));old.before(details);details.append(old)}}
  dashboard=el('div',null,'payout-cards');dashboard.id='actualPayoutDashboard';document.getElementById('view-dashboard')?.prepend(dashboard);
 }
 async function refresh(){
  if(busy||!token())return;busy=true;
  try{
   const data=await api(captainPage?'/api/captain/automatic-payouts':'/api/automatic-payouts');currentRows=data.rows;const formatDate=value=>new Intl.DateTimeFormat('ar-JO',{timeZone:'Asia/Amman',dateStyle:'short',timeStyle:'short'}).format(new Date(value));periodLabel.textContent=data.window?'شغل الأسبوع المنتهي: '+formatDate(data.window.startAt)+' إلى '+formatDate(data.window.cutoffAt):'';renderRows();
   if(captainPage){renderCards(cards,data);mode.value=data.mode;message(data.notifications?.[0]?.body||'الرصيد والمستحقات محدثة')}
   else{const summary=await api('/api/automatic-payouts/dashboard');renderCards(cards,summary);renderCards(dashboard,summary,true);const fees=await api('/api/automatic-payouts/floors');floorStatus.textContent=fees.run?'أرضية ليلة الأربعاء على الخميس 12 منتصف الليل — أسبوع '+fees.run.period_key+' | تم الخصم: '+fees.run.applied_count+' | موجودة سابقًا: '+fees.run.existing_count+' | تحتاج مراجعة: '+(Number(fees.run.pending_count)+Number(fees.run.conflict_count)):'أرضية ليلة الأربعاء على الخميس 12 منتصف الليل: لم تكتمل المعالجة بعد.';message('عدد الحوالات المحجوزة: '+currentRows.filter(r=>r.status==='reserved').length)}
  }catch(e){message(e.message)}finally{busy=false}
 }
 if(!captainPage){
  let revision='',checking=false;
  setInterval(async()=>{
   if(checking||busy||document.hidden||!token()||!document.getElementById('view-settlements')?.classList.contains('active'))return;
   checking=true;
   try{
    const next=JSON.stringify(await api('/api/automatic-payouts/share-state'));
    if(next!==revision){await refresh();revision=next}
   }catch{revision=''}
   finally{checking=false}
  },5000);
 }
 globalThis.addEventListener?.('focus',refresh);
 document.querySelector('[data-view="settlements"]')?.addEventListener('click',refresh);
 setInterval(()=>{const next=token();if(next!==lastToken){lastToken=next;if(!next){currentRows=[];renderedRecords=[];search.value='';searchSummary.textContent='';searchEmpty.hidden=true;rows.replaceChildren();archiveRows.replaceChildren();cards.replaceChildren();dashboard?.replaceChildren()}else void refresh()}},2000);
 setInterval(()=>{if(!document.hidden)void refresh()},60000);void refresh();
})();


