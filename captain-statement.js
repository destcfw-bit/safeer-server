const error=(code,statusCode=400)=>Object.assign(Error(code),{statusCode});
function dateValue(value){
 const s=String(value||'');if(!s)return null;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(s))throw error('invalid_date_range');
 const d=new Date(s+'T12:00:00Z');if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==s)throw error('invalid_date_range');
 return s;
}
export function statementRange(from,to){
 from=dateValue(from);to=dateValue(to);if(from&&to&&from>to)throw error('invalid_date_range');
 return {from,to,start:from?new Date(from+'T00:00:00+03:00').toISOString():null,
 end:to?new Date(new Date(to+'T00:00:00+03:00').getTime()+86400000).toISOString():null};
}
const fils=value=>{const n=Math.round(Number(value)*1000);if(!Number.isSafeInteger(n))throw error('statement_amount_out_of_range',422);return n};
const amount=value=>{if(!Number.isSafeInteger(value))throw error('statement_amount_out_of_range',422);return value/1000};
export async function buildCaptainStatement(db,id,from,to){
 id=String(id||'');if(!/^\d+$/.test(id))throw error('invalid_captain_id');
 const range=statementRange(from,to),c=await db.connect();
 try{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const captain=(await c.query('SELECT id,name,phone,status FROM captains WHERE id=$1',[id])).rows[0];
  if(!captain)throw error('captain_not_found',404);
  // Sum every posted ledger fact, including reset and reversal entries, exactly as wallet balances do.
  const balances=(await c.query(`SELECT COALESCE(SUM(amount) FILTER(WHERE $2::timestamptz IS NOT NULL AND created_at<$2),0)::text opening,
   COALESCE(SUM(amount),0)::text current FROM ledger_entries WHERE captain_id=$1`,[id,range.start])).rows[0];
  const entries=(await c.query(`SELECT id,entry_type,amount,description,created_at,reference_type,reference_id,metadata,reversed_at
   FROM ledger_entries WHERE captain_id=$1 AND ($2::timestamptz IS NULL OR created_at>=$2)
   AND ($3::timestamptz IS NULL OR created_at<$3) ORDER BY created_at,id LIMIT 20001`,[id,range.start,range.end])).rows;
  if(entries.length>20000)throw error('statement_too_large',413);
  let running=fils(balances.opening),credit=0,debit=0;
  const rows=entries.map(e=>{const before=running,v=fils(e.amount);running+=v;if(v>=0)credit+=v;else debit-=v;
   return {...e,balance_before:amount(before),running_balance:amount(running)};
  });
  const result={ok:true,captain,from:range.from,to:range.to,timezone:'Asia/Amman',opening_balance:amount(fils(balances.opening)),
   closing_balance:amount(running),current_balance:amount(fils(balances.current)),totals:{credit:amount(credit),debit:amount(debit)},rows};
  await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export function registerCaptainStatement(app,{db,requireRoles}){
 app.get('/captains/:id/statement',{preHandler:[requireRoles('admin','accountant')]},async(req,reply)=>{
  try{return await buildCaptainStatement(db,req.params.id,req.query?.from,req.query?.to)}
  catch(e){if(e.statusCode)return reply.code(e.statusCode).send({ok:false,error:e.message,message:e.message==='statement_too_large'?'الفترة تحتوي أكثر من 20 ألف حركة؛ اختر فترة أقصر':e.message==='invalid_date_range'?'اختر فترة صحيحة من تاريخ إلى تاريخ':undefined});throw e}
 });
}
