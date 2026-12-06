import {groupPaymentsAndAdjustments} from './group-adjustments.js';
import fs from 'node:fs/promises';
export const GROUP_LIFETIME_SQL=`WITH facts AS (
 SELECT to_jsonb(l) p FROM ledger_entries l
 UNION ALL SELECT a.payload FROM finance_source_archive a WHERE a.source_table='ledger_entries' AND a.deleted AND NOT EXISTS(SELECT 1 FROM ledger_entries l WHERE l.id::text=a.source_id)
), balances AS(SELECT c.id,COALESCE(SUM(l.amount),0) balance FROM captains c LEFT JOIN ledger_entries l ON l.captain_id=c.id GROUP BY c.id),
 floor_rows AS(SELECT p FROM facts WHERE p->>'entry_type'='WEEKLY_DEDUCTION' AND p->'metadata'->>'type' IN ('WEEKLY_FLOOR','WEEKLY_THURSDAY_DEDUCTION') AND (p->>'amount')::numeric<0),
 floor_totals AS(SELECT
 COALESCE(SUM(CASE WHEN COALESCE(o.p->>'entry_type',f.p->>'entry_type')='WEEKLY_DEDUCTION' AND COALESCE(o.p->'metadata',f.p->'metadata')->>'type' IN ('WEEKLY_FLOOR','WEEKLY_THURSDAY_DEDUCTION') THEN -(f.p->>'amount')::numeric
 WHEN COALESCE(o.p->>'reference_type',f.p->>'reference_type')='safeer_half_floor_refund' OR COALESCE(o.p->'metadata',f.p->'metadata')->>'type'='WEEKLY_FLOOR_PARTIAL_REFUND' THEN -(f.p->>'amount')::numeric ELSE 0 END),0)::numeric(20,3)::text floor_net
 FROM facts f LEFT JOIN facts o ON o.p->>'id'=f.p->>'reversed_entry_id')
 SELECT COUNT(*)::text captains,COUNT(*) FILTER(WHERE balance>0)::text positive_count,COUNT(*) FILTER(WHERE balance<0)::text negative_count,COUNT(*) FILTER(WHERE balance=0)::text zero_count,
 COALESCE(SUM(GREATEST(balance,0)),0)::numeric(20,3)::text positive,
 COALESCE(SUM(GREATEST(-balance,0)),0)::numeric(20,3)::text negative,COALESCE(SUM(balance),0)::numeric(20,3)::text net,
 (SELECT COUNT(*)::text FROM floor_rows) floor_charges,
 (SELECT COUNT(*)::text FROM floor_rows f WHERE f.p->>'reversed_at' IS NULL AND NOT EXISTS(SELECT 1 FROM facts r WHERE r.p->>'reversed_entry_id'=f.p->>'id')) active_floor_charges,
 (SELECT COUNT(DISTINCT (d-((EXTRACT(DOW FROM d)::int+2)%7)))::text FROM (SELECT CASE WHEN COALESCE(p->'metadata'->>'weekStart','') ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' THEN (p->'metadata'->>'weekStart')::date WHEN COALESCE(p->'metadata'->>'weekEnd','') ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' THEN (p->'metadata'->>'weekEnd')::date ELSE ((p->>'created_at')::timestamptz AT TIME ZONE 'Asia/Amman')::date END d FROM floor_rows) weeks) floor_weeks,
 (SELECT floor_net FROM floor_totals),
 (SELECT MIN((p->>'created_at')::timestamptz) FROM facts) history_from,
 (SELECT MIN((p->>'created_at')::timestamptz) FROM floor_rows) floors_from,
 (SELECT COUNT(*)::text FROM facts) available_movements,
 NOW() updated_at FROM balances`;
export function registerGroupLifetime(app,{db,guard}){
 app.get('/api/admin/finance/group-lifetime',guard,async()=>{
 const c=await db.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const {rows:[r]}=await c.query(GROUP_LIFETIME_SQL);const more=await groupPaymentsAndAdjustments(c);await c.query('COMMIT');return {ok:true,...r,...more,currency:'JOD',scope:'all_captains_in_system_including_removed',coverage:'retained_history_only'};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 });
 app.get('/admin/group-lifetime',guard,async(req,reply)=>reply.type('text/html; charset=utf-8').send(await fs.readFile(new URL('./GroupLifetime.html',import.meta.url),'utf8')));
}
