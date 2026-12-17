import {payoutWindow} from './automatic-payouts.js';

// Both payment paths classify the same completed Thursday-to-Thursday week.
export async function closedWeekClassifications(db, now=new Date(), captainId=null) {
 const window=payoutWindow(now);
 const {rows}=await db.query(`SELECT captain_id,
  BOOL_OR(entry_type='PRODUCTION') produced,BOOL_OR(entry_type='CONSUMPTION') consumed
  FROM ledger_entries WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
  AND ($3::bigint IS NULL OR captain_id=$3) AND reversed_at IS NULL AND entry_type IN ('PRODUCTION','CONSUMPTION')
  AND COALESCE(reference_type,'')<>'green_partial' AND metadata->>'type' IN ('PASSENGER','ORDER')
  GROUP BY captain_id`,[window.startAt,window.cutoffAt,captainId]);
 return new Map(rows.map(r=>[String(r.captain_id),r.produced?(r.consumed?'both':'producer'):'consumer']));
}

// Release old unpaid mixed holds once, retaining their records and all ledger entries.
export async function releaseMixedReservations(db) {
 if(!(await db.query("SELECT 1 FROM automatic_payout_items WHERE classification='MIXED' AND status='reserved' LIMIT 1")).rowCount)return {released:0};
 const c=await db.connect();
 try {
  await c.query('BEGIN');
  await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  await c.query("SELECT id FROM captains WHERE id IN (SELECT captain_id FROM automatic_payout_items WHERE classification='MIXED' AND status='reserved') ORDER BY id FOR UPDATE");
  const {rows}=await c.query("SELECT id,captain_id,amount FROM automatic_payout_items WHERE classification='MIXED' AND status='reserved' ORDER BY id FOR UPDATE");
  const note='المستحقات التلقائية للمنتج فقط. أُبقي حجز المختلط في رصيده دون خصم؛ يمكنه طلب سحب 70% مع إبقاء 30%.';
  for(const item of rows){
   await c.query("UPDATE automatic_payout_items SET status='kept',note=concat_ws(E'\n',NULLIF(note,''),$2::text) WHERE id=$1",[item.id,note]);
   await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.mixed_manual','automatic_payout',$1,$2::jsonb)",[String(item.id),JSON.stringify({captainId:String(item.captain_id),amount:item.amount,previousStatus:'reserved',status:'kept',ledgerChanged:false})]);
   await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'mixed_manual_v1',$3) ON CONFLICT DO NOTHING",[item.captain_id,item.id,note]);
  }
  await c.query('COMMIT');return {released:rows.length};
 }catch(error){await c.query('ROLLBACK');throw error}finally{c.release()}
}

// Manual withdrawals can use carried work funds even when the newest closed
// week has no activity. Never infer a category from recharge or mutable counters.
export async function withdrawalClassification(db, now=new Date(), captainId) {
 const current=(await closedWeekClassifications(db,now,captainId)).get(String(captainId));
 if(current)return current;
 const {rows}=await db.query(`SELECT
  BOOL_OR(entry_type='PRODUCTION') produced,BOOL_OR(entry_type='CONSUMPTION') consumed
  FROM ledger_entries
  WHERE captain_id=$1 AND created_at<$2::timestamptz AND reversed_at IS NULL
  AND entry_type IN ('PRODUCTION','CONSUMPTION')
  AND COALESCE(reference_type,'')<>'green_partial' AND metadata->>'type' IN ('PASSENGER','ORDER')
  GROUP BY date_trunc('week',(created_at AT TIME ZONE 'Asia/Amman')-INTERVAL '3 days 20 hours')
  ORDER BY date_trunc('week',(created_at AT TIME ZONE 'Asia/Amman')-INTERVAL '3 days 20 hours') DESC
  LIMIT 1`,[captainId,payoutWindow(now).cutoffAt]);
 const latest=rows[0];
 return latest?.produced?(latest.consumed?'both':'producer'):latest?'consumer':'unclassified';
}

