import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import vm from 'node:vm';
const source=readFileSync(new URL('../finance-ui.js',import.meta.url),'utf8');
async function setup(responses){
 let tick,calls=0;const nav={children:[],prepend(b){b.isConnected=true;this.children.unshift(b);}},top={...nav,children:[]};
 const elements=[];const context={URLSearchParams,Map,location:{search:'',origin:'https://test.local'},localStorage:{getItem:()=> 'admin-token'},window:{addEventListener(){}},
 document:{querySelector:s=>s.includes('top-actions')?top:nav,createElement:()=>{const e={isConnected:false,remove(){this.isConnected=false;}};elements.push(e);return e;}},
 setInterval:f=>{tick=f;},fetch:async()=>{const status=responses[Math.min(calls++,responses.length-1)];return {ok:status===200,status,json:async()=>({accounts:{cash:[]}})};}};
 vm.runInNewContext(source,context);await new Promise(setImmediate);return {nav,top,elements,tick:async()=>{await tick();},calls:()=>calls};
}
test('menu retries startup failure with the same session and appears prominently',async()=>{const s=await setup([503,200]);assert.equal(s.nav.children.length,0);await s.tick();assert.ok(s.nav.children.some(x=>x.id==='monthlyFinanceNav'));assert.ok(s.nav.children.some(x=>x.id==='groupLifetimeNav'));assert.equal(s.top.children[0].id,'monthlyFinanceShortcut');await s.tick();assert.equal(s.calls(),2);assert.equal(s.nav.children.length,2);});
test('denied sessions never display financial navigation',async()=>{for(const code of [401,403]){const s=await setup([code]);await s.tick();assert.equal(s.elements.length,0);assert.equal(s.calls(),1);}});
