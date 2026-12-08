import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
const testUrl=process.env.FINANCE_TEST_DATABASE_URL;
test('monthly finance PostgreSQL integration (explicit isolated test database only)',{skip:!testUrl},async()=>{
 const parsed=new URL(testUrl);
 assert.match(parsed.pathname,/_finance_test$/,'Use a dedicated *_finance_test database');
 assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname),'Only local isolated test PostgreSQL is permitted');
 const schema='finance_test_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:testUrl});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public -c timezone=UTC');
 process.env.DATABASE_URL=parsed.toString();process.env.PGSSL='disable';
 const dir=new URL('../',import.meta.url),imp=p=>import(new URL(p,dir));
 const {db,initDb}=await imp('db.js');const {initAdminWithdrawalsSchema}=await imp('admin-withdrawals.js');
 const {initMonthlyFinance,buildMonthlyReport,closeFinanceMonth,registerMonthlyFinance}=await imp('monthly-finance.js');
 const {ensureWithdrawalTables}=await imp('withdrawal-service.js');let count=0;const ok=()=>count++;
 const repo=new URL('../',import.meta.url).pathname.split('/').filter(Boolean).at(-1);
try{
 await initDb();await initAdminWithdrawalsSchema(db);await ensureWithdrawalTables();await initMonthlyFinance(db);await initMonthlyFinance(db);ok();
 const caps=(await db.query("INSERT INTO captains(name,phone,created_at,status) VALUES ('test producer','0790000001','2026-10-01','active'),('test consumer','0790000002','2026-10-01','frozen'),('test zero','0790000003','2026-10-01','active') RETURNING id")).rows.map(x=>x.id);
 const uid=(await db.query("INSERT INTO users(username,password_hash,role) VALUES('finance-test-admin','test-only','admin') RETURNING id")).rows[0].id;
 async function entry(cap,amount,type,at,metadata={},reversedId=null,reference='finance-test'){
 const r=await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata,reversed_entry_id,reference_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',[caps[cap],amount,type,amount.startsWith('-')?'debit':'credit',at,metadata,reversedId,reference]);return r.rows[0].id;}
 await entry(0,'10.000','RECHARGE','2026-10-20T12:00:00Z');
 const prod=await entry(0,'2.000','PRODUCTION','2026-11-02T12:00:00Z',{type:'ORDER',quantity:2});
 const cons=await entry(1,'-2.000','CONSUMPTION','2026-11-02T12:00:00Z',{type:'ORDER',quantity:2});
 await entry(1,'-0.750','WEEKLY_DEDUCTION','2026-11-10T12:00:00Z',{type:'WEEKLY_FLOOR',weekEnd:'2026-11-12'});
 await entry(1,'-0.300','ORDER_COMMISSION','2026-11-14T12:00:00Z');
 await entry(0,'-1.000','WITHDRAWAL','2026-11-20T12:00:00Z');
 await entry(1,'0.500','REVERSAL','2026-11-21T12:00:00Z',{},cons);
 await db.query('UPDATE ledger_entries SET reversed_at=$2 WHERE id=$1',[cons,'2026-11-21T12:00:00Z']);
 await entry(1,'0.100','RECHARGE','2026-11-30T20:59:59.999Z');
 await entry(1,'0.200','RECHARGE','2026-11-30T21:00:00Z');
 await db.query("INSERT INTO recharge_codes(code,amount,status,created_at,used_at) VALUES('OLD-USED',5,'used','2026-10-05','2026-11-20'),('NEW-USED',10,'used','2026-11-01','2026-11-30T20:59:59.999Z'),('NEW-ACTIVE',3,'active','2026-11-02',NULL),('OLD-ACTIVE',4,'active','2026-10-02',NULL)");
 await db.query("INSERT INTO recharge_requests(captain_id,amount,status,created_at,reviewed_at) VALUES($1,5,'approved','2026-10-31','2026-11-05'),($1,2,'pending','2026-11-03',NULL)",[caps[0]]);
 await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status,created_at,reviewed_at) VALUES($1,1,'transferred','2026-11-12','2026-11-20'),($1,2,'pending','2026-11-13',NULL)",[caps[0]]);
 await db.query("INSERT INTO admin_withdrawals(expense_date,category,title,reason,amount,request_id,created_by_user_id) VALUES('2026-11-01','operations','test','test',0.500,$1,$2)",[randomUUID(),uid]);
 const {default:Fastify}=await import('fastify');const app=Fastify();
 const requireRoles=(...roles)=>async(req,reply)=>{const role=req.headers['x-test-role']||'admin';req.user={sub:uid,role,captainId:role==='delegated'?1:null,delegated:role==='delegated'||req.headers['x-test-delegated']==='true'};if(!roles.includes(role))return reply.code(403).send({error:'forbidden'});};
 registerMonthlyFinance(app,{db,requireRoles});await app.ready();
 const post=(path,data)=>app.inject({method:'POST',url:'/api/admin/finance/'+path,payload:data});
 for(const role of ['captain','accountant','delegated'])for(const url of ['config','report?month=2026-11','export?month=2026-11','audit','annual?year=2026','archive']){assert.equal((await app.inject({url:'/api/admin/finance/'+url,headers:{'x-test-role':role}})).statusCode,403);ok();}
 for(const role of ['captain','accountant','delegated'])for(const path of ['journal','opening','cash-count','close']){assert.equal((await app.inject({method:'POST',url:'/api/admin/finance/'+path,headers:{'x-test-role':role},payload:{}})).statusCode,403);ok();}
 assert.equal((await app.inject({url:'/api/admin/finance/config',headers:{'x-test-delegated':'true'}})).statusCode,403);ok();
 const journal={date:'2026-11-15',debit:'expense',credit:'accrued_expense',amount:'1.001',category:'server',note:'test accrual',requestId:randomUUID()};
 assert.equal((await post('journal',journal)).statusCode,200);assert.equal((await post('journal',journal)).json().alreadyExists,true);ok();
 assert.equal((await post('journal',{...journal,amount:'2.000'})).statusCode,409);ok();
 assert.equal((await post('journal',{...journal,debit:'accrued_expense',credit:'bank',date:'2026-11-16',requestId:randomUUID(),note:'pay accrued once'})).statusCode,200);ok();
 let report=await buildMonthlyReport(db,'2026-11');const value=(s,k)=>report.sections[s].find(x=>x.key===k).value;
 assert.equal(value('activity','production'),'2.000');assert.equal(value('activity','consumption'),'1.500');assert.equal(value('activity','net_commission'),'-0.200');assert.equal(value('summary','revenue'),'2.550');assert.equal(value('summary','expenses'),'3.501');assert.equal(value('summary','profit'),'-0.951');ok();
 assert.equal(value('floors','floor_net'),'0.750');assert.equal(value('balances','positive'),'11.000');assert.equal(value('balances','negative'),'2.450');assert.equal(value('balances','net'),'8.550');assert.equal(value('balances','opening'),'10.000');assert.equal(value('balances','zero_count'),'1');assert.equal(value('reconciliation','difference'),'0.000');ok();
 assert.equal(value('codes','issued_value'),'13.000');assert.equal(value('codes','used_value'),'15.000');assert.equal(value('codes','old_used_value'),'5.000');assert.equal(value('transfers','confirmed'),'5.000');assert.equal(value('payouts','producer_paid'),'1.000');assert.equal(value('payouts','paid'),'1.000');ok();
 assert.equal(value('summary','cash_profit'),null);assert.equal(value('liabilities','prepaid'),null);assert.equal(value('codes','cancelled_value'),null);ok();
 // Explicit zero is distinct from missing data. A 0.001 cash difference must alert, never auto-correct.
 for(const account of ['cash','bank','wallet']){assert.equal((await post('opening',{account,date:'2026-11-01',amount:account==='bank'?'10.000':'0.000',note:'verified test opening'})).statusCode,200);ok();}
 assert.equal((await post('opening',{account:'cash',date:'2026-11-01',amount:'0.000',note:'duplicate'})).statusCode,409);ok();
 assert.equal((await post('cash-count',{date:'2026-11-30',amount:'8.998',note:'actual test cash count'})).statusCode,200);
 const cashReport=await buildMonthlyReport(db,'2026-11');assert.equal(cashReport.sections.reconciliation.find(x=>x.key==='cash_difference').value,'0.001');assert.equal(cashReport.reconciliationAlert,true);ok();
 // Original and reversal are recognized in their own periods. December does not rewrite November.
 await entry(0,'-2.000','REVERSAL','2026-12-02T00:00:00Z',{},prod);await db.query('UPDATE ledger_entries SET reversed_at=$2 WHERE id=$1',[prod,'2026-12-02T00:00:00Z']);
 assert.equal((await buildMonthlyReport(db,'2026-11')).sections.activity.find(x=>x.key==='production').value,'2.000');assert.equal((await buildMonthlyReport(db,'2026-12')).sections.activity.find(x=>x.key==='production').value,'-2.000');ok();
 // Deleted codes survive accountant report resets.
 await db.query("DELETE FROM recharge_codes WHERE code='OLD-USED'");assert.equal((await buildMonthlyReport(db,'2026-11')).sections.codes.find(x=>x.key==='used_value').value,'15.000');ok();
 await db.query("DELETE FROM recharge_codes WHERE code='NEW-ACTIVE'");
 assert.equal((await buildMonthlyReport(db,'2026-12')).sections.codes.find(x=>x.key==='valid_codes').value,'4.000');ok();
 await db.query('TRUNCATE recharge_codes');
 assert.equal((await buildMonthlyReport(db,'2026-11')).sections.codes.find(x=>x.key==='used_value').value,'15.000');assert.equal((await buildMonthlyReport(db,'2026-12')).sections.codes.find(x=>x.key==='valid_codes').value,'0.000');ok();
 assert.equal((await app.inject({url:'/api/admin/finance/export?month=2026-11'})).statusCode,200);assert.equal((await app.inject({url:'/admin/finance'})).statusCode,200);ok();
 const before=(await db.query('SELECT SUM(amount)::text total,COUNT(*)::text count FROM ledger_entries')).rows[0];
 const closed=await Promise.all([closeFinanceMonth(db,'2026-11',uid),closeFinanceMonth(db,'2026-11',uid)]);assert.equal(closed.filter(x=>!x.alreadyClosed).length,1);assert.equal((await db.query('SELECT COUNT(*)::int n FROM finance_months')).rows[0].n,1);ok();
 assert.deepEqual((await db.query('SELECT SUM(amount)::text total,COUNT(*)::text count FROM ledger_entries')).rows[0],before);ok();
 assert.equal((await post('journal',{...journal,requestId:randomUUID()})).statusCode,409);ok();
 await assert.rejects(db.query("UPDATE finance_months SET snapshot='{}'"),/Immutable/);await assert.rejects(db.query('DELETE FROM finance_journal'),/Immutable/);ok();
 await assert.rejects(closeFinanceMonth(db,'2026-12',uid,new Date('2026-12-05T12:00:00Z')),/للشهر المنتهي/);ok();
 const frozen=(await app.inject({url:'/api/admin/finance/report?month=2026-11'})).json().report;
 await entry(0,'0.001','MANUAL_CREDIT','2026-11-25T00:00:00Z');const after=(await app.inject({url:'/api/admin/finance/report?month=2026-11'})).json().report;
 assert.deepEqual(after.sections,frozen.sections);assert.notEqual(after.lateSourceChanges,'0');ok();
 const dec=await buildMonthlyReport(db,'2026-12');assert.equal(dec.sections.balances.find(x=>x.key==='opening').value,'8.551');ok();
 const reserved=await entry(0,'-3.000','WITHDRAWAL','2026-12-03T12:00:00Z');
 const request=(await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status,created_at,reviewed_at,ledger_entry_id) VALUES($1,3,'approved','2026-12-03','2026-12-03',$2) RETURNING id",[caps[0],reserved])).rows[0].id;
 assert.equal((await buildMonthlyReport(db,'2026-12')).sections.payouts.find(x=>x.key==='producer_paid').value,'0.000');
 await db.query("UPDATE captain_withdrawal_requests SET status='transferred',reviewed_at='2026-12-04' WHERE id=$1",[request]);
 assert.equal((await buildMonthlyReport(db,'2026-12')).sections.payouts.find(x=>x.key==='producer_paid').value,'3.000');ok();
 assert.equal((await app.inject({url:'/api/admin/finance/annual?year=2026'})).statusCode,200);ok();
 const annual=await app.inject({url:'/api/admin/finance/export?year=2026'});assert.equal(annual.statusCode,200);assert.equal(annual.rawPayload.subarray(0,2).toString(),'PK');ok();
 const added=(await db.query("INSERT INTO captains(name,phone,created_at) VALUES('mixed test','0790000021','2026-12-01'),('producer test','0790000022','2026-12-01'),('consumer test','0790000023','2026-12-01'),('inactive test','0790000024','2026-12-01') RETURNING id")).rows.map(x=>x.id);caps.push(...added);
 await entry(3,'2.000','PRODUCTION','2026-12-03T12:00:00Z');await entry(3,'-1.250','CONSUMPTION','2026-12-03T12:00:00Z');await entry(4,'1.250','PRODUCTION','2026-12-03T12:00:00Z');await entry(5,'-0.125','CONSUMPTION','2026-12-03T12:00:00Z');
 const decGrouped=await buildMonthlyReport(db,'2026-12'),groups=['producer_only','consumer_only','both','inactive'].map((prefix,i)=>({category:['producer','consumer','mixed','inactive'][i],...Object.fromEntries(['count','positive','negative','net'].map(key=>[key,decGrouped.sections.balances.find(x=>x.key===prefix+'_'+key).value]))}));
 assert.equal(groups.find(x=>x.category==='mixed').count,'1');assert.equal(groups.find(x=>x.category==='producer').count,'1');assert.equal(groups.find(x=>x.category==='consumer').count,'1');assert.equal(groups.find(x=>x.category==='inactive').count,'4');
 assert.equal(groups.find(x=>x.category==='producer').net,'1.250');assert.equal(groups.find(x=>x.category==='mixed').net,'0.750');assert.equal(groups.find(x=>x.category==='consumer').negative,'0.125');
 const {sum}=await imp('finance-core.js');assert.equal(sum(...groups.map(x=>x.net)),decGrouped.sections.balances.find(x=>x.key==='net').value);assert.equal(groups.reduce((n,g)=>n+Number(g.count),0),7);ok();
 // Mutually exclusive monthly activity groups, including inactive and zero-balance captains.
 const grouped=(await db.query("INSERT INTO captains(name,phone,created_at,status) VALUES ('only producer','0790000011','2026-08-01','active'),('only consumer','0790000012','2026-08-01','active'),('both roles','0790000013','2026-08-01','active'),('recharge only','0790000014','2026-08-01','active'),('zero balance','0790000015','2026-08-01','active') RETURNING id")).rows.map(x=>x.id);
 for(const [cap,amount,type,at] of [[0,'5.000','PRODUCTION','2026-08-10T12:00:00Z'],[0,'-7.000','WEEKLY_DEDUCTION','2026-08-10T12:00:00Z'],[1,'6.000','RECHARGE','2026-08-10T12:00:00Z'],[1,'-2.000','CONSUMPTION','2026-08-10T12:00:00Z'],[2,'3.000','PRODUCTION','2026-08-10T12:00:00Z'],[2,'-1.000','CONSUMPTION','2026-08-10T12:00:00Z'],[3,'1.000','RECHARGE','2026-08-31T20:59:59.999Z'],[4,'9.000','PRODUCTION','2026-08-31T21:00:00Z']])await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,metadata) VALUES($1,$2,$3,$4,$5,$6)',[grouped[cap],amount,type,amount.startsWith('-')?'debit':'credit',at,type==='WEEKLY_DEDUCTION'?{type:'WEEKLY_FLOOR'}:{}]);
 const august=await buildMonthlyReport(db,'2026-08'),gv=k=>august.sections.balances.find(x=>x.key===k).value;
 for(const [group,expected] of Object.entries({producer_only:['1','0.000','2.000','-2.000'],consumer_only:['1','4.000','0.000','4.000'],both:['1','2.000','0.000','2.000'],inactive:['2','1.000','0.000','1.000']}))for(const [i,suffix] of ['count','positive','negative','net'].entries())assert.equal(gv(group+'_'+suffix),expected[i]);
 assert.equal(gv('captains'),'5');assert.equal(gv('positive'),'7.000');assert.equal(gv('negative'),'2.000');assert.equal(gv('net'),'5.000');ok();
 const cycles=(await app.inject({url:'/api/admin/finance/cycles/config'})).json();assert.ok(cycles.periods.length);assert.ok(cycles.origin<'2026-11-01');
 const cr=await app.inject({url:'/api/admin/finance/cycles/report?month=C1'});assert.equal(cr.statusCode,200,cr.body);assert.equal(cr.json().report.month,'C1');assert.ok(cr.json().report.period.floorWeeks.length<4);ok();
 assert.equal((await post('cycles/close',{month:'C1'})).statusCode,400);assert.equal((await app.inject({url:'/api/admin/finance/cycles/export?month=C1'})).rawPayload.subarray(0,2).toString(),'PK');ok();
 for(const at of ['2026-08-17T12:00:00Z','2026-08-24T12:00:00Z'])await entry(0,'-0.750','WEEKLY_DEDUCTION',at,{type:'WEEKLY_FLOOR'});
 const cycleBefore=(await db.query('SELECT COUNT(*)::text n,SUM(amount)::text balance FROM ledger_entries')).rows[0];
 const closes=await Promise.all([post('cycles/close',{month:'C1'}),post('cycles/close',{month:'C1'})]);for(const x of closes)assert.equal(x.statusCode,200,x.body);assert.equal(closes.filter(x=>!x.json().alreadyClosed).length,1);assert.equal((await db.query('SELECT COUNT(*)::int n FROM finance_cycle_snapshots')).rows[0].n,1);assert.deepEqual((await db.query('SELECT COUNT(*)::text n,SUM(amount)::text balance FROM ledger_entries')).rows[0],cycleBefore);ok();
 const closedCycle=(await app.inject({url:'/api/admin/finance/cycles/report?month=C1'})).json().report;assert.equal(closedCycle.status,'closed');assert.equal(closedCycle.period.floorWeeks.length,4);ok();
 assert.equal((await post('journal',{...journal,date:'2026-09-05',requestId:randomUUID()})).statusCode,409);ok();
 const {GROUP_LIFETIME_SQL}=await imp('group-lifetime.js');
 const groupTotals=(await db.query(GROUP_LIFETIME_SQL)).rows[0];
 assert.equal(groupTotals.net,(await db.query('SELECT SUM(amount)::numeric(20,3)::text value FROM ledger_entries')).rows[0].value);
 const {difference:subtract}=await imp('finance-core.js');assert.equal(subtract(groupTotals.positive,groupTotals.negative),groupTotals.net);
 assert.equal(BigInt(groupTotals.positive_count)+BigInt(groupTotals.negative_count)+BigInt(groupTotals.zero_count),BigInt(groupTotals.captains));
 assert.ok(Number(groupTotals.floor_charges)>=Number(groupTotals.floor_weeks));assert.ok(groupTotals.history_from);ok();
 const {groupPaymentsAndAdjustments}=await imp('group-adjustments.js');const {sum:adjustmentSum,difference:adjustmentDifference}=await imp('finance-core.js');const changesBefore=await groupPaymentsAndAdjustments(db);
 const adjust=await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,created_by_user_id) VALUES($1,50,'MANUAL_CREDIT','credit','accountant_balance_set',$2) RETURNING id",[caps[0],uid]);
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,created_by_user_id) VALUES($1,-20,'MANUAL_DEBIT','debit','accountant_balance_set',$2)",[caps[0],uid]);
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reversed_entry_id) VALUES($1,-50,'REVERSAL','debit',$2)",[caps[0],adjust.rows[0].id]);
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,created_by_user_id) VALUES($1,100,'MANUAL_CREDIT','credit','google_balance_transfer',$2)",[caps[0],uid]);
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reference_type,created_by_user_id) VALUES($1,7,'MANUAL_CREDIT','credit','challenge_bonus',$2)",[caps[0],uid]);
 const changesAfter=await groupPaymentsAndAdjustments(db);assert.equal(changesAfter.manual_added,adjustmentSum(changesBefore.manual_added,'50.000'));assert.equal(changesAfter.manual_deducted,adjustmentSum(changesBefore.manual_deducted,'20.000'));assert.equal(changesAfter.manual_net,adjustmentDifference(changesBefore.manual_net,'20.000'));assert.equal(changesAfter.imported_balance_net,adjustmentSum(changesBefore.imported_balance_net,'100.000'));ok();
 const paymentEntry=await entry(0,'-4.000','WITHDRAWAL','2026-12-05T12:00:00Z');
 for(let repeat=0;repeat<2;repeat++)await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status,created_at,reviewed_at,ledger_entry_id) VALUES($1,4,'transferred','2026-12-05','2026-12-05',$2)",[caps[0],paymentEntry]);
 const archivedSettlement=(await db.query("INSERT INTO weekly_settlements(week_start,week_end,status) VALUES('2026-07-03','2026-07-09','archived') RETURNING id")).rows[0].id;
 await db.query("INSERT INTO weekly_settlement_items(settlement_id,captain_id,net,amount_due,status,transferred_at,friday_debit_entry_id) VALUES($1,$2,4,4,'archived','2026-12-05',$3)",[archivedSettlement,caps[0],paymentEntry]);
 await db.query("INSERT INTO captain_withdrawal_requests(captain_id,amount,status,created_at,reviewed_at) VALUES($1,500,'approved','2026-12-05','2026-12-05')",[caps[0]]);
 assert.equal((await groupPaymentsAndAdjustments(db)).producer_paid_known,adjustmentSum(changesBefore.producer_paid_known,'4.000'));ok();
 await db.query("INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,reversed_entry_id) VALUES($1,4,'REVERSAL','credit',$2)",[caps[0],paymentEntry]);
 assert.equal((await groupPaymentsAndAdjustments(db)).producer_paid_known,changesBefore.producer_paid_known);ok();
 const {readFileSync}=await import('node:fs');const productionServer=readFileSync(new URL('server.js',dir),'utf8');
 const weeklyStart=productionServer.indexOf('app.get("/api/dashboard/weekly-production"'),weeklySql=productionServer.slice(weeklyStart).match(/db.query\(\x60([\s\S]*?)\x60\)/)[1].replace('NOW()','$1::timestamptz');
 const weekQuery=()=>db.query(weeklySql,['2026-12-06T12:00:00Z']).then(x=>x.rows[0]);
 const beforeWeek=await weekQuery();
 for(const [amount,type,at,reversed] of [['2.125','PRODUCTION','2026-12-03T21:00:00Z',null],['4.000','PRODUCTION','2026-12-03T20:59:59.999Z',null],['8.000','PRODUCTION','2026-12-10T21:00:00Z',null],['16.000','PRODUCTION','2026-12-05T12:00:00Z','2026-12-05T13:00:00Z'],['32.000','RECHARGE','2026-12-05T12:00:00Z',null]])await db.query('INSERT INTO ledger_entries(captain_id,amount,entry_type,direction,created_at,reversed_at) VALUES($1,$2,$3,$4,$5,$6)',[caps[0],amount,type,'credit',at,reversed]);
 const afterWeek=await weekQuery();const {sum:weeklySum}=await imp('finance-core.js');assert.equal(afterWeek.total,weeklySum(beforeWeek.total,'2.125'));assert.equal(afterWeek.week_start.slice(0,10),'2026-12-04');assert.equal(afterWeek.week_end.slice(0,10),'2026-12-11');ok();
 await app.close();console.log(JSON.stringify({repo,passed:count,postgres:'16.14',productionTouched:false}));
}finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}

});
