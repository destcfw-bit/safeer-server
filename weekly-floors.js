export const WEEKLY_FLOOR_SCHEDULE='Wednesday 12:00 Asia/Amman';
const fail=(message,statusCode=409)=>Object.assign(Error(message),{statusCode});
const money=n=>(n/1000).toFixed(3);
const dayMs=86400000;

// Keep the Thursday weekEnd used by existing ledger floors and payout archives.
export function weeklyFloorWindow(now=new Date()){
 const at=new Date(now);if(!Number.isFinite(at.getTime()))throw fail('invalid_date',400);
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Amman',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(at).map(x=>[x.type,x.value]));
 const local=new Date(`${p.year}-${p.month}-${p.day}T00:00:00Z`);
 local.setUTCDate(local.getUTCDate()-((local.getUTCDay()+4)%7));
 let scheduled=new Date(local.toISOString().slice(0,10)+'T12:00:00+03:00');
 if(scheduled>at){local.setUTCDate(local.getUTCDate()-7);scheduled=new Date(local.toISOString().slice(0,10)+'T12:00:00+03:00')}
 const thursday=new Date(local.getTime()+dayMs),friday=new Date(thursday.getTime()+dayMs);
 const calendarStart=new Date(thursday.getTime()-6*dayMs);
 return {periodKey:thursday.toISOString().slice(0,10),scheduledAt:scheduled.toISOString(),startAt:new Date(scheduled.getTime()-7*dayMs).toISOString(),
  calendarStartAt:calendarStart.toISOString().slice(0,10)+'T00:00:00+03:00',calendarEndAt:friday.toISOString().slice(0,10)+'T00:00:00+03:00'};
}
export function weeklyFloorWindowForPeriod(periodKey){
 if(!/^\d{4}-\d{2}-\d{2}$/u.test(String(periodKey)))throw fail('invalid_floor_period',400);
 const thursday=new Date(periodKey+'T12:00:00+03:00');
 if(thursday.getUTCDay()!==4)throw fail('invalid_floor_period',400);
 return weeklyFloorWindow(thursday);
}

async function blockedReason(c){
 const settings=(await c.query("SELECT key,value FROM system_settings WHERE key IN ('whatsapp_parallel_comparison_v1','clean_start_v1')")).rows;
 if(settings.find(x=>x.key==='whatsapp_parallel_comparison_v1')?.value?.enabled===true)return 'comparison_mode';
 const state=settings.find(x=>x.key==='clean_start_v1')?.value?.status;
 if(['RUNNING','RESETTING','COMMITTING'].includes(state))return 'reset_in_progress';
 if((await c.query("SELECT id FROM whatsapp_repair_runs WHERE status IN ('QUEUING','RUNNING') LIMIT 1")).rowCount)return 'repair_running';
 return null;
}

export async function applyWeeklyFloorPeriod(db,window,policy={},now=new Date()){
 const raw=Number(policy.floorAmount??1),amount=Math.round(raw*1000);
 if(!Number.isFinite(raw)||raw<0||!Number.isSafeInteger(amount)||Math.abs(raw-amount/1000)>1e-9)throw fail('invalid_floor_policy',400);
 if(new Date(window.scheduledAt)>new Date(now))return {ok:true,skipped:true,reason:'not_due',window};
 const c=await db.connect();
 try{
  await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
  const activation=(await c.query('SELECT enabled_at FROM automatic_payout_control WHERE id=1')).rows[0]?.enabled_at;
  const blocked=await blockedReason(c);
  if(!activation||new Date(window.scheduledAt)<new Date(activation)||blocked){await c.query('COMMIT');return {ok:true,skipped:true,reason:blocked||'before_activation',window}}
  const locked=(await c.query('SELECT id FROM captains ORDER BY id FOR UPDATE')).rows.map(r=>r.id);
  const eligible=(await c.query(`SELECT c.id,c.name FROM captains c WHERE c.id=ANY($3::bigint[]) AND c.status<>'disabled' AND EXISTS(
   SELECT 1 FROM ledger_entries le WHERE le.captain_id=c.id AND le.reversed_at IS NULL
   AND le.entry_type=ANY($4::text[]) AND le.amount<>0 AND COALESCE(le.reference_type,'')<>'green_partial'
   AND le.metadata->>'type' IN ('PASSENGER','ORDER') AND le.created_at>=$1::timestamptz AND le.created_at<$2::timestamptz
  ) ORDER BY c.id`,[window.startAt,window.scheduledAt,locked,policy.floorConsumersOnly?['CONSUMPTION']:['PRODUCTION','CONSUMPTION']])).rows;
  const old=(await c.query('SELECT status FROM weekly_floor_runs WHERE period_key=$1',[window.periodKey])).rows[0];
  await c.query("INSERT INTO weekly_floor_runs(period_key,scheduled_at,start_at,status) VALUES($1,$2,$3,'partial') ON CONFLICT(period_key) DO NOTHING",[window.periodKey,window.scheduledAt,window.startAt]);
  // A pending fee is dropped if its only qualifying activity was subsequently cancelled.
  await c.query("UPDATE weekly_floor_items SET status='reversed',reason='no_longer_eligible',checked_at=NOW() WHERE period_key=$1 AND status IN ('pending','conflict') AND NOT(captain_id=ANY($2::bigint[]))",[window.periodKey,eligible.map(r=>r.id)]);
  let newlyApplied=0;
  for(const captain of eligible){
   const claimed=(await c.query('SELECT status FROM weekly_floor_items WHERE period_key=$1 AND captain_id=$2',[window.periodKey,captain.id])).rows[0];
   if(claimed&&['applied','existing','reversed'].includes(claimed.status))continue;
   await c.query('SAVEPOINT weekly_floor_captain');
   try{
    // Match historical providers by accounting week, never by provider-specific ID.
    const floors=(await c.query(`SELECT id,amount,reversed_at,LEFT(COALESCE(metadata->>'weekEnd',''),10) week_end FROM ledger_entries WHERE captain_id=$1 AND entry_type='WEEKLY_DEDUCTION' AND amount<0
     AND (metadata->>'type' IN ('WEEKLY_FLOOR','WEEKLY_THURSDAY_DEDUCTION') OR reference_type IN ('automatic_weekly_floor','weekly_floor_thursday_midnight','weekly_floor_wednesday_noon'))
     AND (LEFT(COALESCE(metadata->>'weekEnd',''),10) IN ($2,$5) OR (created_at>=$3::timestamptz AND created_at<$4::timestamptz)) ORDER BY id`,[captain.id,window.periodKey,window.calendarStartAt,window.calendarEndAt,window.scheduledAt.slice(0,10)])).rows;
    const active=floors.filter(x=>!x.reversed_at);let status,entryId=null,reason='',actualAmount=money(amount),didApply=false;
    if(floors.some(x=>x.week_end&&![window.periodKey,window.scheduledAt.slice(0,10)].includes(x.week_end))){status='conflict';reason='ambiguous_weekly_floor_period'}
    else if(active.length>1){status='conflict';reason='duplicate_weekly_floors_require_review'}
    else if(active.length){status='existing';entryId=active[0].id;actualAmount=money(Math.round(-Number(active[0].amount)*1000))}
    else if(floors.length){status='reversed';entryId=floors[0].id;reason='prior_floor_reversed_do_not_recharge'}
    else if(amount===0){status='applied'}
    else{
     const entry=await c.query(`INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,reference_id,description,metadata,created_at)
      VALUES($1,$2,'WEEKLY_DEDUCTION','debit','weekly_floor_wednesday_noon',$3,'الأرضية الأسبوعية — الأربعاء 12 الظهر',$4::jsonb,$5)
      ON CONFLICT(captain_id,entry_type,reference_type,reference_id) WHERE reference_id IS NOT NULL DO NOTHING RETURNING id`,
      [captain.id,money(-amount),window.periodKey,JSON.stringify({type:'WEEKLY_FLOOR',weekEnd:window.periodKey,scheduledAt:window.scheduledAt,appliedAt:new Date(now).toISOString(),source:'WEDNESDAY_NOON',catchup:new Date(now)>new Date(window.scheduledAt)}),window.scheduledAt]);
     if(entry.rowCount){entryId=entry.rows[0].id;status='applied';didApply=true}
     else{status='existing';reason='deterministic_reference_already_exists'}
    }
    await c.query(`INSERT INTO weekly_floor_items(period_key,captain_id,amount,status,ledger_entry_id,reason) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(period_key,captain_id) DO UPDATE SET amount=EXCLUDED.amount,status=EXCLUDED.status,ledger_entry_id=EXCLUDED.ledger_entry_id,reason=EXCLUDED.reason,checked_at=NOW()`,[window.periodKey,captain.id,actualAmount,status,entryId,reason]);
    await c.query('RELEASE SAVEPOINT weekly_floor_captain');
    if(didApply)newlyApplied++;
   }catch(error){
    await c.query('ROLLBACK TO SAVEPOINT weekly_floor_captain');
    const reason=error.message==='automatic_payout_funds_reserved'?'reserved_funds_protected':'floor_write_failed';
    await c.query(`INSERT INTO weekly_floor_items(period_key,captain_id,amount,status,reason) VALUES($1,$2,$3,'pending',$4)
     ON CONFLICT(period_key,captain_id) DO UPDATE SET status='pending',reason=EXCLUDED.reason,checked_at=NOW()`,[window.periodKey,captain.id,money(amount),reason]);
    await c.query('RELEASE SAVEPOINT weekly_floor_captain');
   }
  }
  const counts=(await c.query(`SELECT COUNT(*)::int eligible_count,COUNT(*) FILTER(WHERE status='applied')::int applied_count,
   COUNT(*) FILTER(WHERE status='existing')::int existing_count,COUNT(*) FILTER(WHERE status='reversed')::int reversed_count,
   COUNT(*) FILTER(WHERE status='pending')::int pending_count,COUNT(*) FILTER(WHERE status='conflict')::int conflict_count
   FROM weekly_floor_items WHERE period_key=$1`,[window.periodKey])).rows[0];
  const status=counts.pending_count||counts.conflict_count?'partial':'completed';
  await c.query('UPDATE weekly_floor_runs SET status=$2,eligible_count=$3,applied_count=$4,existing_count=$5,reversed_count=$6,pending_count=$7,conflict_count=$8,checked_at=NOW() WHERE period_key=$1',
   [window.periodKey,status,counts.eligible_count,counts.applied_count,counts.existing_count,counts.reversed_count,counts.pending_count,counts.conflict_count]);
  if(newlyApplied||!old||old.status!==status)await c.query("INSERT INTO audit_logs(action,entity_type,entity_id,details) VALUES('weekly.floor.wednesday_noon','weekly_floor',$1,$2::jsonb)",[window.periodKey,JSON.stringify({schedule:WEEKLY_FLOOR_SCHEDULE,status,...counts,newlyApplied})]);
  await c.query('COMMIT');return {ok:status==='completed',status,window,newlyApplied,...counts};
 }catch(error){await c.query('ROLLBACK');throw error}finally{c.release()}
}

export async function runWeeklyFloorScheduler(db,now=new Date(),policy={}){
 const activation=(await db.query('SELECT enabled_at FROM automatic_payout_control WHERE id=1')).rows[0]?.enabled_at;
 if(!activation)return {processed:0};
 const prior=(await db.query('SELECT scheduled_at FROM weekly_floor_runs ORDER BY scheduled_at DESC LIMIT 1')).rows[0];
 let next=prior?new Date(prior.scheduled_at):new Date(weeklyFloorWindow(activation).scheduledAt);
 if(next<new Date(activation))next=new Date(next.getTime()+7*dayMs);
 const results=[];
 // Revisit incomplete periods, without charging completed claims a second time.
 const pending=(await db.query("SELECT scheduled_at FROM weekly_floor_runs WHERE status='partial' AND scheduled_at<$1 ORDER BY scheduled_at LIMIT 52",[next])).rows;
 for(const p of pending)results.push(await applyWeeklyFloorPeriod(db,weeklyFloorWindow(p.scheduled_at),policy,now));
 while(next<=new Date(now)&&results.length<52){
  const result=await applyWeeklyFloorPeriod(db,weeklyFloorWindow(next),policy,now);results.push(result);
  if(result.skipped&&result.reason!=='before_activation')break;
  next=new Date(next.getTime()+7*dayMs);
 }
 return {processed:results.length,results};
}

export async function weeklyFloorHealth(db,now=new Date()){
 const window=weeklyFloorWindow(now);
 try{
  const run=(await db.query('SELECT status FROM weekly_floor_runs WHERE period_key=$1',[window.periodKey])).rows[0];
  const blocked=!run?await blockedReason(db):null;
  return {schedule:WEEKLY_FLOOR_SCHEDULE,periodKey:window.periodKey,status:run?.status||(blocked?'blocked':'pending'),...(blocked?{reason:blocked}:{})};
 }catch{return {schedule:WEEKLY_FLOOR_SCHEDULE,periodKey:window.periodKey,status:'initializing'}}
}

export async function weeklyFloorReport(db,periodKey=weeklyFloorWindow().periodKey){
 weeklyFloorWindowForPeriod(periodKey);
 const run=(await db.query('SELECT *,period_key::text FROM weekly_floor_runs WHERE period_key=$1',[periodKey])).rows[0]||null;
 const items=(await db.query('SELECT i.*,c.name,c.phone FROM weekly_floor_items i JOIN captains c ON c.id=i.captain_id WHERE i.period_key=$1 ORDER BY i.status,c.name,c.id',[periodKey])).rows;
 return {ok:true,schedule:WEEKLY_FLOOR_SCHEDULE,run,items};
}
