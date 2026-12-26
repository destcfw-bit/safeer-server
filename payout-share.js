import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {payoutWindow} from './automatic-payouts.js';
import {listAutomaticPayouts,reviewAutomaticPayout} from './payout-service.js';

const expired=()=>Object.assign(new Error('رابط التحويل غير صالح أو انتهت مدته. اطلب رابط الدفعة الحالية من المحاسب.'),{statusCode:403});
const signature=nonce=>createHmac('sha256',process.env.JWT_SECRET).update('weekly-payout-share/v1/'+nonce).digest('base64url');

function signedNonce(request){
 const match=/^Bearer ([0-9a-f]{48})\.([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization||'');
 if(!match||!timingSafeEqual(Buffer.from(signature(match[1])),Buffer.from(match[2])))throw expired();
 return match[1];
}

async function activeShare(db,request){
 const nonce=signedNonce(request);
 const {rows}=await db.query(`SELECT s.id,s.period_key::text,p.visible_at FROM payout_share_links s
  JOIN automatic_payout_periods p USING(period_key)
  WHERE s.nonce=$1 AND s.revoked_at IS NULL AND p.cutoff_at<=now()
    AND now()<p.cutoff_at+INTERVAL '7 days'`,[nonce]);
 if(!rows[0])throw expired();
 return rows[0];
}

export function registerPayoutShare(app,{db,staff,groupName}){
 const privateResponse=(_req,reply,done)=>{reply.header('Cache-Control','no-store, private').header('Referrer-Policy','no-referrer');done()};
 const staffOptions={...staff,onRequest:privateResponse};
 const publicOptions={onRequest:privateResponse};
 app.get('/payout-transfer',publicOptions,async(_req,reply)=>{
  reply.header('X-Robots-Tag','noindex, nofollow').header('X-Frame-Options','DENY')
   .header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  return reply.type('text/html; charset=utf-8').send(await readFile(new URL('./payout-transfer.html',import.meta.url),'utf8'));
 });
 app.get('/payout-transfer.js',publicOptions,async(_req,reply)=>reply.type('application/javascript').send(await readFile(new URL('./payout-transfer.js',import.meta.url),'utf8')));
 app.get('/api/automatic-payouts/share-state',staffOptions,async()=>{
  const {rows}=await db.query(`SELECT count(*) FILTER (WHERE status='reserved') AS pending,
   MAX(reviewed_at)::text AS reviewed FROM automatic_payout_items WHERE period_key=$1`,[payoutWindow().periodKey]);
  return rows[0];
 });
 app.post('/api/automatic-payouts/share',staffOptions,async req=>{
  const period=payoutWindow().periodKey;
  const {rows}=await db.query(`INSERT INTO payout_share_links(period_key,nonce,created_by)
   SELECT period_key,$2,$3 FROM automatic_payout_periods WHERE period_key=$1
   ON CONFLICT(period_key) WHERE revoked_at IS NULL DO UPDATE SET period_key=EXCLUDED.period_key
   RETURNING nonce`,[period,randomBytes(24).toString('hex'),req.user.sub]);
  if(!rows.length)throw Object.assign(new Error('قائمة هذا الأسبوع لم تتجهز بعد'),{statusCode:409});
  const nonce=rows[0].nonce;
  return {path:'/payout-transfer#'+nonce+'.'+signature(nonce),period};
 });
 app.delete('/api/automatic-payouts/share',staffOptions,async req=>{
  await db.query('UPDATE payout_share_links SET revoked_at=now(),revoked_by=$2 WHERE period_key=$1 AND revoked_at IS NULL',[payoutWindow().periodKey,req.user.sub]);
  return {ok:true};
 });
 app.get('/api/payout-transfer/list',publicOptions,async req=>{
  const share=await activeShare(db,req);
  const {rows,window}=await listAutomaticPayouts(db,{pendingOnly:true});
  if(window.periodKey!==share.period_key)throw expired();
  return {group:groupName,period:share.period_key,visibleAt:share.visible_at,rows:rows.map(r=>{
   const limit=r.current_review_limit??r.policy_limit_at_reopen;
   return {id:String(r.id),name:r.name,phone:String(r.phone||''),amount:Number(r.amount).toFixed(3),identifier:r.payout_identifier||'',
    needsReview:limit!=null&&Number(limit)<Number(r.amount)};
  })};
 });
 const sharedAction=async(req,action,partial=false)=>{
  const share=await activeShare(db,req);
  const id=req.params.id,expectedAmount=req.body?.expectedAmount;
  if(!/^[1-9]\d{0,17}$/.test(id)||typeof expectedAmount!=='string'||!/^\d{1,9}\.\d{3}$/.test(expectedAmount))
   throw Object.assign(new Error('حدّث القائمة ثم اختر الحوالة'),{statusCode:400});
  const transferAmount=req.body?.transferAmount;
  if(partial&&(typeof transferAmount!=='string'||!/^\d{1,9}\.\d{3}$/.test(transferAmount)))
   throw Object.assign(new Error('أدخل مبلغًا صحيحًا أكبر من صفر'),{statusCode:400});
  const target=await db.query('SELECT 1 FROM automatic_payout_items WHERE id=$1 AND period_key=$2',[id,share.period_key]);
  if(!target.rowCount)throw Object.assign(new Error('الحوالة غير موجودة في هذه الدفعة'),{statusCode:404});
  return reviewAutomaticPayout(db,id,{action,expectedAmount,...(partial?{transferAmount}:{}),...(action==='transferred'?{receipt:req.body?.receipt}:{note:'إبقاء الرصيد من رابط الحوالات'})},new Date(),share.id);
 };
 app.post('/api/payout-transfer/:id/confirm',publicOptions,req=>sharedAction(req,'transferred'));
 app.post('/api/payout-transfer/:id/confirm-partial',publicOptions,req=>sharedAction(req,'transferred',true));
 app.post('/api/payout-transfer/:id/keep',publicOptions,req=>sharedAction(req,'kept'));
}
