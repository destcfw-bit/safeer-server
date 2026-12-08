import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const controller=readFileSync(new URL('../payout-ui.js',import.meta.url),'utf8');
class Element {
 constructor(tag='div'){this.tagName=tag;this.children=[];this.style={};this.textContent=''}
 append(...children){this.children.push(...children)}
 prepend(...children){this.children.unshift(...children)}
 replaceChildren(...children){this.children=[...children]}
 setAttribute(){} addEventListener(){} before(){} closest(){return null}
}
for(const [file,role] of [['Accountant.html','accountant'],['Captain.html','captain']]){
 test(`payout controller mounts in the real ${file} and uses its own session`,async()=>{
  const html=readFileSync(new URL('../'+file,import.meta.url),'utf8');
  assert.match(html,/id="appScreen"/,'Both real portals share appScreen');
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  const home=/data-view-panel="home"/.test(html)?new Element():null;
  const nav=new Element(),head=new Element(),body=new Element(),calls=[];
  const document={head,body,hidden:false,createElement:tag=>new Element(tag),getElementById:id=>nodes.get(id)||null,
   querySelector:selector=>selector.includes('data-view-panel="home"')?home:selector==='[data-view="settlements"]'?nav:null};
  runInNewContext(controller,{document,URLSearchParams,location:{search:''},
   localStorage:{getItem:key=>key==='abshir_'+role+'_token'?role+'-session':null},sessionStorage:{getItem:()=>null},
   setInterval:()=>0,console,
   fetch:async(url,options)=>{calls.push({url,auth:options.headers.Authorization});return {ok:true,json:async()=>({rows:[],total:'0',reserved:'0',available:'0',actualProfit:'0',mode:'automatic',notifications:[]})}}
  });
  await new Promise(resolve=>setImmediate(resolve));
  if(role==='accountant'){
   assert.equal(nodes.get('view-settlements').children[0]?.id,'weeklyPayouts');
   assert.equal(nodes.get('view-dashboard').children[0]?.id,'actualPayoutDashboard');
   assert.equal(calls[0]?.url,'/api/automatic-payouts');
   assert.ok(calls.some(c=>c.url==='/api/automatic-payouts/dashboard'));
   assert.ok(!calls.some(c=>c.url.startsWith('/api/captain/')));
  }else{
   assert.equal(home.children[0]?.id,'weeklyPayouts');
   assert.equal(calls[0]?.url,'/api/captain/automatic-payouts');
   assert.ok(!calls.some(c=>c.url==='/api/automatic-payouts/dashboard'));
  }
  assert.ok(calls.length>0);assert.ok(calls.every(c=>c.auth==='Bearer '+role+'-session'));
 });
}
