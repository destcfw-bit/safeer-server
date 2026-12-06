const FACTS=`SELECT to_jsonb(l) p FROM ledger_entries l UNION ALL SELECT a.payload FROM finance_source_archive a WHERE a.source_table='ledger_entries' AND a.deleted AND NOT EXISTS(SELECT 1 FROM ledger_entries l WHERE l.id::text=a.source_id)`;
export const GROUP_ADJUSTMENTS_SQL=`WITH facts AS(${FACTS}),classified AS(
 SELECT (f.p->>'amount')::numeric amount,f.p->>'entry_type' entry_type,
 CASE WHEN COALESCE(o.p->>'entry_type',f.p->>'entry_type') NOT IN ('MANUAL_CREDIT','MANUAL_DEBIT','MANUAL_ADJUSTMENT') THEN 'other'
 WHEN COALESCE(o.p->>'reference_type',f.p->>'reference_type')='safeer_half_floor_refund' OR COALESCE(o.p->'metadata',f.p->'metadata')->>'type' IN ('WEEKLY_FLOOR_PARTIAL_REFUND','WEEKLY_FLOOR') THEN 'other'
 WHEN LOWER(COALESCE(o.p->>'reference_type',f.p->>'reference_type','')||' '||COALESCE(COALESCE(o.p->'metadata',f.p->'metadata')->>'type','')) ~ '(bonus|reward|challenge|clean_slate|balance_zero)' THEN 'other'
 WHEN COALESCE(o.p->>'reference_type',f.p->>'reference_type') IN ('google_balance_transfer','old_script_balance_import','legacy_balance_addition','migration_balance') THEN 'import'
 WHEN COALESCE(o.p->>'created_by_user_id',f.p->>'created_by_user_id') IS NOT NULL OR COALESCE(o.p->>'reference_type',f.p->>'reference_type')='accountant_balance_set' OR COALESCE(o.p->'metadata',f.p->'metadata')->>'type'='BALANCE_SET' THEN 'manual'
 ELSE 'unknown' END kind
 FROM facts f LEFT JOIN facts o ON o.p->>'id'=f.p->>'reversed_entry_id')
SELECT COALESCE(SUM(amount) FILTER(WHERE kind='manual' AND entry_type<>'REVERSAL' AND amount>0),0)::numeric(20,3)::text manual_added,
 COALESCE(SUM(-amount) FILTER(WHERE kind='manual' AND entry_type<>'REVERSAL' AND amount<0),0)::numeric(20,3)::text manual_deducted,
 COALESCE(SUM(amount) FILTER(WHERE kind='manual'),0)::numeric(20,3)::text manual_net,
 COALESCE(SUM(amount) FILTER(WHERE kind='manual' AND entry_type='REVERSAL'),0)::numeric(20,3)::text manual_reversal_net,
 COUNT(*) FILTER(WHERE kind='manual' AND entry_type<>'REVERSAL')::text manual_count,
 COALESCE(SUM(amount) FILTER(WHERE kind='import'),0)::numeric(20,3)::text imported_balance_net,
 COALESCE(SUM(ABS(amount)) FILTER(WHERE kind='unknown'),0)::numeric(20,3)::text unknown_adjustments,
 COUNT(*) FILTER(WHERE kind='unknown')::text unknown_adjustment_count FROM classified`;
async function paymentSource(c,table){
 const exists=(await c.query('SELECT to_regclass($1) present',[table])).rows[0].present;
 if(!exists)return null;
 const rows=`SELECT to_jsonb(t) p FROM ${table} t UNION ALL SELECT a.payload p FROM finance_source_archive a WHERE a.source_table='${table}' AND a.deleted AND NOT EXISTS(SELECT 1 FROM ${table} t WHERE t.id::text=a.source_id)`;
 return rows;
}
export async function groupPaymentsAndAdjustments(c){
 const adjustments=(await c.query(GROUP_ADJUSTMENTS_SQL)).rows[0],sources=[];
 const weekly=await paymentSource(c,'weekly_settlement_items'),withdrawals=await paymentSource(c,'captain_withdrawal_requests');
 if(weekly)sources.push(`SELECT COALESCE('ledger:'||(p->>'friday_debit_entry_id'),'weekly:'||(p->>'id')) key,COALESCE(NULLIF(p->>'amount_due','')::numeric,(p->>'net')::numeric) amount,(p->>'transferred_at')::timestamptz at,p->>'friday_debit_entry_id' ledger_id FROM (${weekly}) s WHERE (p->>'status'='transferred' OR (p->>'status'='archived' AND p->>'transferred_at' IS NOT NULL))`);
 if(withdrawals)sources.push(`SELECT COALESCE('ledger:'||(p->>'ledger_entry_id'),'withdrawal:'||(p->>'id')) key,(p->>'amount')::numeric amount,(p->>'reviewed_at')::timestamptz at,p->>'ledger_entry_id' ledger_id FROM (${withdrawals}) s WHERE p->>'status'='transferred'`);
 if(!sources.length)return {...adjustments,producer_paid_known:null,producer_paid_count:null,payment_sources_complete:false,payment_issues:null};
 const {rows:[paid]}=await c.query(`WITH facts AS(${FACTS}),payments AS(${sources.join(' UNION ALL ')}),dedup AS(
 SELECT key,MAX(amount) amount,MAX(at) at,MAX(ledger_id) ledger_id,COUNT(DISTINCT amount)>1 OR COUNT(DISTINCT at)>1 conflict FROM payments GROUP BY key),valid AS(
 SELECT *,EXISTS(SELECT 1 FROM facts f WHERE f.p->>'reversed_entry_id'=ledger_id) reversed FROM dedup)
 SELECT COALESCE(SUM(amount) FILTER(WHERE amount>0 AND at IS NOT NULL AND at<=NOW() AND NOT conflict AND NOT reversed),0)::numeric(20,3)::text producer_paid_known,
 COUNT(*) FILTER(WHERE amount>0 AND at IS NOT NULL AND at<=NOW() AND NOT conflict AND NOT reversed)::text producer_paid_count,
 COUNT(*) FILTER(WHERE amount>0 AND ledger_id IS NULL AND NOT reversed)::text payment_unlinked,
 COUNT(*) FILTER(WHERE amount>0 AND (at IS NULL OR at>NOW() OR conflict))::text payment_issues FROM valid`);
 return {...adjustments,...paid,payment_sources_complete:!!weekly&&!!withdrawals};
}
