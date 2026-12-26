import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const controller=readFileSync(new URL('../payout-transfer.js',import.meta.url),'utf8');
class Element {
 constructor(){this.children=[];this.events={};this.dataset={};this.files=[];this.value=''}
 append(...children){this.children.push(...children)}
 replaceChildren(...children){this.children=children}
 addEventListener(type,handler){this.events[type]=handler}
 showModal(){this.open=true}
 focus(){}
 close(){this.open=false;this.events.close?.()}
 find(text){return this.textContent===text?this:this.children.map(child=>child.find(text)).find(Boolean)}
}
test('a shared view removes a confirmed payout locally and observes another holder’s confirmation',async()=>{
 const elements=new Map(),get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)};
 const first={id:'1',name:'Test One',amount:'2.000',identifier:'first',needsReview:false};
 const second={id:'2',name:'Test Two',amount:'3.000',identifier:'second',needsReview:false};
 let rows=[first,second],poll,posts=0;
 runInNewContext(controller,{
  document:{getElementById:get,createElement:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){}},location:{hash:'#'+'a'.repeat(48)+'.'+'b'.repeat(43)},
  setInterval:fn=>{poll=fn},
  fetch:async(url,options)=>{
   assert.equal(options.credentials,'omit');
   if(options.method==='POST'){
    assert.equal(url,'/api/payout-transfer/1/confirm');
    assert.deepEqual(JSON.parse(options.body),{expectedAmount:'2.000'});
    posts++;rows=rows.filter(item=>item.id!=='1');
    return {ok:true,json:async()=>({ok:true,status:'transferred'})};
   }
   return {ok:true,json:async()=>({rows,group:'Test',period:'2026-12-10',visibleAt:'2026-12-10T17:00Z'})};
  }
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 await tick();
 assert.equal(get('rows').children.length,2);
 get('rows').find('تم التحويل').events.click();
 assert.equal(get('confirmDialog').open,true);
 await get('submit').onclick();await tick();
 assert.equal(posts,1);assert.equal(get('rows').children.length,1);assert.ok(get('rows').find(second.name));
 rows=[{...second,needsReview:true}];poll();await tick();
 assert.equal(get('rows').find('تم التحويل'),undefined);
 rows=[];poll();await tick();assert.ok(get('rows').find('لا توجد حوالات معلّقة في هذه الدفعة.'));
});

test('a chosen amount is validated and sent as a partial transfer',async()=>{
 const elements=new Map(),get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)};
 const item={id:'4',name:'Partial Captain',amount:'200.000',identifier:'test',needsReview:false};
 let rows=[item],posts=0;
 runInNewContext(controller,{
  document:{getElementById:get,createElement:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){}},location:{hash:'#'+'a'.repeat(48)+'.'+'b'.repeat(43)},
  setInterval(){},
  fetch:async(url,options)=>{
   if(options.method==='POST'){
    assert.equal(url,'/api/payout-transfer/4/confirm-partial');
    assert.deepEqual(JSON.parse(options.body),{expectedAmount:'200.000',transferAmount:'100.500'});
    posts++;rows=[];return {ok:true,json:async()=>({ok:true,status:'transferred'})};
   }
   return {ok:true,json:async()=>({rows,group:'Test',period:'2026-12-24',visibleAt:'2026-12-24T17:00Z'})};
  }
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));await tick();
 get('rows').find('تحويل مبلغ معيّن').events.click();
 assert.equal(get('amountRow').hidden,false);assert.equal(get('submit').disabled,true);
 for(const bad of ['0','-5','200.001','1.2345','abc','1.2.3','.']){
  get('amount').value=bad;get('amount').events.input();
  assert.equal(get('submit').disabled,true,bad);await get('submit').onclick();
 }
 assert.equal(posts,0);
 get('amount').value='١٠٠٫٥';get('amount').events.input();
 assert.equal(get('submit').disabled,false);assert.match(get('remaining').textContent,/100\.500.*99\.500/);
 await get('submit').onclick();await tick();
 assert.equal(posts,1);assert.match(get('status').textContent,/100\.500.*99\.500/);
});

test('a missing CliQ can be added from the card and then copied',async()=>{
 const elements=new Map(),get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)};
 let rows=[{id:'5',name:'No Cliq',amount:'6.000',identifier:'',needsReview:false},{id:'6',name:'Has Cliq',amount:'5.000',identifier:'HASIT',needsReview:false}],posts=0;
 runInNewContext(controller,{
  document:{getElementById:get,createElement:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){}},location:{hash:'#'+'a'.repeat(48)+'.'+'b'.repeat(43)},
  setInterval(){},
  fetch:async(url,options)=>{
   if(options.method==='POST'){
    assert.equal(url,'/api/payout-transfer/5/identifier');
    assert.deepEqual(JSON.parse(options.body),{identifier:'SHARKAS1'});
    posts++;rows=[{...rows[0],identifier:'SHARKAS1'},rows[1]];
    return {ok:true,json:async()=>({ok:true,identifier:'SHARKAS1'})};
   }
   return {ok:true,json:async()=>({rows,group:'Test',period:'2026-12-24',visibleAt:'2026-12-24T17:00Z'})};
  }
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));await tick();
 assert.equal(get('rows').children[1].find('إضافة كليك'),undefined);
 get('rows').find('إضافة كليك').events.click();
 await get('cliqSave').onclick();assert.equal(posts,0);
 get('cliq').value=' SHARKAS1 ';await Promise.all([get('cliqSave').onclick(),get('cliqSave').onclick()]);await tick();
 assert.equal(posts,1);assert.equal(get('cliqDialog').open,false);
 assert.equal(get('rows').find('إضافة كليك'),undefined);assert.ok(get('rows').find('SHARKAS1'));
 assert.match(get('status').textContent,/SHARKAS1/);
});

test('keeping a payout releases its card once without requesting a transfer or receipt',async()=>{
 const elements=new Map(),get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)};
 const item={id:'9',name:'Kept Captain',amount:'18.500',identifier:'test',needsReview:true};
 let rows=[item],posts=0;
 runInNewContext(controller,{
  document:{getElementById:get,createElement:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){}},location:{hash:'#'+'a'.repeat(48)+'.'+'b'.repeat(43)},
  setInterval(){},
  fetch:async(url,options)=>{
   if(options.method==='POST'){
    assert.equal(url,'/api/payout-transfer/9/keep');
    assert.deepEqual(JSON.parse(options.body),{expectedAmount:'18.500'});
    posts++;rows=[];
    return {ok:true,json:async()=>({ok:true,status:'kept'})};
   }
   return {ok:true,json:async()=>({rows,group:'Test',period:'2026-12-17',visibleAt:'2026-12-17T17:00Z'})};
  }
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));await tick();
 assert.equal(get('rows').find('تم التحويل'),undefined);
 get('rows').find('إبقاء الرصيد').events.click();
 assert.equal(get('confirmDialog').open,true);assert.equal(get('receiptRow').hidden,true);
 assert.equal(get('submit').textContent,'تأكيد إبقاء الرصيد');
 assert.match(get('confirmText').textContent,/18.500.*Kept Captain/);
 await Promise.all([get('submit').onclick(),get('submit').onclick()]);await tick();
 assert.equal(posts,1);assert.equal(get('confirmDialog').open,false);
 assert.ok(get('rows').find('لا توجد حوالات معلّقة في هذه الدفعة.'));
 assert.match(get('status').textContent,/تم إبقاء/);
});
