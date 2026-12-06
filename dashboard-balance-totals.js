// Separate read-only stocks from earned floor deductions. Never add the two totals.
export const DASHBOARD_BALANCE_TOTALS_SQL=`
SELECT COALESCE(SUM(le.amount),0)::numeric(20,3)::text captain_balances,
 COALESCE(SUM(CASE
 WHEN COALESCE(orig.entry_type,le.entry_type)='WEEKLY_DEDUCTION'
  AND COALESCE(orig.metadata,le.metadata)->>'type' IN ('WEEKLY_FLOOR','WEEKLY_THURSDAY_DEDUCTION') THEN -le.amount
 WHEN COALESCE(orig.reference_type,le.reference_type)='safeer_half_floor_refund' OR COALESCE(orig.metadata,le.metadata)->>'type'='WEEKLY_FLOOR_PARTIAL_REFUND' THEN -le.amount
 ELSE 0 END),0)::numeric(20,3)::text floor_total
FROM ledger_entries le LEFT JOIN ledger_entries orig ON orig.id=le.reversed_entry_id`;
export function registerDashboardBalanceTotals(app,{db,requireRoles}){
 app.get('/api/dashboard/balance-floor-totals',{preHandler:[requireRoles('admin','accountant')]},async(request,reply)=>{
 const {rows:[r]}=await db.query(DASHBOARD_BALANCE_TOTALS_SQL);reply.header('Cache-Control','no-store');
 return {ok:true,captainBalances:r.captain_balances,floorTotal:r.floor_total,currency:'JOD',basis:'retained_ledger_all_time_net_of_recorded_reversals',updatedAt:new Date().toISOString()};
 });
}
