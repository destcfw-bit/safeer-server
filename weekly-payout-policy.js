import {releaseMixedReservations} from './payout-classification.js';
import {payoutWindow,calculatePayout} from './automatic-payouts.js';
import {payoutFundingRows,payoutFundingBlock} from './payout-funding.js';
const mills=n=>Math.round(Number(n)*1000),money=n=>(n/1000).toFixed(3);
export async function reconcileWeeklyPayouts(db,now=new Date(),policy={}){
 await releaseMixedReservations(db);
 const window=payoutWindow(now),c=await db.connect();
 try{
  await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  const blocked=await payoutFundingBlock(c);
  if(blocked){await c.query('COMMIT');return {status:'blocked',reason:blocked}}
  await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE');
  const items=(await c.query(`SELECT i.*,i.period_key::text key,p.cutoff_at FROM automatic_payout_items i JOIN automatic_payout_periods p USING(period_key)
   WHERE i.status='reserved' AND p.cutoff_at<=$1 ORDER BY p.cutoff_at,i.id FOR UPDATE OF i`,[now])).rows;
  let changed=0;
  for(const item of items){
   const expired=item.key!==window.periodKey;
   if(!expired&&item.weekly_policy_version>=1)continue;
   let amount=0,reserve=item.reserve_amount;
   if(!expired){
    const funds=(await payoutFundingRows(c,[item.captain_id],item.cutoff_at)).get(String(item.captain_id));
    if(!funds||funds.funding_unresolved_count)continue;
    const other=mills((await c.query("SELECT COALESCE(SUM(amount),0)::text held FROM automatic_payout_items WHERE captain_id=$1 AND status='reserved' AND id<>$2",[item.captain_id,item.id])).rows[0].held);
    const result=calculatePayout({...funds,id:item.captain_id,status:'active',production_count:1,consumption_count:item.classification==='MIXED'?1:0,current_balance:money(mills(funds.current_balance)-other),cutoff_balance:money(mills(funds.cutoff_balance)-other)},policy);
    amount=Math.min(mills(item.amount),mills(result.proposedAmount));reserve=result.policyReserve;
   }
   const status=expired?'kept':amount>0?'reserved':'cancelled';
   const note=expired?'انتهى أسبوع هذا الحجز؛ أُبقي المبلغ في الرصيد والأرشيف.':'تصحيح المستحق إلى صافي شغل الأسبوع المنتهي فقط؛ الشحن والأرصدة السابقة خارج التحويل.';
   await c.query(`UPDATE automatic_payout_items SET status=$2,amount=CASE WHEN $2='reserved' THEN $3::numeric ELSE amount END,reserve_amount=$4,
    weekly_policy_version=1,note=concat_ws(E'\n',NULLIF(note,''),$5::text) WHERE id=$1`,[item.id,status,money(amount),reserve,note]);
   if(expired||amount!==mills(item.amount)){
    await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.weekly_only','automatic_payout',$1,$2::jsonb)",[String(item.id),JSON.stringify({oldAmount:item.amount,newAmount:money(amount),status,periodKey:item.key,version:1})]);
    await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'weekly_only_v1',$3) ON CONFLICT DO NOTHING",[item.captain_id,item.id,note+(expired?'':` الحجز المصحح ${money(amount)} د.أ.`)]);changed++;
   }
  }
  const unresolved=(await c.query("SELECT 1 FROM automatic_payout_items WHERE status='reserved' AND weekly_policy_version<1 LIMIT 1")).rowCount;
  const result={status:unresolved?'partial':'completed',periodKey:window.periodKey,checkedAt:new Date(now).toISOString()};
  await c.query("INSERT INTO system_settings(key,value) VALUES('payout_weekly_only_v1',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify(result)]);
  await c.query('COMMIT');return {...result,changed};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export async function weeklyPayoutHealth(db){
 try{const result=(await db.query("SELECT value FROM system_settings WHERE key='payout_weekly_only_v1'")).rows[0]?.value;return {version:1,basis:'closed_week_work_only',rechargeWithdrawable:false,priorBalancesWithdrawable:false,status:result?.status||'pending'}}catch{return {version:1,status:'initializing'}}
}

