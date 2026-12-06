import fs from 'node:fs/promises';
import * as XLSX from 'xlsx';
import {ACCOUNTS,CATEGORIES,monthKey,adjacentMonth,ammanMonth,validateJournal,sum,difference,fils,money} from './finance-core.js';
import {emptyMetrics,SECTION_NAMES,assignMetrics} from './finance-metrics.js';
const TABLES=['ledger_entries','recharge_codes','recharge_requests','weekly_settlement_items','captain_withdrawal_requests','admin_withdrawals','captains'];
const fail=(message,statusCode=400)=>Object.assign(Error(message),{statusCode});
// Explicit whitelist; identifiers below never come from request input.
function source(table){if(!TABLES.includes(table))throw Error('unknown source');return `(SELECT to_jsonb(t)||jsonb_build_object('_finance_deleted',false) p FROM ${table} t UNION ALL SELECT a.payload||jsonb_build_object('_finance_deleted',true,'_finance_deleted_at',a.observed_at) p FROM finance_source_archive a WHERE a.source_table='${table}' AND a.deleted AND NOT EXISTS(SELECT 1 FROM ${table} t WHERE t.id::text=a.source_id))`;}
async function exists(c,t){return !!(await c.query('SELECT to_regclass($1) present',[t])).rows[0].present;}
async function audit(c,actor,action,id,details){await c.query('INSERT INTO finance_audit(user_id,action,entity_id,details) VALUES($1,$2,$3,$4::jsonb)',[actor||null,action,String(id),JSON.stringify(details)]);}
export async function initMonthlyFinance(db){
 const c=await db.connect();try{
 await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('monthly-finance-migration-v1'))");
 await c.query(await fs.readFile(new URL('./migrations/20261205-monthly-finance.sql',import.meta.url),'utf8'));
 for(const table of TABLES){if(!await exists(c,table))continue;
 await c.query(`DROP TRIGGER IF EXISTS finance_capture ON ${table}`);
 await c.query(`CREATE TRIGGER finance_capture AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION finance_capture_source()`);
 await c.query(`DROP TRIGGER IF EXISTS finance_truncate ON ${table}`);
 await c.query(`CREATE TRIGGER finance_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION finance_capture_truncate()`);
 // Existing facts are retained before a future code report reset can remove them.
 const projection=table==='captains'?"jsonb_build_object('id',id,'status',status,'created_at',created_at,'group_state',group_state,'balance_mode',balance_mode)":"to_jsonb(t)-'code'-'phone'-'name'-'password_hash'-'image_data'-'image_token'-'image_mime'-'legacy_image_url'-'reference_text'-'note'-'description'-'payout_identifier'-'cliq_alias'-'bank_name'";
 await c.query(`INSERT INTO finance_source_archive(source_table,source_id,payload) SELECT '${table}',id::text,${projection} FROM ${table} t ON CONFLICT DO NOTHING`);
 }
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
const LEDGER=`WITH raw AS (SELECT p FROM ${source('ledger_entries')} l), entries AS (
 SELECT p->>'id' id,p->>'captain_id' captain_id,(p->>'amount')::numeric amount,p->>'entry_type' type,p->>'reference_type' reference,
 p->>'reversed_entry_id' reversed_id,COALESCE(p->'metadata','{}') metadata,(p->>'created_at')::timestamptz at FROM raw
), classified AS (
 SELECT e.*,COALESCE(o.type,e.type) nature,COALESCE(o.metadata,e.metadata) origin_metadata,
 CASE WHEN COALESCE(o.type,e.type)='PRODUCTION' THEN 'production'
 WHEN COALESCE(o.type,e.type)='CONSUMPTION' THEN 'consumption'
 WHEN COALESCE(o.type,e.type)='ORDER_COMMISSION' THEN 'order_commission'
 WHEN COALESCE(o.type,e.type)='RIDER_COMMISSION' THEN 'extra_commission'
 WHEN COALESCE(o.type,e.type)='WEEKLY_DEDUCTION' AND COALESCE(o.metadata,e.metadata)->>'type'='WEEKLY_FLOOR' THEN 'floor'
 WHEN COALESCE(o.type,e.type)='WEEKLY_DEDUCTION' THEN 'deduction'
 WHEN e.reference='safeer_half_floor_refund' OR e.metadata->>'type'='WEEKLY_FLOOR_PARTIAL_REFUND' THEN 'floor'
 WHEN COALESCE(o.type,e.type)='RECHARGE' THEN 'recharge'
 WHEN COALESCE(o.type,e.type) IN ('WITHDRAWAL','FRIDAY_SETTLEMENT') THEN 'payout'
 ELSE 'unclassified' END category
 FROM entries e LEFT JOIN entries o ON o.id=e.reversed_id
), period AS (SELECT * FROM classified WHERE at >= $1::date AT TIME ZONE 'Asia/Amman' AND at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman')`;
const nsum=expr=>`COALESCE(SUM(${expr}),0)::numeric(20,3)::text`;
async function ledgerReport(c,month){
 const expressions={
 production:"CASE WHEN category='production' THEN amount ELSE 0 END",
 consumption:"CASE WHEN category='consumption' THEN -amount ELSE 0 END",
 order_commission:"CASE WHEN category='order_commission' THEN -amount ELSE 0 END",
 extra_commission:"CASE WHEN category='extra_commission' THEN -amount ELSE 0 END",
 deductions:"CASE WHEN category='deduction' THEN -amount ELSE 0 END",
 floor_net:"CASE WHEN category='floor' THEN -amount ELSE 0 END",
 floor_imposed:"CASE WHEN category='floor' AND amount<0 THEN -amount ELSE 0 END",
 floor_refunded:"CASE WHEN category='floor' AND amount>0 THEN amount ELSE 0 END",
 commission_refunded:"CASE WHEN category IN ('consumption','order_commission','extra_commission') AND amount>0 THEN amount ELSE 0 END",
 prepaid_value:"CASE WHEN category='recharge' THEN amount ELSE 0 END",
 producer_paid:"CASE WHEN category='payout' THEN -amount ELSE 0 END",
 movements_in:'GREATEST(amount,0)',movements_out:'GREATEST(-amount,0)',
 unclassified_value:"CASE WHEN category='unclassified' THEN ABS(amount) ELSE 0 END"
 };
 const sql=Object.entries(expressions).map(([key,expr])=>`${nsum(expr)} ${key}`).join(',');
 const {rows:[x]}=await c.query(`${LEDGER} SELECT ${sql},COUNT(*) FILTER(WHERE category='unclassified')::text unclassified_count,
 COUNT(DISTINCT captain_id) FILTER(WHERE category='floor' AND amount<0)::text floor_captains,
 CASE WHEN COUNT(*) FILTER(WHERE category='consumption' AND type<>'REVERSAL' AND reference IS DISTINCT FROM 'green_partial' AND COALESCE(metadata->>'type','')='ORDER' AND COALESCE(metadata->>'workloadQuantity',metadata->>'quantity','') !~ '^[0-9]+([.][0-9]+)?$')>0 THEN NULL
 ELSE COALESCE(SUM(CASE WHEN category='consumption' AND type<>'REVERSAL' AND reference IS DISTINCT FROM 'green_partial' AND metadata->>'type'='ORDER' AND COALESCE(metadata->>'workloadQuantity',metadata->>'quantity','') ~ '^[0-9]+([.][0-9]+)?$' THEN COALESCE(metadata->>'workloadQuantity',metadata->>'quantity')::numeric ELSE 0 END),0)::text END financial_orders
 FROM period`,[month+'-01']);
 const weekly=(await c.query(`${LEDGER} SELECT COALESCE(origin_metadata->>'weekEnd',to_char(date_trunc('week',at AT TIME ZONE 'Asia/Amman'),'YYYY-MM-DD')) week,${nsum('-amount')} amount FROM period WHERE category='floor' GROUP BY 1 ORDER BY 1`,[month+'-01'])).rows;
 const unknown=(await c.query(`${LEDGER} SELECT type,COALESCE(reference,'') reference,COUNT(*)::text count,${nsum('ABS(amount)')} amount FROM period WHERE category='unclassified' GROUP BY 1,2 ORDER BY 1,2`,[month+'-01'])).rows;
 return {x,weekly,unknown};
}
async function captainBalances(c,month){
 // Exactly the same SUM(amount) convention as getBalance; do NOT discard original reversed rows.
 const {rows:[x]}=await c.query(`WITH per AS (
 SELECT c.id,c.status,c.group_state,
 COALESCE(SUM(l.amount) FILTER(WHERE l.created_at < $1::date AT TIME ZONE 'Asia/Amman'),0) opening,
 COALESCE(SUM(l.amount) FILTER(WHERE l.created_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman'),0) closing,
 BOOL_OR(l.entry_type='PRODUCTION' AND l.amount>0 AND COALESCE(l.reference_type,'')<>'green_partial' AND (l.reversed_at IS NULL OR l.reversed_at >= ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') AND l.created_at >= $1::date AT TIME ZONE 'Asia/Amman' AND l.created_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') produced,
 BOOL_OR(l.entry_type='CONSUMPTION' AND l.amount<0 AND COALESCE(l.reference_type,'')<>'green_partial' AND (l.reversed_at IS NULL OR l.reversed_at >= ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') AND l.created_at >= $1::date AT TIME ZONE 'Asia/Amman' AND l.created_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') consumed
 FROM captains c LEFT JOIN ledger_entries l ON l.captain_id=c.id
 WHERE c.created_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' GROUP BY c.id
 ) SELECT ${nsum('GREATEST(closing,0)')} positive,${nsum('GREATEST(-closing,0)')} negative,
 ${nsum('closing')} net,${nsum('opening')} opening,${nsum('closing')} closing,
 ${nsum('closing-opening')} balance_change,${nsum("CASE WHEN produced AND NOT COALESCE(consumed,false) THEN closing ELSE 0 END")} producer_balances,
 COUNT(*) FILTER(WHERE produced AND NOT COALESCE(consumed,false))::text producer_only_count,${nsum("CASE WHEN produced AND NOT COALESCE(consumed,false) THEN GREATEST(closing,0) ELSE 0 END")} producer_only_positive,${nsum("CASE WHEN produced AND NOT COALESCE(consumed,false) THEN GREATEST(-closing,0) ELSE 0 END")} producer_only_negative,${nsum("CASE WHEN produced AND NOT COALESCE(consumed,false) THEN closing ELSE 0 END")} producer_only_net,
 COUNT(*) FILTER(WHERE consumed AND NOT COALESCE(produced,false))::text consumer_only_count,${nsum("CASE WHEN consumed AND NOT COALESCE(produced,false) THEN GREATEST(closing,0) ELSE 0 END")} consumer_only_positive,${nsum("CASE WHEN consumed AND NOT COALESCE(produced,false) THEN GREATEST(-closing,0) ELSE 0 END")} consumer_only_negative,${nsum("CASE WHEN consumed AND NOT COALESCE(produced,false) THEN closing ELSE 0 END")} consumer_only_net,
 COUNT(*) FILTER(WHERE produced AND consumed)::text both_count,${nsum("CASE WHEN produced AND consumed THEN GREATEST(closing,0) ELSE 0 END")} both_positive,${nsum("CASE WHEN produced AND consumed THEN GREATEST(-closing,0) ELSE 0 END")} both_negative,${nsum("CASE WHEN produced AND consumed THEN closing ELSE 0 END")} both_net,
 COUNT(*) FILTER(WHERE NOT COALESCE(produced,false) AND NOT COALESCE(consumed,false))::text inactive_count,${nsum("CASE WHEN NOT COALESCE(produced,false) AND NOT COALESCE(consumed,false) THEN GREATEST(closing,0) ELSE 0 END")} inactive_positive,${nsum("CASE WHEN NOT COALESCE(produced,false) AND NOT COALESCE(consumed,false) THEN GREATEST(-closing,0) ELSE 0 END")} inactive_negative,${nsum("CASE WHEN NOT COALESCE(produced,false) AND NOT COALESCE(consumed,false) THEN closing ELSE 0 END")} inactive_net,
 ${nsum("CASE WHEN consumed AND NOT COALESCE(produced,false) THEN closing ELSE 0 END")} consumer_balances,
 ${nsum("CASE WHEN status='frozen' THEN closing ELSE 0 END")} frozen_balances,
 ${nsum("CASE WHEN group_state IN ('removed','left','kicked') THEN closing ELSE 0 END")} removed_balances,
 COUNT(*)::text captains,COUNT(*) FILTER(WHERE closing>0)::text positive_count,COUNT(*) FILTER(WHERE closing<0)::text negative_count,COUNT(*) FILTER(WHERE closing=0)::text zero_count FROM per`,[month+'-01']);
 // Group-enforcement is authoritative where present, not just the captain status.
 if(await exists(c,'captain_group_enforcement')){
 const {rows:[r]}=await c.query(`SELECT COALESCE(SUM(l.amount),0)::numeric(20,3)::text total FROM ledger_entries l JOIN captains c ON c.id=l.captain_id WHERE (c.group_state IN ('removed','left','kicked') OR EXISTS(SELECT 1 FROM captain_group_enforcement g WHERE g.captain_id=c.id AND g.removed_from_group)) AND l.created_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman'`,[month+'-01']);x.removed_balances=r.total;
 }
 return x;
}
async function codeReport(c,month){
 const {rows:[x]}=await c.query(`WITH codes AS(SELECT p,(p->>'created_at')::timestamptz issued,(p->>'used_at')::timestamptz used,(p->>'amount')::numeric amount FROM ${source('recharge_codes')} s)
 SELECT COUNT(*) FILTER(WHERE issued >= $1::date AT TIME ZONE 'Asia/Amman' AND issued < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman')::text issued_count,
 ${nsum("CASE WHEN issued >= $1::date AT TIME ZONE 'Asia/Amman' AND issued < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} issued_value,
 COUNT(*) FILTER(WHERE used >= $1::date AT TIME ZONE 'Asia/Amman' AND used < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman')::text used_count,
 ${nsum("CASE WHEN used >= $1::date AT TIME ZONE 'Asia/Amman' AND used < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} used_value,
 COUNT(*) FILTER(WHERE issued < $1::date AT TIME ZONE 'Asia/Amman' AND used >= $1::date AT TIME ZONE 'Asia/Amman' AND used < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman')::text old_used_count,
 ${nsum("CASE WHEN issued < $1::date AT TIME ZONE 'Asia/Amman' AND used >= $1::date AT TIME ZONE 'Asia/Amman' AND used < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} old_used_value FROM codes`,[month+'-01']);
 const byAccountant=(await c.query(`SELECT COALESCE(p->>'issued_by_portal_user_id',p->>'created_by_user_id','غير مسجل') accountant_id,CASE WHEN p->>'issued_by_portal_user_id' IS NULL THEN 'users' ELSE 'portal' END issuer_type,COUNT(*)::text count,${nsum("(p->>'amount')::numeric")} amount FROM ${source('recharge_codes')} s WHERE (p->>'created_at')::timestamptz >= $1::date AT TIME ZONE 'Asia/Amman' AND (p->>'created_at')::timestamptz < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' GROUP BY 1,2 ORDER BY 2,1`,[month+'-01'])).rows;
 // Reconstruct unused balances at the boundary from issuance, usage and observed cancellation dates.
 const {rows:[remaining]}=await c.query(`WITH codes AS(
 SELECT p,(p->>'amount')::numeric amount,(p->>'created_at')::timestamptz issued,(p->>'used_at')::timestamptz used,
 COALESCE((SELECT MIN(observed_at) FROM finance_source_events e WHERE e.source_table='recharge_codes' AND e.source_id=p->>'id' AND ((e.operation='UPDATE' AND e.new_payload->>'status'='cancelled' AND e.old_payload->>'status' IS DISTINCT FROM 'cancelled') OR e.operation='DELETE')),(p->>'_finance_deleted_at')::timestamptz) cancelled
 FROM ${source('recharge_codes')} s WHERE (p->>'created_at')::timestamptz < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman'
 ), available AS(SELECT *, (used IS NULL OR used >= ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') AND (cancelled IS NULL OR cancelled >= ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') AND (p->>'status'<>'cancelled' OR cancelled IS NOT NULL) usable FROM codes)
 SELECT COUNT(*) FILTER(WHERE usable)::text unused_count,${nsum('CASE WHEN usable THEN amount ELSE 0 END')} unused_value,
 ${nsum("CASE WHEN usable AND issued < $1::date AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} codes_carry,
 COUNT(*) FILTER(WHERE p->>'status'='cancelled' AND cancelled IS NULL)::text missing_cancellation_dates FROM available`,[month+'-01']);
 if(month===ammanMonth()||remaining.missing_cancellation_dates==='0')Object.assign(x,{unused_count:remaining.unused_count,unused_value:remaining.unused_value,codes_carry:remaining.codes_carry,valid_codes:remaining.unused_value});
 const installed=(await c.query("SELECT installed_at <= $1::date AT TIME ZONE 'Asia/Amman' complete FROM finance_meta",[month+'-01'])).rows[0].complete;
 if(installed){const {rows:[a]}=await c.query(`WITH cancelled AS(SELECT DISTINCT ON(source_id) source_id,(new_payload->>'amount')::numeric amount FROM finance_source_events WHERE source_table='recharge_codes' AND new_payload->>'status'='cancelled' AND old_payload->>'status' IS DISTINCT FROM 'cancelled' AND operation='UPDATE' AND observed_at >= $1::date AT TIME ZONE 'Asia/Amman' AND observed_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' ORDER BY source_id,observed_at) SELECT COUNT(*)::text cancelled_count,${nsum('amount')} cancelled_value FROM cancelled`,[month+'-01']);Object.assign(x,a);}
 return {x,byAccountant};
}
async function transferReport(c,month){
 const {rows:[x]}=await c.query(`WITH requests AS(SELECT p,(p->>'amount')::numeric amount,(p->>'created_at')::timestamptz at,(p->>'reviewed_at')::timestamptz reviewed FROM ${source('recharge_requests')} s)
 SELECT ${nsum("CASE WHEN at >= $1::date AT TIME ZONE 'Asia/Amman' AND at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} incoming,
 ${nsum("CASE WHEN p->>'status'='approved' AND reviewed >= $1::date AT TIME ZONE 'Asia/Amman' AND reviewed < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} confirmed,
 ${nsum("CASE WHEN (p->>'status'='pending' OR reviewed >= ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman') AND at >= $1::date AT TIME ZONE 'Asia/Amman' AND at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} pending,
 ${nsum("CASE WHEN p->>'status'='rejected' AND reviewed >= $1::date AT TIME ZONE 'Asia/Amman' AND reviewed < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} rejected FROM requests`,[month+'-01']);
 return x;
}
async function withdrawalReport(c,month){
 if(!await exists(c,'captain_withdrawal_requests'))return {};
 const val=(status,date='created_at')=>`CASE WHEN p->>'status' IN (${status.map(s=>"'"+s+"'").join(',')}) AND (p->>'${date}')::timestamptz >= $1::date AT TIME ZONE 'Asia/Amman' AND (p->>'${date}')::timestamptz < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN (p->>'amount')::numeric ELSE 0 END`;
 const {rows:[x]}=await c.query(`SELECT ${nsum(val(['pending','approved','transferred','rejected','kept','cancelled']))} withdrawals,
 ${nsum(val(['approved','transferred'],'reviewed_at'))} approved,${nsum(val(['transferred'],'reviewed_at'))} paid,
 ${nsum(val(['pending','approved']))} withdrawal_pending,${nsum(val(['rejected'],'reviewed_at'))} withdrawal_rejected,
 ${nsum(val(['kept'],'reviewed_at'))} payout_carry FROM ${source('captain_withdrawal_requests')} s`,[month+'-01']);return x;
}
async function confirmedPayouts(c,month){
 const withdrawals=await exists(c,'captain_withdrawal_requests');
 const sources=[`SELECT COALESCE('ledger:'||(p->>'friday_debit_entry_id'),'settlement:'||(p->>'id')) event_key,COALESCE(NULLIF(p->>'amount_due','')::numeric,(p->>'net')::numeric) amount,(p->>'transferred_at')::timestamptz paid_at FROM ${source('weekly_settlement_items')} s WHERE p->>'status'='transferred'`];
 if(withdrawals)sources.push(`SELECT COALESCE('ledger:'||(p->>'ledger_entry_id'),'withdrawal:'||(p->>'id')) event_key,(p->>'amount')::numeric amount,(p->>'reviewed_at')::timestamptz paid_at FROM ${source('captain_withdrawal_requests')} s WHERE p->>'status'='transferred'`);
 const {rows:[r]}=await c.query(`WITH raw AS(${sources.join(' UNION ALL ')}),dedup AS(SELECT event_key,MAX(amount) amount,MAX(paid_at) paid_at,COUNT(DISTINCT amount)>1 OR COUNT(DISTINCT paid_at)>1 conflict FROM raw GROUP BY event_key)
 SELECT ${nsum("CASE WHEN paid_at >= $1::date AT TIME ZONE 'Asia/Amman' AND paid_at < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN GREATEST(amount,0) ELSE 0 END")} paid,
 COUNT(*) FILTER(WHERE (paid_at IS NULL AND amount>0) OR conflict)::text missing FROM dedup`,[month+'-01']);
 return r.missing==='0'&&withdrawals?r.paid:null;
}
async function journalReport(c,month){
 const accounts=(await c.query(`WITH lines AS(SELECT effective_date,debit_account account,amount balance FROM finance_journal UNION ALL SELECT effective_date,credit_account,-amount FROM finance_journal UNION ALL SELECT effective_date,account,CASE WHEN account IN ('producer_payable','prepaid','accountant_payable','other_payable','accrued_expense','debt') THEN -amount ELSE amount END FROM finance_account_openings)
 SELECT account,COALESCE(SUM(balance) FILTER(WHERE effective_date < $1::date),0)::numeric(20,3)::text opening,
 COALESCE(SUM(balance) FILTER(WHERE effective_date < $1::date+interval '1 month'),0)::numeric(20,3)::text closing,
 COALESCE(SUM(balance) FILTER(WHERE effective_date >= $1::date AND effective_date < $1::date+interval '1 month'),0)::numeric(20,3)::text movement FROM lines GROUP BY account`,[month+'-01'])).rows;
 const byAccount=Object.fromEntries(accounts.map(a=>[a.account,a]));
 const initialized=new Set((await c.query("SELECT account FROM finance_account_openings WHERE effective_date <= $1::date",[month+'-01'])).rows.map(x=>x.account));
 const get=(a,field='closing')=>['expense','external_revenue','capital'].includes(a)?byAccount[a]?.[field]??null:initialized.has(a)?byAccount[a]?.[field]??'0.000':null;
 const assets={},liabilities={};for(const [a,[,type]] of Object.entries(ACCOUNTS))if(['asset','fixed'].includes(type))assets[a]=get(a);else if(type==='liability')liabilities[a]=get(a)==null?null:money(-fils(get(a)));
 const expense=get('expense','movement')??'0.000',revenue=get('external_revenue','movement')==null?'0.000':money(-fils(get('external_revenue','movement')));
 const list=(await c.query('SELECT id,effective_date,debit_account,credit_account,amount,category,note,source_key,correction_of,attachment IS NOT NULL has_attachment,created_at FROM finance_journal WHERE effective_date >= $1::date AND effective_date < $1::date+interval \'1 month\' ORDER BY effective_date DESC,id DESC LIMIT 500',[month+'-01'])).rows;
 const expenseCategories=(await c.query(`SELECT category,${nsum("CASE WHEN debit_account='expense' THEN amount WHEN credit_account='expense' THEN -amount ELSE 0 END")} amount FROM finance_journal WHERE effective_date >= $1::date AND effective_date < $1::date+interval '1 month' GROUP BY category ORDER BY category`,[month+'-01'])).rows;
 const {rows:[cash]}=await c.query(`SELECT ${nsum("CASE WHEN debit_account IN ('cash','bank','wallet') AND credit_account NOT IN ('cash','bank','wallet') THEN amount ELSE 0 END")} receipts,
 ${nsum("CASE WHEN credit_account IN ('cash','bank','wallet') AND debit_account NOT IN ('cash','bank','wallet') THEN amount ELSE 0 END")} payments FROM finance_journal WHERE effective_date >= $1::date AND effective_date < $1::date+interval '1 month' AND category<>'opening'`,[month+'-01']);
 return {assets,liabilities,expense,revenue,list,expenseCategories,cash,carry:sum(...['cash','bank','wallet'].map(a=>get(a,'opening')))};
}
async function legacyExpenses(c,month){
 if(!await exists(c,'admin_withdrawals'))return {expense:null,paid:null};
 const {rows:[r]}=await c.query(`WITH amounts AS(SELECT (p->>'amount')::numeric amount,p->>'category' category,(p->>'expense_date')::date date,(p->>'voided_at')::timestamptz voided FROM ${source('admin_withdrawals')} s)
 SELECT ${nsum("CASE WHEN category<>'owner' AND date >= $1::date AND date < $1::date+interval '1 month' THEN amount ELSE 0 END") } gross,
 ${nsum("CASE WHEN category<>'owner' AND voided >= $1::date AT TIME ZONE 'Asia/Amman' AND voided < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} reversed,
 ${nsum("CASE WHEN date >= $1::date AND date < $1::date+interval '1 month' THEN amount ELSE 0 END")} paid_gross,
 ${nsum("CASE WHEN voided >= $1::date AT TIME ZONE 'Asia/Amman' AND voided < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman' THEN amount ELSE 0 END")} paid_reversed FROM amounts`,[month+'-01']);
 return {expense:difference(r.gross,r.reversed),paid:difference(r.paid_gross,r.paid_reversed)};
}
export async function buildMonthlyReport(c,month){
 monthKey(month);const sections=emptyMetrics(), warnings=[
 'الإنتاج تكلفة مستحقة والاستهلاك إيراد مكتسب؛ يُعكس كل إلغاء بتاريخ حركة العكس دون حذف الحركة الأصلية من الفترة السابقة.',
 'أرصدة الشحن والأكواد ليست إيرادات. دفع المنتجين تدفق نقدي وتسوية التزام ولا يُسجّل تكلفة إنتاج ثانية.',
 'الأرصدة الموجبة مختلطة الطبيعة؛ لا يمكن تقسيمها بأمان إلى شحن مسبق ومستحقات إنتاج دون تسوية موثقة.',
 'التحصيلات غير المربوطة باستحقاق محدد لا توزّع افتراضيًا بين الأرضيات والعمولات. صافي الربح النقدي غير متوفر دون هذا الربط.',
 'تصنيف المنتج فقط والمستهلك فقط والمنتج والمستهلك يعتمد على حركات الإنتاج والاستهلاك خلال الشهر. الفئات منفصلة؛ الأرصدة تشمل المرحّل حتى نهاية الفترة، ولا تعني ربح الشهر. حالة التجميد والإزالة من القروب هي الحالة الحالية المتوفرة.',
 'رصيد حساب يدوي غير مهيأ يظهر كغير متوفر. القيود اليدوية لا تغيّر أرصدة الكباتن. لا تُدخل مستحقات الكباتن أو الأكواد مرة أخرى ضمن الموجودات اليدوية.',
 'إعادة بناء الماضي تعتمد على الحركات المتبقية. السجلات المحذوفة قبل تركيب هذا الإصدار لا يمكن استعادتها أو اختلاقها.'
 ];
 const {x:l,weekly,unknown}=await ledgerReport(c,month),b=await captainBalances(c,month),codes=await codeReport(c,month),transfers=await transferReport(c,month),withdrawals=await withdrawalReport(c,month),j=await journalReport(c,month),legacy=await legacyExpenses(c,month);
 // A ledger debit may reserve an approved withdrawal; only the actual transferred record proves payment.
 l.producer_paid=await confirmedPayouts(c,month);
 const netCommission=difference(sum(l.consumption,l.order_commission,l.extra_commission),l.production);
 const revenue=sum(l.consumption,l.order_commission,l.extra_commission,l.deductions,l.floor_net,j.revenue),expenses=sum(l.production,j.expense,legacy.expense);
 const currentAssets=sum(b.negative,...Object.entries(ACCOUNTS).filter(([,v])=>v[1]==='asset').map(([a])=>j.assets[a]));
 const classifiedPositive=sum(j.liabilities.producer_payable,j.liabilities.prepaid);
 const classificationMatches=classifiedPositive!==null&&classifiedPositive===b.positive;
 const totalAssets=sum(currentAssets,j.assets.equipment),totalLiabilities=classificationMatches?sum(...Object.values(j.liabilities)):null;
 if(!classificationMatches)warnings.push('تقسيم الأرصدة الموجبة إلى إنتاج وشحن مسبق غير مطابق أو غير مهيأ؛ إجمالي الالتزامات النهائي غير متوفر.');
 assignMetrics(sections,'summary',{revenue,assets:totalAssets,liabilities:totalLiabilities,expenses,profit:l.unclassified_count==='0'?difference(revenue,expenses):null,carry:j.carry,net_assets:difference(totalAssets,totalLiabilities)});
 assignMetrics(sections,'activity',{...l,producer_accrued:l.production,net_commission:netCommission});
 assignMetrics(sections,'floors',l);assignMetrics(sections,'balances',{...b,captain_receivable:b.negative,captain_payable:classificationMatches?classifiedPositive:null});assignMetrics(sections,'codes',{...codes.x,prepaid_value:l.prepaid_value});
 assignMetrics(sections,'transfers',{...transfers,outgoing:l.producer_paid});assignMetrics(sections,'payouts',{...withdrawals,producer_due:l.production,producer_paid:l.producer_paid});
 assignMetrics(sections,'assets',{...j.assets,asset_captains:b.negative,current_assets:currentAssets,fixed_assets:j.assets.equipment,total_assets:totalAssets});
 assignMetrics(sections,'liabilities',{...j.liabilities,total_liabilities:totalLiabilities});
 const cashExpected=sum(...['cash','bank','wallet'].map(a=>j.assets[a]));
 const count=(await c.query("SELECT amount::text FROM finance_cash_counts WHERE business_date >= $1::date AND business_date < $1::date+interval '1 month' ORDER BY business_date DESC,id DESC LIMIT 1",[month+'-01'])).rows[0]?.amount??null;
 const cashDelta=difference(cashExpected,count);
 const expected=difference(sum(b.opening,l.movements_in),l.movements_out),delta=difference(expected,b.closing);
 assignMetrics(sections,'reconciliation',{recon_opening:b.opening,movements_in:l.movements_in,movements_out:l.movements_out,expected,actual:b.closing,difference:delta,unclassified_count:l.unclassified_count,unclassified_value:l.unclassified_value,cash_expected:cashExpected,cash_actual:count,cash_difference:cashDelta,unmatched:money(fils(delta)<0n?-fils(delta):fils(delta))});
 if(cashDelta!==null&&fils(cashDelta)!==0n)warnings.unshift('تنبيه: فرق مطابقة النقد اليدوي '+cashDelta+' د.أ؛ دفاتر النقد اليدوية تحتاج أيضًا مطابقة التدفقات الآلية الظاهرة في التقرير.');
 if(fils(delta)!==0n)warnings.unshift('تنبيه: يوجد فرق محاسبي بقيمة '+delta+' د.أ؛ لم يتم تعديل الأرصدة لمعالجته.');
 if(l.unclassified_count!=='0')warnings.unshift('يوجد '+l.unclassified_count+' حركة غير مصنفة؛ صافي الربح النهائي محجوب لحين التحقق من طبيعتها.');
 return {version:1,month,status:'open',asOf:new Date().toISOString(),timezone:'Asia/Amman',currency:'JOD',sections,sectionNames:SECTION_NAMES,weeklyFloors:weekly,codesByAccountant:codes.byAccountant,unclassified:unknown,journal:j.list,expenseCategories:j.expenseCategories,
 manualRevenue:j.revenue,manualExpense:j.expense,legacyAdminExpense:legacy.expense,knownProfit:difference(revenue,expenses),recordedCash:{confirmedTransfers:transfers.confirmed,producerPayments:l.producer_paid,manualReceipts:j.cash.receipts,manualPayments:j.cash.payments,legacyAdminPayments:legacy.paid},
 warnings,missing:Object.entries(sections).flatMap(([section,items])=>items.filter(x=>x.value===null).map(x=>({section,key:x.key,label:x.label,reason:x.reason}))),reconciliationAlert:fils(delta)!==0n||(cashDelta!==null&&fils(cashDelta)!==0n)};
}
async function readReport(c,month){
 const row=(await c.query('SELECT snapshot,closed_at FROM finance_months WHERE month=$1::date',[month+'-01'])).rows[0];
 if(!row)return buildMonthlyReport(c,month);
 const {rows:[late]}=await c.query(`SELECT COUNT(*)::text count FROM finance_source_events WHERE observed_at>$2::timestamptz AND COALESCE(NULLIF(new_payload->>'created_at','')::timestamptz,observed_at) < ($1::date+interval '1 month') AT TIME ZONE 'Asia/Amman'`,[month+'-01',row.closed_at]);
 return {...row.snapshot,status:'closed',closedAt:row.closed_at,lateSourceChanges:late.count};
}
export async function closeFinanceMonth(db,month,actor=null,now=new Date()){
 monthKey(month);if(month>=ammanMonth(now))throw fail('التسكير متاح للشهر المنتهي فقط للحفاظ على نسخة كاملة من الشهر');
 const c=await db.connect();try{
 await c.query('SELECT pg_advisory_lock(hashtext($1))',['finance-month:'+month]);await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
 const previous=await c.query('SELECT snapshot FROM finance_months WHERE month=$1::date',[month+'-01']);
 if(previous.rowCount){await c.query('COMMIT');return {alreadyClosed:true,report:previous.rows[0].snapshot};}
 const report=await buildMonthlyReport(c,month);report.status='closed';report.closedAt=now.toISOString();
 const r=await c.query('INSERT INTO finance_months(month,snapshot,closed_by) VALUES($1::date,$2::jsonb,$3) ON CONFLICT DO NOTHING RETURNING month',[month+'-01',JSON.stringify(report),actor]);
 if(r.rowCount)await audit(c,actor,'month.close',month,{knownProfit:report.knownProfit,missing:report.missing.map(x=>x.key),reconciliationAlert:report.reconciliationAlert});
 await c.query('COMMIT');return {alreadyClosed:!r.rowCount,report};
 }catch(e){await c.query('ROLLBACK');throw e;}finally{await c.query('SELECT pg_advisory_unlock(hashtext($1))',['finance-month:'+month]);c.release();}
}
export function startFinanceScheduler(db,logger){
 let busy=false;const tick=async()=>{if(busy)return;busy=true;try{
 const first=(await db.query("SELECT to_char(installed_at AT TIME ZONE 'Asia/Amman','YYYY-MM') month FROM finance_meta")).rows[0]?.month;
 const end=ammanMonth();for(let m=first;m&&m<end;m=adjacentMonth(m,1))await closeFinanceMonth(db,m);
 }catch(error){logger.error({error},'Monthly finance close failed; retrying without changing balances');}finally{busy=false;}};
 // PostgreSQL period boundaries use Jordan time, including catch-up after downtime.
 let stopped=false,boundaryTimer;
 const scheduleBoundary=async()=>{try{const {rows:[r]}=await db.query("SELECT GREATEST(1,EXTRACT(EPOCH FROM ((date_trunc('month',now() AT TIME ZONE 'Asia/Amman')+interval '1 month') AT TIME ZONE 'Asia/Amman'-now()))*1000)::bigint::text delay");if(stopped)return;boundaryTimer=setTimeout(()=>{void tick();void scheduleBoundary();},Math.min(Number(r.delay),86400000));boundaryTimer.unref();}catch(error){if(!stopped){boundaryTimer=setTimeout(()=>void scheduleBoundary(),30000);boundaryTimer.unref();logger.error({error},'Finance boundary scheduler will retry');}}};
 const timer=setInterval(tick,30000);timer.unref();void tick();void scheduleBoundary();return ()=>{stopped=true;clearInterval(timer);clearTimeout(boundaryTimer);};
}
async function transaction(db,fn,readOnly=false){const c=await db.connect();try{await c.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
async function writableMonth(c,date){
 const month=date.slice(0,7);if((await c.query("SELECT $1::date > (now() AT TIME ZONE 'Asia/Amman')::date future",[date])).rows[0].future)throw fail('لا يمكن تسجيل حركة بتاريخ مستقبلي');
 await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['finance-month:'+month]);
 if((await c.query('SELECT 1 FROM finance_months WHERE month=$1::date',[month+'-01'])).rowCount)throw fail('الشهر مسكّر؛ سجّل تسوية موثقة في شهر مفتوح مع مرجع القيد السابق',409);
}
function decodeAttachment(value){
 if(!value)return {data:null,mime:null};const m=String(value).match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
 if(!m)throw fail('ارفع صورة PNG أو JPEG أو WebP');const data=Buffer.from(m[2],'base64');
 const good=m[1]==='image/png'?data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):m[1]==='image/jpeg'?data[0]===255&&data[1]===216&&data[2]===255:data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP';
 if(!good||data.length>5242880)throw fail('صورة غير صالحة أو أكبر من 5MB');return {data,mime:m[1]};
}
export function registerMonthlyFinance(app,{db,requireRoles}){
 const guard={preHandler:[requireRoles('admin'),async(req,reply)=>{if(reply.sent)return;if(req.user?.delegated||req.user?.captainId)return reply.code(403).send({error:'main_admin_only'});reply.header('Cache-Control','no-store');}]};
 app.get('/api/admin/finance/config',guard,async()=>({accounts:ACCOUNTS,categories:CATEGORIES,month:ammanMonth()}));
 app.get('/api/admin/finance/report',guard,async req=>{const month=monthKey(req.query?.month||ammanMonth());return transaction(db,async c=>({report:await readReport(c,month),previous:month==='2000-01'?null:await readReport(c,adjacentMonth(month,-1))}),true);});
 app.get('/api/admin/finance/archive',guard,async()=>({months:(await db.query("SELECT to_char(month,'YYYY-MM') month,closed_at FROM finance_months ORDER BY month DESC")).rows}));
 app.post('/api/admin/finance/close',guard,async req=>closeFinanceMonth(db,monthKey(req.body?.month),req.user.sub));
 app.post('/api/admin/finance/journal',guard,async req=>{
 const v=validateJournal(req.body),attachment=decodeAttachment(req.body?.attachment);
 return transaction(db,async c=>{
 await writableMonth(c,v.date);
 if(v.correctionOf&&!(await c.query('SELECT id FROM finance_journal WHERE id=$1',[v.correctionOf])).rowCount)throw fail('القيد المصحح غير موجود');
 const r=await c.query(`INSERT INTO finance_journal(request_id,effective_date,debit_account,credit_account,amount,category,note,source_key,correction_of,attachment,attachment_mime,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(request_id) DO NOTHING RETURNING id`,[v.requestId,v.date,v.debit,v.credit,v.amount,v.category,v.note,v.sourceKey,v.correctionOf,attachment.data,attachment.mime,req.user.sub]);
 if(r.rowCount)await audit(c,req.user.sub,'journal.create',r.rows[0].id,{...v,hasAttachment:!!attachment.data});
 else {const previous=(await c.query('SELECT effective_date::text date,debit_account debit,credit_account credit,amount::text amount,category,note,source_key FROM finance_journal WHERE request_id=$1',[v.requestId])).rows[0];if(previous.date!==v.date||previous.amount!==v.amount||previous.debit!==v.debit||previous.credit!==v.credit||previous.note!==v.note||previous.category!==v.category||previous.source_key!==v.sourceKey)throw fail('معرّف العملية مستخدم لبيانات أخرى',409);}
 return {ok:true,alreadyExists:!r.rowCount,id:r.rows[0]?.id};});
 });
 app.post('/api/admin/finance/opening',guard,async req=>{
 const b=req.body||{},date=String(b.date||'');monthKey(date.slice(0,7));
 if(!ACCOUNTS[b.account]||!['asset','fixed','liability'].includes(ACCOUNTS[b.account][1])||!/^20\d{2}-(0[1-9]|1[0-2])-01$/.test(date)||!String(b.note||'').trim()||String(b.note).length>2000)throw fail('حساب أو تاريخ افتتاحي غير صالح؛ اختر أول يوم في الشهر وأضف ملاحظة');
 const amount=money(fils(b.amount));return transaction(db,async c=>{await writableMonth(c,date);
 if((await c.query('SELECT 1 FROM finance_journal WHERE (debit_account=$1 OR credit_account=$1) AND effective_date<$2::date',[b.account,date])).rowCount)throw fail('يوجد قيد أقدم من تاريخ الافتتاح؛ اختر بداية أقدم أو سجل تسوية');
 const r=await c.query('INSERT INTO finance_account_openings(account,effective_date,amount,note,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING account',[b.account,date,amount,b.note,req.user.sub]);if(!r.rowCount)throw fail('رصيد البداية مسجل؛ استخدم قيد تسوية لتعديله',409);await audit(c,req.user.sub,'account.opening',b.account,{date,amount,note:b.note});return {ok:true};});
 });
 app.post('/api/admin/finance/cash-count',guard,async req=>{
 const b=req.body||{},date=String(b.date||'');monthKey(date.slice(0,7));if(!/^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||!String(b.note||'').trim()||String(b.note).length>2000)throw fail('تاريخ أو ملاحظة غير صالحين');
 return transaction(db,async c=>{await writableMonth(c,date);const amount=money(fils(b.amount));const r=await c.query('INSERT INTO finance_cash_counts(business_date,amount,note,created_by) VALUES($1,$2,$3,$4) RETURNING id',[date,amount,b.note,req.user.sub]);await audit(c,req.user.sub,'cash.count',r.rows[0].id,{date,amount,note:b.note});return {ok:true};});
 });
 app.get('/api/admin/finance/attachment/:id',guard,async(req,reply)=>{const r=await db.query('SELECT attachment,attachment_mime FROM finance_journal WHERE id=$1',[req.params.id]);if(!r.rows[0]?.attachment)return reply.code(404).send({error:'not_found'});return reply.header('X-Content-Type-Options','nosniff').type(r.rows[0].attachment_mime).send(r.rows[0].attachment);});
 app.get('/api/admin/finance/audit',guard,async()=>({entries:(await db.query('SELECT id,user_id,action,entity_id,details,created_at FROM finance_audit ORDER BY id DESC LIMIT 300')).rows}));
 app.get('/api/admin/finance/annual',guard,async req=>{
 const year=String(req.query?.year||ammanMonth().slice(0,4));if(!/^20\d{2}$/.test(year))throw fail('سنة غير صالحة');
 return transaction(db,async c=>{const months=[];for(let i=1;i<=12;i++){const m=year+'-'+String(i).padStart(2,'0');if(m>ammanMonth())break;const r=await readReport(c,m);months.push({month:m,status:r.status,summary:r.sections.summary,balances:r.sections.balances});}
 const keys=['revenue','expenses','profit','cash_flow'];return {year,months,totals:Object.fromEntries(keys.map(k=>[k,sum(...months.map(m=>m.summary.find(x=>x.key===k).value))])),note:'الإيرادات والمصاريف تدفقات تُجمع؛ الموجودات والالتزامات والأرصدة تؤخذ من نهاية آخر شهر ولا تجمع عبر الأشهر.'};});
 });
 app.get('/api/admin/finance/export',guard,async(req,reply)=>{
 if(req.query?.year){
 const year=String(req.query.year);if(!/^20\d{2}$/.test(year))throw fail('سنة غير صالحة');
 const reports=await transaction(db,async c=>{const rows=[];for(let i=1;i<=12;i++){const m=year+'-'+String(i).padStart(2,'0');if(m>ammanMonth())break;rows.push(await readReport(c,m));}return rows;},true);
 const book=XLSX.utils.book_new(),keys=['revenue','expenses','profit','cash_flow'];
 const rows=reports.map(r=>[r.month,r.status,...keys.map(k=>r.sections.summary.find(x=>x.key===k).value??'بيانات غير متوفرة')]);
 XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['السنة',year],['الشهر','الحالة','الإيرادات','المصاريف','الربح','التدفق النقدي'],...rows,['إجمالي السنة','',...keys.map(k=>sum(...reports.map(r=>r.sections.summary.find(x=>x.key===k).value))??'بيانات غير متوفرة')]]),'التقرير السنوي');
 if(reports.length){const last=reports.at(-1);for(const key of ['assets','liabilities','balances'])XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['أرصدة نهاية',last.month],...last.sections[key].map(x=>[x.label,x.value??'بيانات غير متوفرة'])]),SECTION_NAMES[key].slice(0,31));}
 return reply.header('Content-Disposition',`attachment; filename="finance-${year}.xlsx"`).type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
 }
 const month=monthKey(req.query?.month||ammanMonth()),r=await transaction(db,c=>readReport(c,month),true);const book=XLSX.utils.book_new();
 for(const [key,items] of Object.entries(r.sections)){const sheet=XLSX.utils.aoa_to_sheet([['التقرير',SECTION_NAMES[key]],['الشهر',month],['الحالة',r.status],['آخر تحديث',r.asOf],['البند','القيمة','الوحدة','ملاحظات'],...items.map(x=>[x.label,x.value??'بيانات غير متوفرة',x.type==='count'?'عدد':'د.أ',x.reason||''])]);sheet['!cols']=[{wch:65},{wch:24},{wch:10},{wch:70}];sheet['!views']=[{RTL:true}];XLSX.utils.book_append_sheet(book,sheet,SECTION_NAMES[key].slice(0,31));}
 XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['ملاحظات محاسبية'],...r.warnings.map(x=>[x])]),'الملاحظات');
 XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(r.weeklyFloors),'الأرضيات حسب الأسبوع');XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(r.codesByAccountant),'الأكواد حسب المحاسب');
 return reply.header('Content-Disposition',`attachment; filename="finance-${month}.xlsx"`).type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
 });
 app.get('/admin/finance',guard,async(req,reply)=>reply.type('text/html').send(await fs.readFile(new URL('./Finance.html',import.meta.url),'utf8')));
 // The UI is injected into the existing administration page and reuses its authenticated bearer token.
 app.get('/finance-ui.js',async(req,reply)=>reply.type('text/javascript').send(await fs.readFile(new URL('./finance-ui.js',import.meta.url),'utf8')));
}
