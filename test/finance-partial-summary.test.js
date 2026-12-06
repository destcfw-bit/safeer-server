import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../Finance.html',import.meta.url),'utf8');
const fragment=html.slice(html.indexOf('function ownerSummary('),html.indexOf('function render(){'));
const summary=new Function('escapeHtml','display',fragment+';return ownerSummary;')(x=>String(x??''),(x)=>x==null?'غير متوفر':String(x));
const report=(profit,knownProfit)=>({month:'2026-12',knownProfit,manualExpense:'0.000',legacyAdminExpense:'0.000',sections:{summary:[{key:'profit',value:profit}],balances:[{key:'positive',value:'466.650'}],activity:[],floors:[]}});
test('known profit stays visible with an explicit incomplete warning',()=>{const s=summary(report(null,'48.750'));assert.match(s,/48\.750/);assert.match(s,/الحساب ناقص وغير نهائي/);assert.match(s,/الحركات المصنّفة فقط/);assert.match(s,/466\.650/);assert.doesNotMatch(s,/بانتظار استكمال البيانات/);});
test('final profit takes precedence over provisional figures',()=>{const s=summary(report('20.001','48.750'));assert.match(s,/20\.001/);assert.doesNotMatch(s,/48\.750|الحساب ناقص وغير نهائي/);});
test('zero and losses remain numbers; missing values are never invented',()=>{assert.match(summary(report(null,'0.000')),/0\.000/);assert.match(summary(report(null,'-3.125')),/-3\.125/);const s=summary(report(null,null));assert.match(s,/غير متوفر/);assert.doesNotMatch(s.slice(s.indexOf('<article'),s.indexOf('</article>')),/0\.000|undefined|NaN/);});
