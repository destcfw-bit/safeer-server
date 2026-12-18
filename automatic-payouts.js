import {producerPolicyAt} from './producer-balance-policy.js';
import {payoutFundingRows,PAYOUT_FUNDING_VERSION} from './payout-funding.js';
export const PAYOUT_LIST_DELAY_MINUTES=60;
export const PAYOUT_LIST_SCHEDULE='Thursday 21:00 Asia/Amman';
// Automatic payouts: READ-ONLY staging preview. No financial mutations.
function toMills(value) {
  const str=String(value??"0");
  if(!/^-?\d+(?:\.\d{1,3})?$/.test(str))throw new Error("invalid_money");
  const [whole,decimal=""]=str.replace(/^-/,"").split(".");
  const amount=Number(whole)*1000+Number(decimal.padEnd(3,"0"));
  if(!Number.isSafeInteger(amount))throw new Error("invalid_money");
  return str.startsWith("-")?-amount:amount;
}
export function payoutWindow(now=new Date()){
  const date=new Date(now);
  if(!Number.isFinite(date.getTime()))throw new Error("invalid_date");
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Amman",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date).map(p=>[p.type,p.value]));
  const localDay=new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
  localDay.setUTCDate(localDay.getUTCDate()-((localDay.getUTCDay()+3)%7));
  let cutoff=new Date(localDay.toISOString().slice(0,10)+"T20:00:00+03:00");
  if(cutoff>date){localDay.setUTCDate(localDay.getUTCDate()-7);cutoff=new Date(localDay.toISOString().slice(0,10)+"T20:00:00+03:00")}
  const start=new Date(cutoff.getTime()-7*86400000);
  const listVisibleAt=new Date(cutoff.getTime()+PAYOUT_LIST_DELAY_MINUTES*60000).toISOString();
  return {periodKey:localDay.toISOString().slice(0,10),startAt:start.toISOString(),cutoffAt:cutoff.toISOString(),listVisibleAt,listVisible:date>=new Date(listVisibleAt),fridayAt:listVisibleAt,fridayListVisible:date>=new Date(listVisibleAt)};
}
export function calculatePayout(row,policy={}){
  const reserveMills=toMills(policy.producerReserve??(policy.producerCarryForward?1.5:1)), minimum=toMills(policy.minimumPayout??5), producerMinimum=toMills(policy.producerMinimumPayout??'0.001'), bps=policy.mixedReserveBps??3000;
  if(reserveMills<0||minimum<=0||producerMinimum<=0||!Number.isInteger(bps)||bps<0||bps>10000)throw new Error("invalid_payout_policy");
  const production=Number(row.production_count??0),consumption=Number(row.consumption_count??0);
  if(!Number.isSafeInteger(production)||production<0||!Number.isSafeInteger(consumption)||consumption<0)throw new Error("invalid_activity");
  const classification=production>0?(consumption>0?"MIXED":"PRODUCER"):(consumption>0?"CONSUMER":"NO_ACTIVITY");
  const total=toMills(row.current_balance),cutoff=toMills(row.cutoff_balance),recharge=Math.max(0,toMills(row.recharge_balance??0)),cutoffRecharge=Math.max(0,toMills(row.cutoff_recharge_balance??row.recharge_balance??0));
  const eligible=classification==='PRODUCER'&&policy.producerCarryForward?Math.max(0,total-recharge):Math.max(0,Math.min(total-recharge,cutoff-cutoffRecharge,toMills(row.weekly_work_balance??0)));
  const reserve=classification==="PRODUCER"?Math.min(reserveMills,eligible):classification==="MIXED"?Number((BigInt(eligible)*BigInt(bps)+9999n)/10000n):eligible;
  const potential=eligible-reserve;
  const blocked=Number(row.funding_unresolved_count||0)>0?"funding_needs_review":classification==="MIXED"?"manual_withdrawal":row.status!=="active"?"inactive":row.legacy_pending===true?"legacy_pending":row.accumulate===true?"accumulate":classification==="CONSUMER"||classification==="NO_ACTIVITY"?"not_eligible":potential<(classification==="PRODUCER"?producerMinimum:minimum)?"below_minimum":null;
  const due=blocked?0:potential;
  const money=v=>(v/1000).toFixed(3);
  return {captainId:String(row.id),name:row.name,phone:row.phone,payoutIdentifier:row.payout_identifier||"",classification,productionCount:production,consumptionCount:consumption,currentBalance:money(total),cutoffBalance:money(cutoff),protectedRechargeBalance:money(recharge),weeklyWorkBalance:money(toMills(row.weekly_work_balance??0)),eligibleBalance:money(eligible),fundingVersion:PAYOUT_FUNDING_VERSION,policyReserve:money(reserve),proposedAmount:money(due),proposedAvailableBalance:money(total-due),blocked,requiresPayoutDetails:!String(row.payout_identifier||"").trim()};
}

export async function previewAutomaticPayouts(db,now=new Date(),policy={}){
  policy=producerPolicyAt(now,policy);
  const window=payoutWindow(now);
  const q=await db.query(
    "SELECT c.id,c.name,c.phone,c.status,c.payout_identifier, "+
    "COALESCE(SUM(le.amount),0)::text current_balance, "+
    "COALESCE(SUM(le.amount) FILTER(WHERE le.created_at < $2::timestamptz OR (le.entry_type='REVERSAL' AND EXISTS(SELECT 1 FROM ledger_entries orig WHERE orig.id=le.reversed_entry_id AND orig.created_at < $2::timestamptz))),0)::text cutoff_balance, "+
    "COUNT(*) FILTER(WHERE le.entry_type='PRODUCTION' AND le.reversed_at IS NULL AND le.created_at >= $1::timestamptz AND le.created_at < $2::timestamptz AND COALESCE(le.reference_type,'') <> 'green_partial' AND le.metadata->>'type' IN ('PASSENGER','ORDER'))::int production_count, "+
    "COUNT(*) FILTER(WHERE le.entry_type='CONSUMPTION' AND le.reversed_at IS NULL AND le.created_at >= $1::timestamptz AND le.created_at < $2::timestamptz AND COALESCE(le.reference_type,'') <> 'green_partial' AND le.metadata->>'type' IN ('PASSENGER','ORDER'))::int consumption_count, "+
    "EXISTS(SELECT 1 FROM weekly_settlement_items w WHERE w.captain_id=c.id AND w.status='due' AND w.amount_due>0) legacy_pending "+
    "FROM captains c LEFT JOIN ledger_entries le ON le.captain_id=c.id GROUP BY c.id",
    [window.startAt,window.cutoffAt]);
  const order={PRODUCER:0,MIXED:1,CONSUMER:2,NO_ACTIVITY:3};
  const funding=await payoutFundingRows(db,q.rows.map(r=>r.id),window.cutoffAt);
  const rows=q.rows.map(row=>calculatePayout({...row,...funding.get(String(row.id))},policy)).sort((a,b)=>order[a.classification]-order[b.classification]||toMills(b.proposedAmount)-toMills(a.proposedAmount)||String(a.name).localeCompare(String(b.name),"ar"));
  return {ok:true,previewOnly:true,window,policy:{producerReserve:policy.producerReserve??(policy.producerCarryForward?1.5:1),mixedReserveBps:policy.mixedReserveBps??3000,minimumPayout:policy.minimumPayout??5,producerMinimumPayout:policy.producerMinimumPayout??0.001},rows,totalProposed:(rows.reduce((s,r)=>s+toMills(r.proposedAmount),0)/1000).toFixed(3),eligibleCount:rows.filter(r=>toMills(r.proposedAmount)>0).length};
}
export function registerAutomaticPayoutPreview(app,{db,requireRoles}){
  app.get("/api/automatic-payouts/preview",{preHandler:[requireRoles("admin","accountant")]},async(_request,reply)=>{
    reply.header("Cache-Control","no-store");
    return await previewAutomaticPayouts(db);
  });
}


