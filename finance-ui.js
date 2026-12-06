(()=>{
 'use strict';let observedToken='',allowedToken='',deniedToken='',busy=false,frame;
 const buttons=new Map();
 const token=()=>new URLSearchParams(location.search).get('delegated')==='1'?'':localStorage.getItem('abshir_accountant_token')||'';
 function clear(){for(const b of buttons.values())b.remove();buttons.clear();if(frame){frame.remove();frame=null;}}
 async function open(path='/admin/finance',title='الموجودات والأرباح الشهرية'){
  if(!token()||allowedToken!==token())return;
  for(const b of buttons.values())b.disabled=true;
  try{const response=await fetch(path,{headers:{Authorization:'Bearer '+token()},cache:'no-store'});if(!response.ok)throw Error('تعذر فتح التقرير؛ تحقق من الجلسة');
   const html=await response.text();if(!token()||allowedToken!==token())return;
   if(frame)frame.remove();frame=document.createElement('iframe');frame.title=title;frame.style.cssText='position:fixed;inset:0;width:100%;height:100%;border:0;z-index:99999;background:white';frame.srcdoc=html;document.body.append(frame);
  }catch(e){alert(e.message);}finally{for(const b of buttons.values())b.disabled=false;}
 }
 function mount(){
  const targets=[['groupLifetimeNav',document.querySelector('.sidebar .nav')||document.querySelector('.nav'),''],['monthlyFinanceNav',document.querySelector('.sidebar .nav')||document.querySelector('.nav'),''],['monthlyFinanceShortcut',document.querySelector('.top-actions'),'btn btn-soft']];
  for(const [id,target,classes] of targets){if(!target)continue;const current=buttons.get(id);if(current?.isConnected)continue;
   const b=document.createElement('button');b.type='button';b.id=id;b.className=classes;b.textContent=id==='groupLifetimeNav'?'📊 إجمالي حسابات القروب من البداية':'📊 الموجودات والأرباح الشهرية';b.onclick=()=>id==='groupLifetimeNav'?open('/admin/group-lifetime','إجمالي حسابات القروب من البداية'):open();target.prepend(b);buttons.set(id,b);
  }
 }
 async function check(){
  const t=token();if(t!==observedToken){observedToken=t;allowedToken='';deniedToken='';clear();}
  if(!t)return;if(allowedToken===t){mount();return;}if(busy||deniedToken===t)return;busy=true;
  try{const r=await fetch('/api/admin/finance/config',{headers:{Authorization:'Bearer '+t},cache:'no-store'});
   if(t!==token())return;
   if(r.status===401||r.status===403){deniedToken=t;clear();return;}
   // Startup errors and transient failures must retry; never permanently hide the menu.
   if(!r.ok)return;const config=await r.json();if(t!==token()||!config.accounts)return;
   allowedToken=t;mount();
  }catch{}finally{busy=false;}
 }
 window.addEventListener('message',e=>{if(frame&&e.source===frame.contentWindow&&e.origin===location.origin&&e.data?.type==='close-finance'){frame.remove();frame=null;}});
 window.addEventListener('focus',()=>{deniedToken='';void check();});
 window.addEventListener('storage',()=>void check());setInterval(check,2000);void check();
})();
