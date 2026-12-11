import {registerPayoutShare} from './payout-share.js';
import {reconcileWeeklyPayouts} from './weekly-payout-policy.js';
import {runWeeklyFloorScheduler,weeklyFloorReport} from './weekly-floors.js';
import fs from 'node:fs/promises';
import {backfillSmallProducerPayouts,reconcileRechargeReservations,payoutBalances,listAutomaticPayouts,reviewAutomaticPayout,setPayoutPreference,runPayoutScheduler} from './payout-service.js';

export async function payoutDashboard(db){
 const c=await db.connect();try{
 await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 const {rows:[funds]}=await c.query(`SELECT
 (SELECT COALESCE(SUM(amount),0) FROM ledger_entries)::text total,
 (SELECT COALESCE(SUM(amount),0) FROM automatic_payout_items WHERE status='reserved')::text reserved`);
 // Actual ledger facts only. Reversals inherit the original entry's nature.
 const {rows:[result]}=await c.query(`SELECT COALESCE(SUM(CASE
 WHEN COALESCE(o.entry_type,l.entry_type) IN ('PRODUCTION','CONSUMPTION','ORDER_COMMISSION','RIDER_COMMISSION','WEEKLY_DEDUCTION') THEN -l.amount
 WHEN l.reference_type='safeer_half_floor_refund' THEN -l.amount ELSE 0 END),0)::text earned,
 COUNT(*) FILTER(WHERE COALESCE(o.entry_type,l.entry_type) NOT IN ('PRODUCTION','CONSUMPTION','ORDER_COMMISSION','RIDER_COMMISSION','WEEKLY_DEDUCTION','RECHARGE','WITHDRAWAL','FRIDAY_SETTLEMENT') AND l.reference_type IS DISTINCT FROM 'safeer_half_floor_refund')::int unclassified
 FROM ledger_entries l LEFT JOIN ledger_entries o ON o.id=l.reversed_entry_id`);
 const {rows:[expenses]}=await c.query("SELECT COALESCE(SUM(amount),0)::text amount FROM admin_withdrawals WHERE voided_at IS NULL AND category<>'owner'");
 let journal='0.000';
 if((await c.query("SELECT to_regclass('finance_journal') present")).rows[0].present){
 journal=(await c.query(`SELECT COALESCE(SUM(CASE WHEN debit_account='external_revenue' THEN -amount WHEN credit_account='external_revenue' THEN amount ELSE 0 END)-SUM(CASE WHEN debit_account='expense' THEN amount WHEN credit_account='expense' THEN -amount ELSE 0 END),0)::text amount FROM finance_journal`)).rows[0].amount;
 }
 const fils=v=>Math.round(Number(v)*1000),money=v=>(v/1000).toFixed(3);
 await c.query('COMMIT');
 return {ok:true,...funds,available:money(fils(funds.total)-fils(funds.reserved)),actualProfit:result.unclassified?null:money(fils(result.earned)-fils(expenses.amount)+fils(journal)),recordedNet:money(fils(result.earned)-fils(expenses.amount)+fils(journal)),unclassifiedCount:result.unclassified,profitBasis:'الأرباح المسجلة منذ بداية النظام؛ الإنتاج تكلفة، والاستهلاك والعمولات والأرضيات إيراد، بعد المصاريف المسجلة. لا يشمل رصيد الشحن أو المبالغ المحجوزة كربح.'};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

export function registerPayoutRoutes(app,{db,requireRoles}){
 const staff={preHandler:[requireRoles('admin','accountant')]},captain={preHandler:[requireRoles('captain')]};
 registerPayoutShare(app,{db,staff,groupName:'السفير'});
 app.get('/recharge-code.js',async(_req,reply)=>reply.type('application/javascript').header('Cache-Control','public, max-age=300').send(await fs.readFile(new URL('./recharge-code.cjs',import.meta.url),'utf8')));
 app.get('/payout-ui.js',async(_req,reply)=>reply.type('application/javascript').send(await fs.readFile(new URL('./payout-ui.js',import.meta.url),'utf8')));
 app.get('/api/automatic-payouts',staff,async()=>listAutomaticPayouts(db));
 app.get('/api/automatic-payouts/floors',staff,async req=>weeklyFloorReport(db,req.query?.period));
 app.get('/api/automatic-payouts/dashboard',staff,async()=>payoutDashboard(db));
 app.post('/api/automatic-payouts/:id/review',staff,async req=>{
  if(!/^\d+$/.test(req.params.id))throw Object.assign(Error('invalid_id'),{statusCode:400});
  if(req.body?.action==='transferred'&&(req.body.expectedAmount==null||!Number.isFinite(Number(req.body.expectedAmount))))throw Object.assign(Error('حدّث قائمة المستحقات قبل تأكيد التحويل؛ يلزم اعتماد المبلغ الظاهر حاليًا'),{statusCode:409});
  return reviewAutomaticPayout(db,req.params.id,{...req.body,userId:req.user.sub});
 });
 app.get('/api/automatic-payouts/:id/receipt',{preHandler:[requireRoles('admin','accountant','captain')]},async(req,reply)=>{
  const {rows:[item]}=await db.query('SELECT captain_id,receipt_mime,receipt_data FROM automatic_payout_items WHERE id=$1',[req.params.id]);
  if(!item||(req.user.role==='captain'&&String(item.captain_id)!==String(req.user.captainId)))return reply.code(404).send({ok:false,error:'not_found'});
  if(!item.receipt_data)return reply.code(404).send({ok:false,error:'no_receipt'});
  reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');return reply.type(item.receipt_mime).send(item.receipt_data);
 });
 app.get('/api/captain/automatic-payouts',captain,async req=>{
  const id=req.user.captainId;
  const [funds,items,pref,events]=await Promise.all([payoutBalances(db,id),listAutomaticPayouts(db,{captainId:id}),db.query('SELECT mode FROM automatic_payout_preferences WHERE captain_id=$1',[id]),db.query('SELECT id,kind,body,created_at FROM automatic_payout_notifications WHERE captain_id=$1 ORDER BY id DESC LIMIT 50',[id])]);
  return {ok:true,...funds,...items,mode:pref.rows[0]?.mode||'automatic',notifications:events.rows};
 });
 app.put('/api/captain/automatic-payouts/preference',captain,async req=>setPayoutPreference(db,req.user.captainId,req.body?.mode));
}

export async function deliverPayoutNotifications(db){
 const c=await db.connect();try{
 await c.query('BEGIN');
 if(!(await c.query("SELECT to_regclass('captain_notification_inbox') present")).rows[0].present){await c.query('COMMIT');return}
 const {rows}=await c.query('SELECT * FROM automatic_payout_notifications WHERE delivered_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED');
 for(const n of rows){
  await c.query("INSERT INTO captain_notification_inbox(captain_id,kind,title,body,url) VALUES($1,$2,'المستحقات الأسبوعية',$3,'/captain')",[n.captain_id,'payout_'+n.kind,n.body]);
  await c.query('UPDATE automatic_payout_notifications SET delivered_at=NOW() WHERE id=$1',[n.id]);
 }
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}

export async function runPayoutTick(db,now=new Date(),{policy={},ready=async()=>true}={}){
 await reconcileRechargeReservations(db,policy);
 const floors=await runWeeklyFloorScheduler(db,now,policy);
 let payouts=null;
 if(await ready()){payouts=await runPayoutScheduler(db,now,policy);await deliverPayoutNotifications(db)}
 await reconcileWeeklyPayouts(db,now,policy);
 await backfillSmallProducerPayouts(db,now,policy);
 return {floors,payouts};
}

export function startPayoutScheduler(db,{policy={},ready=async()=>true,log=console}={}){
 let running=false;
 const tick=async()=>{if(running)return;running=true;try{const result=await runPayoutTick(db,new Date(),{policy,ready});for(const run of result.floors.results||[])if(run.status==='partial')log.warn({period:run.window.periodKey},'Weekly floor has pending items; successful deductions are retained and will not repeat')}catch(error){log.error({error},'Automatic weekly payouts failed; transaction rolled back, retry pending')}finally{running=false}};
 const timer=setInterval(tick,60000);timer.unref?.();void tick();return timer;
}
