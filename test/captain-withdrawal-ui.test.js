import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('withdrawal form fills maximum, accepts reductions, blocks invalid amounts and duplicate submission',async()=>{
 const elements=new Map();
 function element(id){
  if(!elements.has(id))elements.set(id,{value:'',textContent:'',style:{},listeners:{},children:[],disabled:false,
   addEventListener(name,fn){this.listeners[name]=fn},
   setCustomValidity(message){this.validationMessage=message},
   replaceChildren(){this.children=[]},
   appendChild(item){this.children.push(item)}});
  return elements.get(id);
 }
 const data={classification:'both',maximum:5.6,minimum:5,windowOpen:true,bankName:'Test',cliqAlias:'test',requests:[]};
 const calls=[],timers=[];
 const context={document:{getElementById:element,createElement:()=>element(Symbol()),body:{style:{}},hidden:false,addEventListener(){}},
  window:{addEventListener(){},abshirShowSuccess(){}},localStorage:{getItem:()=> 'test-token'},console,
  setTimeout(fn){timers.push(fn);return timers.length},clearTimeout(){},setInterval(){},alert(){},confirm:()=>true,
  fetch:async(_url,options)=>{const body=JSON.parse(options.body);calls.push(body);
   if(body.method==='requestCaptainWithdrawal'){data.maximum=0;data.alreadyRequested=true}
   return {ok:true,json:async()=>({...data})};
  }};
 vm.runInNewContext(readFileSync(new URL('../captain-withdrawal.js',import.meta.url),'utf8'),context);
 const settle=()=>new Promise(resolve=>setImmediate(resolve));
 timers[0]();await settle();
 const input=element('captainWithdrawalAmount'),submit=element('captainWithdrawalSubmit');
 assert.equal(input.value,'5.600');assert.equal(input.min,'5.000');assert.equal(input.max,'5.600');
 assert.equal(element('captainWithdrawalHomeAvailable').textContent,'5.600 د.أ');
 assert.match(element('captainWithdrawalToggle').textContent,/5.600/);
 assert.equal(submit.disabled,false);
 for(const invalid of ['','0','4.999','5.601','5.0001','NaN']){
  input.value=invalid;input.listeners.input();assert.equal(submit.disabled,true,invalid);
 }
 input.value='5.100';input.listeners.input();assert.equal(submit.disabled,false);
 element('captainWithdrawalToggle').onclick();await settle();assert.equal(input.value,'5.600');
 input.value='5.000';input.listeners.input();
 await submit.onclick();await settle();
 assert.equal(calls.filter(c=>c.method==='requestCaptainWithdrawal').length,1);
 assert.equal(calls.find(c=>c.method==='requestCaptainWithdrawal').args[1],5);
 assert.equal(submit.disabled,true);assert.equal(element('captainWithdrawalHomeAvailable').textContent,'0.000 د.أ');
});

test('standalone controller is served by the application',()=>{
 const server=readFileSync(new URL('../server.js',import.meta.url),'utf8');
 const html=readFileSync(new URL('../Captain.html',import.meta.url),'utf8');
 assert.ok(server.includes('app.get("/captain-withdrawal.js"'));
 assert.ok(html.includes('src="/captain-withdrawal.js?v=20261217.1"'));
});

