import {producerPolicyAt} from './producer-balance-policy.js';
import {releaseMixedReservations} from './payout-classification.js';
import {reconcileWeeklyPayouts,reconcileProducerPayouts} from './weekly-payout-policy.js';
import {restoreDecember10Payouts} from './restore-december-10-payouts.js';
import {payoutFundingRows,payoutFundingBlock,PAYOUT_FUNDING_VERSION} from './payout-funding.js';
import {applyWeeklyFloorPeriod,weeklyFloorWindowForPeriod} from './weekly-floors.js';
import fs from 'node:fs/promises';
import {PAYOUT_LIST_DELAY_MINUTES,PAYOUT_LIST_SCHEDULE,calculatePayout,payoutWindow} from './automatic-payouts.js';

const fail=(message,statusCode=409)=>Object.assign(Error(message),{statusCode});
const money=n=>(n/1000).toFixed(3);
const mills=n=>Math.round(Number(n)*1000);
let december10Recovery = 'pending';
export async function initAutomaticPayouts(db){
 const c=await db.connect();
 try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-payout-migration-v1'))");
 await c.query(await fs.readFile(new URL('./payout-schema.sql',import.meta.url),'utf8'));
 await c.query(await fs.readFile(new URL('./weekly-floors.sql',import.meta.url),'utf8'));
 // Advance current/future lists without modifying reservations or ledger rows.
 await c.query("UPDATE automatic_payout_periods SET visible_at=cutoff_at+$1::int*INTERVAL '1 minute' WHERE period_key>='2026-12-10'::date AND visible_at>cutoff_at+$1::int*INTERVAL '1 minute'",[PAYOUT_LIST_DELAY_MINUTES]);
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
 await releaseMixedReservations(db);
 await reconcileRechargeReservations(db);
 await reconcileWeeklyPayouts(db);
 await backfillSmallProducerPayouts(db);
 await reconcileProducerPayouts(db);
 try {
  const restored = await restoreDecember10Payouts(db);
  december10Recovery = restored ? 'applied' : 'already_checked';
  if (restored) console.info('December 10 payout correction:', restored);
 } catch (error) {
  december10Recovery = error.message.includes('صافي الأسبوع') ? 'weekly_limit'
    : error.message.includes('الدفعة المعتمدة') ? 'batch_changed'
    : error.message.includes('القيد الأصلي') ? 'ledger_mismatch'
    : error.code || 'unavailable';
  console.error('December 10 payout correction rolled back:', error.message);
 }
}

export async function payoutListHealth(db,now=new Date()){
 const window=payoutWindow(now),schedule=PAYOUT_LIST_SCHEDULE;
 try{
  const row=(await db.query('SELECT visible_at FROM automatic_payout_periods WHERE period_key=$1',[window.periodKey])).rows[0];
  const visibleAt=row?new Date(row.visible_at).toISOString():window.listVisibleAt;
  return {schedule,december10Recovery,periodKey:window.periodKey,reservationStatus:row?'reserved':'pending',visibleAt,listOpen:!!row&&new Date(now)>=new Date(visibleAt)};
 }catch{return {schedule,periodKey:window.periodKey,reservationStatus:'initializing',visibleAt:window.listVisibleAt,listOpen:false}}
}

export async function reconcileRechargeReservations(db,policy={}){
 await releaseMixedReservations(db);
 const c=await db.connect();
 try{
  await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE');
  const items=(await c.query(`SELECT i.*,p.cutoff_at FROM automatic_payout_items i JOIN automatic_payout_periods p USING(period_key)
   WHERE i.status='reserved' ORDER BY i.captain_id,p.cutoff_at,i.id FOR UPDATE OF i`)).rows;
  const pending=items.filter(i=>i.funding_version<PAYOUT_FUNDING_VERSION);
  const previous=(await c.query("SELECT value FROM system_settings WHERE key='payout_recharge_exclusion_v2'")).rows[0]?.value;
  if(!pending.length&&previous?.status==='completed'){await c.query('COMMIT');return previous}
  const reason=pending.length?await payoutFundingBlock(c):null;
  if(reason){const blocked={...previous,version:2,status:'blocked',reason};await c.query("INSERT INTO system_settings(key,value) VALUES('payout_recharge_exclusion_v2',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify(blocked)]);await c.query('COMMIT');return blocked}
  let changed=0,cancelled=0,unresolved=0;const allocated=new Map();
  for(const item of items){
   const cap=String(item.captain_id),held=allocated.get(cap)||0;
   if(item.funding_version>=PAYOUT_FUNDING_VERSION){allocated.set(cap,held+mills(item.amount));continue}
   const funds=(await payoutFundingRows(c,[item.captain_id],item.cutoff_at)).get(cap);
   if(!funds||funds.funding_unresolved_count){unresolved++;allocated.set(cap,held+mills(item.amount));continue}
   const r=calculatePayout({...funds,id:cap,status:'active',production_count:1,consumption_count:item.classification==='MIXED'?1:0,
    current_balance:money(mills(funds.current_balance)-held),cutoff_balance:money(mills(funds.cutoff_balance)-held)},payoutWindow(item.cutoff_at).periodKey===payoutWindow().periodKey?producerPolicyAt(new Date(),policy):policy);
   const corrected=Math.min(mills(item.amount),mills(r.proposedAmount)),status=corrected<=0?'cancelled':'reserved';
   if(corrected<mills(item.amount)){
    const note=`تصحيح استبعاد رصيد الشحن: الحجز السابق ${item.amount} د.أ، المستحق المصحح ${money(corrected)} د.أ.`;
    await c.query(`UPDATE automatic_payout_items SET funding_version=2,status=$2,amount=CASE WHEN $2='reserved' THEN $3::numeric ELSE amount END,
     reserve_amount=$4,note=concat_ws(E'\n',NULLIF(note,''),$5::text) WHERE id=$1`,[item.id,status,money(corrected),r.policyReserve,note]);
    await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.recharge_excluded','automatic_payout',$1,$2::jsonb)",[String(item.id),JSON.stringify({captainId:cap,oldAmount:item.amount,newAmount:money(corrected),status,rechargeBalance:funds.recharge_balance,cutoffRechargeBalance:funds.cutoff_recharge_balance,version:2})]);
    await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'recharge_excluded_v2',$3) ON CONFLICT DO NOTHING",[item.captain_id,item.id,note+' رصيد الشحن غير قابل للسحب، ولم يُخصم أي مبلغ من رصيدك.']);
    changed++;if(status==='cancelled')cancelled++;
   }else await c.query('UPDATE automatic_payout_items SET funding_version=2 WHERE id=$1',[item.id]);
   if(status==='reserved')allocated.set(cap,held+corrected);
  }
  const result={version:2,status:unresolved?'partial':'completed',reason:unresolved?'funding_needs_review':null,
   changedCount:Number(previous?.changedCount||0)+changed,cancelledCount:Number(previous?.cancelledCount||0)+cancelled,checkedAt:new Date().toISOString()};
  await c.query("INSERT INTO system_settings(key,value) VALUES('payout_recharge_exclusion_v2',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify(result)]);
  await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export async function payoutFundingHealth(db){
 try{const r=(await db.query("SELECT value FROM system_settings WHERE key='payout_recharge_exclusion_v2'")).rows[0]?.value;
  return {version:2,rechargeWithdrawable:false,status:r?.status||'pending',...(r?.reason?{reason:r.reason}:{})};
 }catch{return {version:2,rechargeWithdrawable:false,status:'initializing'}}
}

// Recover current frozen entitlements omitted by the old producer minimum or
// zero-valued legacy claims; positive legacy claims still block duplicates. Existing transfers and explicit cancel/keep decisions remain final.
export async function backfillSmallProducerPayouts(db,now=new Date(),policy={}){
 policy=producerPolicyAt(now,policy);
 const window=payoutWindow(now),key='producer_small_payouts_v4_'+window.periodKey,c=await db.connect();
 try{
  await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  const previous=(await c.query('SELECT value FROM system_settings WHERE key=$1',[key])).rows[0]?.value;
  if(previous?.status==='completed'){await c.query('COMMIT');return previous}
  const period=(await c.query('SELECT snapshots FROM automatic_payout_periods WHERE period_key=$1',[window.periodKey])).rows[0];
  const blocked=period?await payoutFundingBlock(c):'waiting_period';
  if(blocked){const result={status:blocked==='waiting_period'?'waiting_period':'blocked',reason:blocked,periodKey:window.periodKey};await c.query('INSERT INTO system_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[key,JSON.stringify(result)]);await c.query('COMMIT');return result}
  await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE');
  const items=(await c.query(`SELECT i.*,EXISTS(SELECT 1 FROM audit_logs a WHERE a.action='payout.recharge_excluded'
   AND a.entity_type='automatic_payout' AND a.entity_id=i.id::text AND a.details->>'status'='cancelled') auto_cancelled
   FROM automatic_payout_items i WHERE period_key=$1 FOR UPDATE OF i`,[window.periodKey])).rows;
  const byCaptain=new Map(items.map(i=>[String(i.captain_id),i]));
  const candidates=new Set((Array.isArray(period.snapshots)?period.snapshots:[])
   .filter(s=>(s.classification==='PRODUCER'&&s.blocked==='below_minimum')||(['PRODUCER','MIXED'].includes(s.classification)&&s.blocked==='legacy_pending')).map(s=>String(s.captainId)));
  const frozen=new Map((Array.isArray(period.snapshots)?period.snapshots:[]).map(s=>[String(s.captainId),s.classification]));
  for(const i of items)if(i.classification==='PRODUCER'&&i.status==='cancelled'&&i.reviewed_at===null&&i.auto_cancelled)candidates.add(String(i.captain_id));
  const ids=[...candidates].filter(id=>/^\d+$/.test(id));
  const rows=await activity(c,window,ids);let added=0,restored=0,unresolved=0;
  for(const row of rows){
   const old=byCaptain.get(String(row.id));
   if(old&&!(old.classification==='PRODUCER'&&old.status==='cancelled'&&old.reviewed_at===null&&old.auto_cancelled))continue;
   if(row.funding_unresolved_count){unresolved++;continue}
   const classification=frozen.get(String(row.id))||old?.classification;
   const r=calculatePayout({...row,production_count:1,consumption_count:classification==='MIXED'?1:0,
    current_balance:money(mills(row.current_balance)-mills(row.reserved)),cutoff_balance:money(mills(row.cutoff_balance)-mills(row.reserved))},policy);
   if(mills(r.proposedAmount)<=0)continue;
   let itemId;
   if(old){
    await c.query("UPDATE automatic_payout_items SET status='reserved',amount=$2,reserve_amount=$3,funding_version=2,weekly_policy_version=1,producer_policy_version=$4,note=concat_ws(E'\n',NULLIF(note,''),'منتج: إتاحة صافي رصيد العمل حسب سياسة الحجز بعد استبعاد الشحن') WHERE id=$1",[old.id,r.proposedAmount,r.policyReserve,policy.producerCarryForward?1:0]);itemId=old.id;restored++;
   }else{
    const inserted=await c.query(`INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,payout_identifier,funding_version,weekly_policy_version,producer_policy_version,note)
     VALUES($1,$2,$6,$3,$4,$5,2,1,${policy.producerCarryForward?1:0},'استكمال الحجز: تجاوز سجل قديم بقيمة صفر مع استبعاد الشحن') ON CONFLICT(period_key,captain_id) DO NOTHING RETURNING id`,[window.periodKey,row.id,r.proposedAmount,r.policyReserve,r.payoutIdentifier,r.classification]);
    if(!inserted.rowCount)continue;itemId=inserted.rows[0].id;added++;
   }
   await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('payout.producer_minimum','automatic_payout',$1,$2::jsonb)",[String(itemId),JSON.stringify({periodKey:window.periodKey,captainId:String(row.id),amount:r.proposedAmount,restored:!!old,retained:r.policyReserve,rechargeExcluded:true})]);
   await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'producer_minimum_v3',$3) ON CONFLICT DO NOTHING",[row.id,itemId,`تم حجز ${r.proposedAmount} د.أ من صافي رصيد العمل للتحويل؛ الرصيد المحتفظ به ${r.policyReserve} د.أ، ورصيد الشحن خارج السحب.`]);
  }
  const result={periodKey:window.periodKey,status:unresolved?'partial':'completed',addedCount:Number(previous?.addedCount||0)+added,restoredCount:Number(previous?.restoredCount||0)+restored,checkedAt:new Date(now).toISOString()};
  await c.query('INSERT INTO system_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[key,JSON.stringify(result)]);
  await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export async function producerMinimumHealth(db,now=new Date()){
 const periodKey=payoutWindow(now).periodKey;
 try{const result=(await db.query('SELECT value FROM system_settings WHERE key=$1',['producer_small_payouts_v4_'+periodKey])).rows[0]?.value;
  return {periodKey,status:result?.status||'pending',producerPolicyVersion:new Date(now)>=new Date('2026-12-18T00:00:00+03:00')?1:0,producerReserve:producerPolicyAt(now).producerReserve??1,producerMinimum:0.001,mixedMinimum:5,...(result?.reason?{reason:result.reason}:{})};
 }catch{return {periodKey,status:'initializing',producerPolicyVersion:new Date(now)>=new Date('2026-12-18T00:00:00+03:00')?1:0,producerReserve:producerPolicyAt(now).producerReserve??1,producerMinimum:0.001,mixedMinimum:5}}
}

export async function payoutBalances(db,id){
 const {rows:[r]}=await db.query(`SELECT
  (SELECT COALESCE(SUM(amount),0) FROM ledger_entries WHERE captain_id=$1)::text total,
  (SELECT COALESCE(SUM(amount),0) FROM automatic_payout_items WHERE captain_id=$1 AND status='reserved')::text reserved`,[id]);
 return {...r,available:money(mills(r.total)-mills(r.reserved))};
}

async function activity(c,window,captainIds){
 const rows=(await c.query(`SELECT c.id,c.name,c.phone,c.status,
 COALESCE(NULLIF(c.payout_identifier,''),NULLIF(w.cliq_alias,''),'') payout_identifier,
 COALESCE(p.mode='accumulate',FALSE) accumulate,
 COALESCE(SUM(le.amount),0)::text current_balance,
 COALESCE(SUM(le.amount) FILTER(WHERE le.created_at<$2::timestamptz OR (le.created_at=$2::timestamptz AND le.metadata->>'type'='WEEKLY_FLOOR') OR
  (le.entry_type='REVERSAL' AND EXISTS(SELECT 1 FROM ledger_entries orig WHERE orig.id=le.reversed_entry_id AND orig.created_at<$2::timestamptz))),0)::text cutoff_balance,
 COUNT(*) FILTER(WHERE le.entry_type='PRODUCTION' AND le.reversed_at IS NULL AND le.created_at>=$1::timestamptz AND le.created_at<$2::timestamptz AND COALESCE(le.reference_type,'')<>'green_partial' AND le.metadata->>'type' IN ('PASSENGER','ORDER'))::int production_count,
 COUNT(*) FILTER(WHERE le.entry_type='CONSUMPTION' AND le.reversed_at IS NULL AND le.created_at>=$1::timestamptz AND le.created_at<$2::timestamptz AND COALESCE(le.reference_type,'')<>'green_partial' AND le.metadata->>'type' IN ('PASSENGER','ORDER'))::int consumption_count,
 EXISTS(SELECT 1 FROM weekly_settlement_items s WHERE s.captain_id=c.id AND s.status='due' AND s.amount_due>0) OR
 EXISTS(SELECT 1 FROM captain_withdrawal_requests r WHERE r.captain_id=c.id AND r.status IN ('pending','approved') AND r.amount>0) legacy_pending,
 (SELECT COALESCE(SUM(amount),0) FROM automatic_payout_items i WHERE i.captain_id=c.id AND i.status='reserved')::text reserved
 FROM captains c LEFT JOIN ledger_entries le ON le.captain_id=c.id
 LEFT JOIN captain_withdrawal_settings w ON w.captain_id=c.id
 LEFT JOIN automatic_payout_preferences p ON p.captain_id=c.id
 WHERE c.id=ANY($3::bigint[]) GROUP BY c.id,w.cliq_alias,p.mode ORDER BY c.id`,[window.startAt,window.cutoffAt,captainIds])).rows;
 const funding=await payoutFundingRows(c,captainIds,window.cutoffAt);
 return rows.map(r=>({...r,...funding.get(String(r.id))}));
}

// Wednesday floors commit independently before Thursday classification/reservation.
// Pending/conflicting floors block new reservations, never consume a prior hold.
export async function reserveAutomaticPayouts(db,now=new Date(),policy={}){
 policy=producerPolicyAt(now,policy);
 const window=payoutWindow(now);
 const floorResult=await applyWeeklyFloorPeriod(db,weeklyFloorWindowForPeriod(window.periodKey),policy,now);
 if(floorResult.status==='partial'||(floorResult.skipped&&floorResult.reason!=='before_activation'))throw fail('weekly_floor_incomplete');
 const c=await db.connect();
 try{
  await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  const control=(await c.query('SELECT enabled_at FROM automatic_payout_control WHERE id=1')).rows[0];
  if(!control||new Date(window.cutoffAt)<new Date(control.enabled_at)){await c.query('COMMIT');return {ok:true,skipped:true,reason:'before_activation',window}}
  if((await c.query('SELECT 1 FROM automatic_payout_periods WHERE period_key=$1',[window.periodKey])).rowCount){await c.query('COMMIT');return {ok:true,already:true,window}}
  const locked=await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE');
  const rows=await activity(c,window,locked.rows.map(r=>r.id)),snapshots=[];
  await c.query('INSERT INTO automatic_payout_periods(period_key,start_at,cutoff_at,visible_at) VALUES($1,$2,$3,$4)',[window.periodKey,window.startAt,window.cutoffAt,window.listVisibleAt]);
  for(const row of rows){
   const floor=0; // Already posted by the Wednesday scheduler; never deduct again here.
   const r=calculatePayout({...row,current_balance:money(mills(row.current_balance)-floor-mills(row.reserved)),cutoff_balance:money(mills(row.cutoff_balance)-floor-mills(row.reserved))},policy);
   snapshots.push({...r,floorCharged:money(floor),previousReserved:row.reserved});
   if(mills(r.proposedAmount)>0){
    const item=(await c.query(`INSERT INTO automatic_payout_items(period_key,captain_id,classification,amount,reserve_amount,payout_identifier,funding_version,weekly_policy_version,producer_policy_version)
     VALUES($1,$2,$3,$4,$5,$6,2,1,${policy.producerCarryForward?1:0}) RETURNING id`,[window.periodKey,row.id,r.classification,r.proposedAmount,r.policyReserve,r.payoutIdentifier])).rows[0];
    await c.query("INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,'reserved',$3)",
     [row.id,item.id,`تم حجز ${r.proposedAmount} د.أ للتحويل الخميس الساعة 9:00 مساءً بتوقيت الأردن. المتاح للاستهلاك ${money(mills(row.current_balance)-floor-mills(row.reserved)-mills(r.proposedAmount))} د.أ.`]);
   }
  }
  await c.query('UPDATE automatic_payout_periods SET snapshots=$2::jsonb WHERE period_key=$1',[window.periodKey,JSON.stringify(snapshots)]);
  await c.query('COMMIT');return {ok:true,window,snapshots};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

export function validateReceipt(value){
 if(value==null||value==='')return null;
 if(typeof value!=='string'||value.length>7*1024*1024)throw fail('receipt_too_large',400);
 const m=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
 if(!m||m[2].length%4)throw fail('invalid_receipt',400);
 const data=Buffer.from(m[2],'base64');
 if(data.length>5*1024*1024)throw fail('receipt_too_large',400);
 const valid=m[1]==='image/png'?data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):
 m[1]==='image/jpeg'?data[0]===255&&data[1]===216&&data[2]===255:data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP';
 if(!valid)throw fail('invalid_receipt_signature',400);
 return {mime:m[1],data};
}

export async function reviewAutomaticPayout(db,id,{action,userId,receipt,note='',expectedAmount,transferAmount}={},now=new Date(),shareId=null){
 if(!['transferred','cancelled','kept'].includes(action))throw fail('invalid_action',400);
 if(action==='transferred'){await reconcileRechargeReservations(db);await reconcileWeeklyPayouts(db,now);await reconcileProducerPayouts(db,now);}
 if(transferAmount!==undefined&&(action!=='transferred'||expectedAmount===undefined||typeof transferAmount!=='string'||!/^\d{1,9}\.\d{3}$/.test(transferAmount)||mills(transferAmount)<=0))throw fail('أدخل مبلغًا صحيحًا أكبر من صفر',400);
 const image=validateReceipt(receipt),c=await db.connect();
 try{
  await c.query('BEGIN');
  const found=(await c.query('SELECT captain_id FROM automatic_payout_items WHERE id=$1',[id])).rows[0];
  if(!found)throw fail('payout_not_found',404);
  await c.query('SELECT id FROM captains WHERE id=$1 FOR UPDATE',[found.captain_id]);
  const item=(await c.query('SELECT i.*,p.visible_at,p.cutoff_at,r.policy_limit_at_reopen FROM automatic_payout_items i JOIN automatic_payout_periods p USING(period_key) LEFT JOIN payout_transfer_reopenings r ON r.item_id=i.id WHERE i.id=$1 FOR UPDATE OF i',[id])).rows[0];
  if(shareId!=null){
   const authorized=await c.query(`SELECT s.id FROM payout_share_links s JOIN automatic_payout_periods p USING(period_key)
    WHERE s.id=$1 AND s.period_key=$2 AND s.revoked_at IS NULL AND clock_timestamp()>=p.visible_at
    AND clock_timestamp()<p.cutoff_at+INTERVAL '7 days' FOR SHARE OF s`,[shareId,item.period_key]);
   if(!authorized.rowCount)throw fail('رابط التحويل غير صالح أو انتهت مدته',403);
  }
  if(item.status===action&&action==='transferred'&&expectedAmount!==undefined&&mills(transferAmount??expectedAmount)!==mills(item.amount))
   throw fail('سُجّل تحويل هذه الحوالة سابقًا بمبلغ '+item.amount+' د.أ؛ لم يُخصم أي مبلغ إضافي');
  if(item.status===action){await c.query('COMMIT');return {ok:true,already:true,status:item.status}}
  if(item.status!=='reserved')throw fail('payout_already_reviewed');
  if(action==='kept'&&expectedAmount!==undefined&&mills(expectedAmount)!==mills(item.amount))throw fail('تغيّر مبلغ الحوالة؛ حدّث القائمة قبل إبقاء الرصيد');
  if(action==='transferred'&&item.classification!=='PRODUCER')throw fail('سحب المختلط متاح من طلب سحب الرصيد فقط');
  if(action==='transferred'&&new Date(now)<new Date(item.visible_at))throw fail('payout_list_not_open');
  if(action==='transferred'){
   if (item.policy_limit_at_reopen != null && shareId!=null) {
    const current = await currentReopenedLimits(c,[item],item.cutoff_at);
    if (mills(current.get(String(item.id))) < mills(item.amount)) throw fail('المبلغ المسترد يتجاوز المتاح حسب قاعدة الأسبوع الحالية؛ راجع الحوالة قبل الدفع');
   }
   if(payoutWindow(item.cutoff_at).periodKey!==payoutWindow(now).periodKey)throw fail('هذا الحجز من أسبوع سابق؛ مستحقات الدفع للأسبوع المنتهي فقط');
   if(item.weekly_policy_version<1)throw fail('الحجز بانتظار تصحيح صافي الأسبوع؛ حدّث القائمة');
   if(item.funding_version<2)throw fail('الحجز بانتظار تصحيح مصدر الرصيد؛ حدّث القائمة');
   if(expectedAmount!==undefined&&mills(expectedAmount)!==mills(item.amount))throw fail('تغيّر مبلغ المستحق بعد استبعاد الشحن؛ حدّث القائمة قبل تأكيد التحويل');
   const f=(await payoutFundingRows(c,[item.captain_id],item.cutoff_at)).get(String(item.captain_id));
   const other=mills((await c.query("SELECT COALESCE(SUM(amount),0)::text held FROM automatic_payout_items WHERE captain_id=$1 AND status='reserved' AND id<>$2",[item.captain_id,item.id])).rows[0].held);
   if(!f||f.funding_unresolved_count)throw fail('مصدر الرصيد يحتاج مراجعة قبل التحويل');
   const weekly=calculatePayout({...f,id:item.captain_id,status:'active',production_count:1,consumption_count:item.classification==='MIXED'?1:0,...(item.producer_policy_version>=1?{current_balance:money(mills(f.current_balance)-other)}:{current_balance:f.weekly_work_balance,cutoff_balance:f.weekly_work_balance,recharge_balance:'0',cutoff_recharge_balance:'0'})},item.producer_policy_version>=1?producerPolicyAt(now):{});
   if(!f||f.funding_unresolved_count||(shareId!=null&&mills(weekly.proposedAmount)<mills(item.amount))||mills(f.current_balance)-mills(f.recharge_balance)-other<mills(item.amount))throw fail('رصيد الشحن محمي؛ صافي رصيد العمل الحالي لا يكفي لاعتماد هذا التحويل');
  }
  // Partial transfer: close the item at the amount really paid. The rest was never
  // debited, so ending the hold leaves it available in the captain's balance.
  const reservedAmount=item.amount;let partial=null;
  if(transferAmount!==undefined){
   if(mills(transferAmount)>mills(reservedAmount))throw fail('المبلغ أكبر من المستحق ('+reservedAmount+' د.أ)',400);
   if(mills(transferAmount)<mills(reservedAmount)){
    partial={reservedAmount,remainingAmount:money(mills(reservedAmount)-mills(transferAmount))};
    note=[note,`تحويل جزئي: ${transferAmount} من أصل ${reservedAmount} د.أ، وبقي ${partial.remainingAmount} د.أ في الرصيد`].filter(Boolean).join('\n');
   }
  }
  const balances=await payoutBalances(c,item.captain_id);
  if(action==='transferred'&&mills(balances.total)<mills(balances.reserved))throw fail('reserved_balance_mismatch');
  await c.query('UPDATE automatic_payout_items SET status=$2,reviewed_at=$3,reviewed_by=$4,note=$5,receipt_mime=$6,receipt_data=$7 WHERE id=$1',
   [id,action,new Date(now),userId||null,String(note).slice(0,500),image?.mime||null,image?.data||null]);
  if(partial){
   await c.query('UPDATE automatic_payout_items SET amount=$2::numeric WHERE id=$1',[id,transferAmount]);
   item.amount=transferAmount;
  }
  if(action==='transferred'){
   await c.query("UPDATE automatic_payout_items SET payout_identifier=COALESCE(NULLIF(payout_identifier,''),(SELECT COALESCE(NULLIF(c.payout_identifier,''),w.cliq_alias,'') FROM captains c LEFT JOIN captain_withdrawal_settings w ON w.captain_id=c.id WHERE c.id=$2)) WHERE id=$1",[id,item.captain_id]);
   const correction=(await c.query('SELECT repayment_reference FROM payout_transfer_reopenings WHERE item_id=$1 AND reversal_id IS NOT NULL',[id])).rows[0];
   const entry=(await c.query(`INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,description,metadata,created_by_user_id,created_at)
    VALUES($1,-$2::numeric,'WITHDRAWAL','debit','automatic_payout',$3,'تحويل المستحقات الأسبوعية',$4::jsonb,$5,$6) RETURNING id`,
    [item.captain_id,item.amount,correction?.repayment_reference||String(id),JSON.stringify({type:'AUTOMATIC_PAYOUT',periodKey:String(item.period_key).slice(0,10),classification:item.classification,...partial}),userId||null,new Date(now)])).rows[0];
   await c.query('UPDATE automatic_payout_items SET ledger_entry_id=$2 WHERE id=$1',[id,entry.id]);
  }
  await c.query('INSERT INTO audit_logs(user_id,action,entity_type,entity_id,details) VALUES($1,$2,\'automatic_payout\',$3,$4::jsonb)',[userId||null,'payout.'+action,String(id),JSON.stringify({amount:item.amount,captainId:item.captain_id,...partial,...(shareId!=null?{source:'payout_share',shareId}:{})})]);
  await c.query('INSERT INTO automatic_payout_notifications(captain_id,item_id,kind,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
   [item.captain_id,id,action,action==='transferred'?`تم تحويل ${item.amount} د.أ وأرشفة الحوالة.${partial?` بقي ${partial.remainingAmount} د.أ من المستحق متاحًا في رصيدك.`:''}`:`تم ${action==='kept'?'إبقاء':'إلغاء تحويل'} ${item.amount} د.أ وإتاحة المبلغ في رصيدك.`]);
  await c.query('COMMIT');return {ok:true,status:action,...(partial?{amount:item.amount,...partial}:{})};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

export async function setPayoutPreference(db,id,mode){
 if(!['automatic','accumulate'].includes(mode))throw fail('invalid_payout_mode',400);
 const c=await db.connect();try{await c.query('BEGIN');await c.query('SELECT id FROM captains WHERE id=$1 FOR UPDATE',[id]);
 await c.query('INSERT INTO automatic_payout_preferences(captain_id,mode) VALUES($1,$2) ON CONFLICT(captain_id) DO UPDATE SET mode=EXCLUDED.mode,updated_at=NOW()',[id,mode]);
 await c.query('COMMIT');return {ok:true,mode};}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}


export async function currentReopenedLimits(db, items, cutoffAt) {
  if (!items.length) return new Map();
  const ids = items.map(item => item.captain_id);
  const funds = await payoutFundingRows(db, ids, cutoffAt);
  const {rows} = await db.query(`SELECT captain_id, SUM(amount) AS amount FROM automatic_payout_items
    WHERE captain_id=ANY($1::bigint[]) AND status='reserved' GROUP BY captain_id`, [ids]);
  const held = new Map(rows.map(row => [String(row.captain_id), mills(row.amount)]));
  const limits = new Map();
  for (const item of items) {
    const key = String(item.captain_id);
    const row = funds.get(key);
    if (!row) { limits.set(String(item.id), '0.000'); continue }
    const other = (held.get(key) || 0) - mills(item.amount);
    const calculated = calculatePayout({...row, id:key, status:'active', production_count:1,
      consumption_count:item.classification==='MIXED'?1:0,
      current_balance:money(mills(row.current_balance)-other), cutoff_balance:money(mills(row.cutoff_balance)-other)});
    limits.set(String(item.id), calculated.proposedAmount);
  }
  return limits;
}

export async function listAutomaticPayouts(db,{captainId=null,now=new Date(),pendingOnly=false}={}){
 await reconcileProducerPayouts(db,now);
 const rows=(await db.query(`SELECT i.id,i.period_key::text,i.captain_id,c.name,c.phone,i.classification,i.amount,i.reserve_amount,COALESCE(NULLIF(i.payout_identifier,''),NULLIF(c.payout_identifier,''),(SELECT cliq_alias FROM captain_withdrawal_settings w WHERE w.captain_id=c.id),'') payout_identifier,i.status,i.created_at,i.reviewed_at,i.note,
 i.receipt_data IS NOT NULL has_receipt,p.visible_at,p.cutoff_at,r.policy_limit_at_reopen FROM automatic_payout_items i JOIN automatic_payout_periods p USING(period_key) JOIN captains c ON c.id=i.captain_id LEFT JOIN payout_transfer_reopenings r ON r.item_id=i.id
 WHERE (i.status<>'reserved' OR (i.classification='PRODUCER' AND i.funding_version>=2 AND i.weekly_policy_version>=1 AND i.period_key=$3::date)) AND (NOT $4::boolean OR i.status='reserved') AND ($1::bigint IS NULL OR i.captain_id=$1) AND ($1::bigint IS NOT NULL OR p.visible_at<=$2)
 ORDER BY CASE WHEN i.status='reserved' THEN 0 ELSE 1 END,CASE WHEN i.classification='PRODUCER' THEN 0 ELSE 1 END,i.amount DESC,i.id DESC`,[captainId,now,payoutWindow(now).periodKey,pendingOnly])).rows;
 const reopened=rows.filter(item=>item.status==='reserved' && item.policy_limit_at_reopen!=null);
 if(reopened.length){
  const limits=await currentReopenedLimits(db,reopened,reopened[0].cutoff_at);
  for(const item of reopened)item.current_review_limit=limits.get(String(item.id));
 }
 return {ok:true,window:payoutWindow(now),rows};
}

// Recovery walks forward from activation, never back-charging old weeks.
export async function runPayoutScheduler(db,now=new Date(),policy={}){
 await releaseMixedReservations(db);
 await reconcileWeeklyPayouts(db,now,policy);
 const activated=(await db.query('SELECT enabled_at FROM automatic_payout_control WHERE id=1')).rows[0]?.enabled_at;
 if(!activated)return;
 const latest=(await db.query('SELECT MAX(cutoff_at) at FROM automatic_payout_periods')).rows[0].at;
 let next=latest?new Date(new Date(latest).getTime()+7*86400000):new Date(new Date(payoutWindow(activated).cutoffAt).getTime()+7*86400000);
 let processed=0;
 while(next<=new Date(now)&&processed<52){await reserveAutomaticPayouts(db,next,policy);next=new Date(next.getTime()+7*86400000);processed++}
 return {processed};
}


