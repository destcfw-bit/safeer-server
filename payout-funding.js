export const PAYOUT_FUNDING_VERSION=2;
// Follow reversal chains to the original funding source. Reversed recharge is
// removed from protected capital; reversing that refund restores its protection.
export async function payoutFundingRows(db,captainIds,cutoffAt){
 if(!captainIds.length)return new Map();
 const {rows}=await db.query(`WITH RECURSIVE roots AS (
  SELECT l.id,l.captain_id,CASE WHEN l.entry_type='REVERSAL' THEN COALESCE(l.metadata->>'originalEntryType',l.entry_type) ELSE l.entry_type END root_type,
   l.reference_type root_reference,l.created_at root_created_at,l.amount root_amount,l.metadata root_meta,ARRAY[l.id]::bigint[] path
  FROM ledger_entries l WHERE l.captain_id=ANY($1::bigint[]) AND l.reversed_entry_id IS NULL
  UNION ALL
  SELECT l.id,l.captain_id,r.root_type,r.root_reference,r.root_created_at,r.root_amount,r.root_meta,r.path||l.id
  FROM ledger_entries l JOIN roots r ON l.reversed_entry_id=r.id AND l.captain_id=r.captain_id
  WHERE l.captain_id=ANY($1::bigint[]) AND NOT(l.id=ANY(r.path))
 ), facts AS (
  SELECT l.*,r.id root_found,r.root_created_at,r.root_type,r.root_amount,r.root_meta,r.root_reference,
   (r.root_type='RECHARGE' OR COALESCE(r.root_reference,'')='recharge_code') is_recharge,
   (l.created_at<$2::timestamptz OR (l.created_at=$2::timestamptz AND l.metadata->>'type'='WEEKLY_FLOOR') OR
    (l.entry_type='REVERSAL' AND r.root_created_at<$2::timestamptz)) at_cutoff
  FROM ledger_entries l LEFT JOIN roots r ON r.id=l.id WHERE l.captain_id=ANY($1::bigint[])
 ) SELECT captain_id,COALESCE(SUM(amount),0)::text current_balance,
  COALESCE(SUM(amount) FILTER(WHERE at_cutoff),0)::text cutoff_balance,
  GREATEST(0,COALESCE(SUM(amount) FILTER(WHERE is_recharge),0))::text recharge_balance,
  GREATEST(0,COALESCE(SUM(amount) FILTER(WHERE is_recharge AND at_cutoff),0))::text cutoff_recharge_balance,
  COALESCE(SUM(amount) FILTER(WHERE NOT COALESCE(is_recharge,FALSE)
   AND root_type NOT IN ('WITHDRAWAL','FRIDAY_SETTLEMENT') AND COALESCE(root_reference,'') NOT IN ('automatic_payout','friday_payment')
   AND root_created_at >= $2::timestamptz-INTERVAL '7 days' AND root_created_at<$2::timestamptz
   AND ((root_type IN ('PRODUCTION','CONSUMPTION') AND root_meta->>'type' IN ('PASSENGER','ORDER'))
    OR root_type='WEEKLY_DEDUCTION' OR root_amount<0)),0)::text weekly_work_balance,
  COUNT(*) FILTER(WHERE root_found IS NULL)::int funding_unresolved_count
 FROM facts GROUP BY captain_id`,[captainIds,cutoffAt]);
 return new Map(rows.map(r=>[String(r.captain_id),r]));
}
export async function payoutFundingBlock(db){
 const {rows}=await db.query("SELECT key,value FROM system_settings WHERE key IN ('whatsapp_parallel_comparison_v1','clean_start_v1')");
 if(rows.find(r=>r.key==='whatsapp_parallel_comparison_v1')?.value?.enabled===true)return 'comparison_mode';
 if(['RUNNING','RESETTING','COMMITTING'].includes(rows.find(r=>r.key==='clean_start_v1')?.value?.status))return 'reset_in_progress';
 if((await db.query("SELECT id FROM whatsapp_repair_runs WHERE status IN ('QUEUING','RUNNING') LIMIT 1")).rowCount)return 'repair_running';
 return null;
}
