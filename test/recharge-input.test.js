import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import fs from 'node:fs/promises';import tools from '../recharge-code.cjs';
const {normalizeRechargeCode,errorMessage}=tools;
test('recharge paste accepts code alone and exactly one code in a message',()=>{
 for(const value of ['3zwa-xq6c-xyhh','إرسال · شحن الآن 3ZWA-XQ6C-XYHH','كودك: \u20663ZWA–XQ6C–XYHH\u2069\nشحن الآن','3ZWA - XQ6C - XYHH'])assert.equal(normalizeRechargeCode(value),'3ZWA-XQ6C-XYHH');
 assert.equal(normalizeRechargeCode('كود الشحن SF-ABCD2345 إرسال'),'SF-ABCD2345');assert.equal(normalizeRechargeCode('ABSH-1234-ABCD'),'ABSH-1234-ABCD');
 for(const value of ['',null,'شحن الآن','SF-ABCD2345 ثم SF-EFGH6789','x'.repeat(4097)])assert.throws(()=>normalizeRechargeCode(value),/invalid_recharge_code/);
});
test('recharge errors are readable Arabic without exposing technical codes',()=>{
 for(const code of ['invalid_recharge_code','recharge_code_not_active','recharge_code_used','recharge_code_cancelled','recharge_code_for_other_captain','unexpected_db_error']){const message=errorMessage(code);assert.match(message,/[\u0600-\u06FF]/);assert.doesNotMatch(message,/recharge_|db_error/)}
 assert.match(errorMessage('recharge_code_used'),/مستخدم/);assert.match(errorMessage('recharge_code_cancelled'),/ملغى/);
});
test('actual captain submit normalizes pasted text, prevents double submit, and recovers after rejection',async()=>{
 const html=await fs.readFile(new URL('../Captain.html',import.meta.url),'utf8');const code=html.slice(html.indexOf('  async function redeemCode(e){'),html.indexOf('\n  async function changePassword',html.indexOf('  async function redeemCode(e){')));
 const input={value:'إرسال شحن الآن 3ZWA-XQ6C-XYHH'},button={disabled:false},messages=[],calls=[];let resolveApi;
 const context={window:{RechargeCode:tools},token:'test',$:()=>input,showLoading(){},hideLoading(){},toast:(...args)=>messages.push(args),loadData:async()=>{},api:async(...args)=>{calls.push(args);return await new Promise(r=>resolveApi=r)}};
 vm.createContext(context);vm.runInContext(code+'\nthis.submitRecharge=redeemCode',context);
 const form={querySelector:()=>button,reset(){input.value=''}},event={preventDefault(){},target:form,currentTarget:form,submitter:null};
 const first=context.submitRecharge(event);await context.submitRecharge(event);assert.equal(calls.length,1);assert.equal(calls[0][2],'3ZWA-XQ6C-XYHH');resolveApi({ok:false,message:'recharge_code_used'});await first;assert.equal(button.disabled,false);assert.match(messages.at(-1)[0],/مستخدم/);assert.equal(input.value,'3ZWA-XQ6C-XYHH');
 context.api=async()=>({ok:true,message:'تم الشحن'});await context.submitRecharge(event);assert.equal(input.value,'');assert.equal(messages.at(-1)[1],'success');
 assert.match(html,/id="rechargeCode"[^>]+dir="ltr"/);assert.match(html,/recharge-code.js\?v=20261211.1/);
});
