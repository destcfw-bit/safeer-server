import * as XLSX from 'xlsx';
// Accounting cycles are four recorded weekly floor rounds, counted once per week.
import {sum} from './finance-core.js';
const error=(s,n=400)=>Object.assign(Error(s),{statusCode:n});
const day=(s,n)=>new Date(Date.parse(s+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
export function floorWeek(date){const d=new Date(date+'T12:00:00Z');return day(date,-((d.getUTCDay()+2)%7));} // Friday start
export function fourWeekPeriods(weeks,today){
 const dates=[...new Set(weeks)].sort();if(!dates.length)return [];
 const out=[];let start=dates[0];
 for(let i=0;i<dates.length;i+=4){const group=dates.slice(i,i+4),end=group.length===4?day(group[3],7):[day(group.at(-1),28-(group.length-1)*7),day(today,1)].sort().at(-1);out.push({number:out.length+1,start,end,displayEnd:day(end,-1),floorWeeks:group,complete:group.length===4&&today>=end,label:'الشهر المحاسبي '+(out.length+1)});start=end;}
 if(out.at(-1).complete)out.push({number:out.length+1,start,end:[day(start,28),day(today,1)].sort().at(-1),displayEnd:[day(start,27),today].sort().at(-1),floorWeeks:[],complete:false,label:'الشهر المحاسبي '+(out.length+1)});
 return out;
}
export async function initFinanceCycles(db){await db.query(`
 CREATE TABLE IF NOT EXISTS finance_cycle_snapshots(number integer PRIMARY KEY CHECK(number>0),start_date date NOT NULL,end_date date NOT NULL,snapshot jsonb NOT NULL,closed_at timestamptz NOT NULL DEFAULT now(),closed_by bigint);
 DROP TRIGGER IF EXISTS finance_cycles_immutable ON finance_cycle_snapshots;
 CREATE TRIGGER finance_cycles_immutable BEFORE UPDATE OR DELETE ON finance_cycle_snapshots FOR EACH ROW EXECUTE FUNCTION finance_immutable();
 `);}
export async function cycleCatalog(c){
 const {rows}=await c.query(`WITH records AS(
 SELECT to_jsonb(l) p FROM ledger_entries l
 UNION ALL SELECT a.payload FROM finance_source_archive a WHERE a.source_table='ledger_entries' AND a.deleted AND NOT EXISTS(SELECT 1 FROM ledger_entries l WHERE l.id::text=a.source_id)
 ) SELECT DISTINCT CASE WHEN COALESCE(p->'metadata'->>'weekEnd','') ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' THEN p->'metadata'->>'weekEnd' ELSE to_char((p->>'created_at')::timestamptz AT TIME ZONE 'Asia/Amman','YYYY-MM-DD') END date
 FROM records WHERE p->>'entry_type'='WEEKLY_DEDUCTION' AND p->'metadata'->>'type'='WEEKLY_FLOOR' AND (p->>'amount')::numeric<0 ORDER BY 1`);
 const today=(await c.query("SELECT to_char(now() AT TIME ZONE 'Asia/Amman','YYYY-MM-DD') today")).rows[0].today;
 return fourWeekPeriods(rows.map(x=>floorWeek(x.date)),today);
}
export async function buildCycleReport(c,period,build){
 const days=Math.round((Date.parse(period.end)-Date.parse(period.start))/86400000);
 // Reuse the tested financial aggregation with an explicit date range. No operational writes.
 const scoped={query:(sql,params=[])=>{
 if(params[0]==='2000-01-01'&&/\$1::date/.test(sql)){
  sql=sql.replace(/interval '1 month'/g,`interval '${days} days'`).replace(/interval \\'1 month\\'/g,`interval '${days} days'`);params=[period.start,...params.slice(1)];
 }return c.query(sql,params);
 }};
 const report=await build(scoped,'2000-01');return {...report,month:'C'+period.number,period,label:period.label,asOf:new Date().toISOString()};
}
export async function closeCycle(db,number,build,actor=null){
 const c=await db.connect();try{await c.query("SELECT pg_advisory_lock(hashtext('finance-cycles'))");await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
 const existing=(await c.query('SELECT snapshot FROM finance_cycle_snapshots WHERE number=$1',[number])).rows[0];if(existing){await c.query('COMMIT');return {alreadyClosed:true,report:existing.snapshot};}
 const period=(await cycleCatalog(c)).find(x=>x.number===number);if(!period?.complete)throw error('تسكير الدورة بعد اكتمال أربعة أسابيع أرضيات وانتهاء أسبوعها الرابع فقط');
 const prior=(await c.query('SELECT number,end_date::text end FROM finance_cycle_snapshots ORDER BY number DESC LIMIT 1')).rows[0];
 if(prior&&number!==prior.number+1)throw error('يجب تسكير الدورات بالترتيب');
 if(prior&&period.start!==prior.end)throw error('تغيّر تاريخ الأرضيات السابق؛ تحتاج حدود الدورة مراجعة قبل التسكير',409);
 const r=await buildCycleReport(c,period,build);r.status='closed';r.closedAt=new Date().toISOString();
 await c.query('INSERT INTO finance_cycle_snapshots(number,start_date,end_date,snapshot,closed_by) VALUES($1,$2,$3,$4::jsonb,$5)',[number,period.start,period.end,JSON.stringify(r),actor]);
 await c.query("INSERT INTO finance_audit(user_id,action,entity_id,details) VALUES($1,'cycle.close',$2,$3::jsonb)",[actor,String(number),JSON.stringify(period)]);
 await c.query('COMMIT');return {alreadyClosed:false,report:r};
 }catch(e){await c.query('ROLLBACK');throw e;}finally{await c.query("SELECT pg_advisory_unlock(hashtext('finance-cycles'))");c.release();}
}
export function cycleScheduler(db,logger,build){let busy=false;const tick=async()=>{if(busy)return;busy=true;try{const catalog=await cycleCatalog(db);for(const p of catalog.filter(p=>p.complete))await closeCycle(db,p.number,build);}catch(error){logger.error({error},'Four-week accounting cycle close will retry');}finally{busy=false;}};const t=setInterval(tick,30000);t.unref();void tick();return()=>clearInterval(t);}
export function registerCycleRoutes(app,{db,guard,build,accounts,categories}){
 const run=async f=>{const c=await db.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const r=await f(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
 const number=v=>{if(!/^C?[1-9][0-9]*$/.test(String(v)))throw error('دورة غير صالحة');return Number(String(v).replace('C',''));};
 const read=async(c,p)=>{const row=(await c.query('SELECT snapshot FROM finance_cycle_snapshots WHERE number=$1',[p.number])).rows[0];if(!row)return buildCycleReport(c,p,build);const r=row.snapshot;if(r.period.start!==p.start||r.period.end!==p.end)return {...r,reconciliationAlert:true,warnings:[...r.warnings,'تغير سجل أسابيع الأرضيات بعد التسكير؛ النسخة المحفوظة ثابتة وتحتاج حدود الدورات مراجعة.']};return r;};
 app.get('/api/admin/finance/cycles/config',guard,async()=>{const periods=await cycleCatalog(db);return {accounts,categories,periods,month:periods.length?'C'+periods.at(-1).number:null,origin:periods[0]?.start??null};});
 app.get('/api/admin/finance/cycles/report',guard,async req=>run(async c=>{const ps=await cycleCatalog(c),n=number(req.query.month),p=ps.find(x=>x.number===n);if(!p)throw error('لا يوجد سجل أرضيات لتحديد هذه الدورة',404);return {report:await read(c,p),previous:n>1?await read(c,ps.find(x=>x.number===n-1)):null};}));
 app.post('/api/admin/finance/cycles/close',guard,async req=>{const n=number(req.body?.month),ps=await cycleCatalog(db);for(const p of ps.filter(x=>x.number<n&&x.complete))await closeCycle(db,p.number,build,req.user.sub);return closeCycle(db,n,build,req.user.sub);});
 app.get('/api/admin/finance/cycles/export',guard,async(req,reply)=>{
 const reports=await run(async c=>{const ps=await cycleCatalog(c);if(req.query.year){const year=String(req.query.year);if(!/^20\d{2}$/.test(year))throw error('سنة غير صالحة');const rows=[];for(const p of ps.filter(p=>p.start.startsWith(year)))rows.push(await read(c,p));return rows;}const p=ps.find(p=>p.number===number(req.query.month));if(!p)throw error('دورة غير متوفرة',404);return [await read(c,p)];});
 const book=XLSX.utils.book_new();for(const r of reports){const rows=[['الدورة',r.label],['من',r.period.start],['حتى',r.period.displayEnd],['أسابيع الأرضيات',r.period.floorWeeks.join(' / ')],['الحالة',r.status],['البند','القيمة']];for(const items of Object.values(r.sections))for(const x of items)rows.push([x.label,x.value??'بيانات غير متوفرة']);XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),r.month);}
 if(!reports.length)XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['لا توجد دورات']]),'دورات');return reply.header('Content-Disposition','attachment; filename="accounting-cycles.xlsx"').type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
 });
 app.get('/api/admin/finance/cycles/annual',guard,async req=>run(async c=>{const year=String(req.query.year);if(!/^20\d{2}$/.test(year))throw error('سنة غير صالحة');const ps=(await cycleCatalog(c)).filter(p=>p.start.startsWith(year)),months=[];for(const p of ps){const r=await read(c,p);months.push({month:r.month,label:p.label,status:r.status,summary:r.sections.summary});}return {year,months,totals:Object.fromEntries(['revenue','expenses','profit','cash_flow'].map(k=>[k,sum(...months.map(x=>x.summary.find(m=>m.key===k).value))])),note:'دورات الأربعة أسابيع التي تبدأ في هذه السنة؛ الأرصدة الختامية لا تُجمع عبر الدورات.'};}));
}
