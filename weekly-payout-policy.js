import {producerPolicyAt} from './producer-balance-policy.js';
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
   if(!expired&&(item.weekly_policy_version>=1||producerPolicyAt(now).producerCarryForward))continue;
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
 try{const result=(await db.query("SELECT value FROM system_settings WHERE key='payout_weekly_only_v1'")).rows[0]?.value;return {version:2,basis:producerPolicyAt().producerCarryForward?'producer_accumulated_work':'closed_week_work_only',rechargeWithdrawable:false,priorBalancesWithdrawable:!!producerPolicyAt().producerCarryForward,status:result?.status||'pending'}}catch{return {version:1,status:'initializing'}}
}



/**
 * Reprice only current, unpaid producer entitlements. All ledger history and
 * transferred/cancelled/kept decisions stay untouched.
 */
export async function reconcileProducerPayouts(db,now=new Date()){
 const policy=producerPolicyAt(now);
 if(!policy.producerCarryForward)return {status:'not_active'};
 const window=payoutWindow(now),c=await db.connect();
 try{
  await c.query('BEGIN');
  await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  const blocked=await payoutFundingBlock(c);
  if(blocked){await c.query('COMMIT');return {status:'blocked',reason:blocked}}
  const period=(await c.query('SELECT snapshots FROM automatic_payout_periods WHERE period_key=$1',[window.periodKey])).rows[0];
  if(!period){await c.query('COMMIT');return {status:'waiting_period'}}
  await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE');
  const items=(await c.query('SELECT * FROM automatic_payout_items WHERE period_key=$1 FOR UPDATE',[window.periodKey])).rows;
  const byCaptain=new Map(items.map(i=>[String(i.captain_id),i]));
  const ids=new Set((Array.isArray(period.snapshots)?period.snapshots:[]).filter(s=>s.classification==='PRODUCER').map(s=>String(s.captainId)));
  for(const i of items)if(i.classification==='PRODUCER'&&i.status==='reserved')ids.add(String(i.captain_id));
  let changed=0,unresolved=0;
  for(const id of ids){
   if(!/^\d+$/.test(id))continue;
   const item=byCaptain.get(id);
   if(item&&(item.status!=='reserved'||item.classification!=='PRODUCER'))continue;
   const captain=(await c.query(`SELECT c.status,COALESCE(p.mode='accumulate',false) accumulate,
    EXISTS(SELECT 1 FROM weekly_settlement_items s WHERE s.captain_id=c.id AND s.status='due' AND s.amount_due>0) legacy_pending,
    COALESCE(NULLIF(c.payout_identifier,''),w.cliq_alias,'') payout_identifier
    FROM captains c LEFT JOIN automatic_payout_preferences p ON p.captain_id=c.id
    LEFT JOIN captain_withdrawal_settings w ON w.captain_id=c.id WHERE c.id=$1`,[id])).rows[0];
   if(!captain||(!item&&(captain.status!=='active'||captain.accumulate||captain.legacy_pending)))continue;
   const f=(await payoutFundingRows(c,[id],window.cutoffAt)).get(id);
   if(!f||f.funding_unresolved_count){unresolved++;continue}
   const other=Number((await c.query(`SELECT
    (SELECT COALESCE(SUM(amount),0) FROM automatic_payout_items WHERE captain_id=$1 AND status='reserved' AND ($2::bigint IS NULL OR id<>$2))+
    (SELECT COALESCE(SUM(amount),0) FROM captain_withdrawal_requests WHERE captain_id=$1 AND status IN ('pending','approved')) AS held`,[id,item?.id||null])).rows[0].held);
   const result=calculatePayout({...f,id,status:'active',production_count:1,consumption_count:0,current_balance:money(mills(f.current_balance)-mills(other))},policy);
   // Expand an old reservation once. Later balance changes may only reduce it.
   const available=mills(result.proposedAmount);
   const amount=item?.producer_policy_version>=1?Math.min(mills(item.amount),available):available;
   if(item&&item.producer_policy_version>=1&&amount===mills(item.amount))continue;
   if(!item&&amount<=0)continue;
   const status=amount>0?'reserved':'cancelled';
   const note='المنتج: تحويل رصيد العمل المتراكم بعد استبعاد الشحن والحجوزات الأخرى وإبقاء 1.500 دينار.';
   let itemId=item?.id;
   if(item){
    await c.query(`UPDATE automatic_payout_items SET amount=CASE WHEN $2='reserved' THEN $3::numeric ELSE amount END,
     status=$2,reserve_amount=$4,producer_policy_version=1,funding_version=2,weekly_policy_version=1,
     note=concat_ws(E'\n',NULLIF(note,''),$5::text) WHERE id=$1`,[item.id,status,money(amount),result.policyReserve,note]);
   }else{
    const r=await c.query(`INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,payout_identifier,funding_version,weekly_policy_version,producer_policy_version,note)
     VALUES($1,$2,'PRODUCER',$3,$4,$5,2,1,1,$6) ON CONFLICT(period_key,captain_id) DO NOTHING RETURNING id`,
     [window.periodKey,id,money(amount),result.policyReserve,captain.payout_identifier,note]);
    if(!r.rowCount)continue;itemId=r.rows[0].id;
   }
   await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.producer_balance_v1','automatic_payout',$1,$2::jsonb)",
    [String(itemId),JSON.stringify({oldAmount:item?.amount||null,newAmount:money(amount),status,reserve:1.5,rechargeProtected:true,ledgerChanged:false})]);
   await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'producer_balance_v1',$3) ON CONFLICT DO NOTHING",[id,itemId,note+' المستحق '+money(amount)+' د.أ.']);
   changed++;
  }
  await c.query('COMMIT');return {status:unresolved?'partial':'completed',changed,unresolved};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

