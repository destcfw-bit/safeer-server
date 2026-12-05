(()=>{
 'use strict';let lastToken='',button,frame;
 const token=()=>new URLSearchParams(location.search).get('delegated')==='1'?'':localStorage.getItem('abshir_accountant_token')||'';
 async function check(){const t=token();if(t===lastToken)return;lastToken=t;if(button)button.remove();if(frame)frame.remove();if(!t)return;
 try{const r=await fetch('/api/admin/finance/config',{headers:{Authorization:'Bearer '+t}});if(!r.ok||t!==token())return;
 const nav=document.querySelector('.sidebar .nav')||document.querySelector('.nav');if(!nav)return;
 button=document.createElement('button');button.type='button';button.id='monthlyFinanceNav';button.textContent='📊 الموجودات والأرباح الشهرية';nav.append(button);
 button.onclick=async()=>{button.disabled=true;try{
 const response=await fetch('/admin/finance',{headers:{Authorization:'Bearer '+token()}});if(!response.ok)throw Error('تعذر فتح التقرير؛ تحقق من الجلسة');
 const html=await response.text();frame=document.createElement('iframe');frame.title='الموجودات والأرباح الشهرية';frame.style.cssText='position:fixed;inset:0;width:100%;height:100%;border:0;z-index:99999;background:white';frame.srcdoc=html;document.body.append(frame);
 }catch(e){alert(e.message);}finally{button.disabled=false;}};
 }catch{lastToken='';}}
 window.addEventListener('message',event=>{if(frame&&event.source===frame.contentWindow&&event.origin===location.origin&&event.data?.type==='close-finance'){frame.remove();frame=null;}});
 setInterval(check,2000);void check();
})();
