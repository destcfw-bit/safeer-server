import {createHash} from 'node:crypto';
import {calculatePayout, payoutWindow} from './automatic-payouts.js';
import {payoutFundingBlock, payoutFundingRows} from './payout-funding.js';

const period = '2026-12-10';
export const approvedBatch = {
  count: 24, mills: 640548,
  fingerprint: '1c91f5fe53e7f7b90e2ae919df6ff5bdcb759dabe30f46f5ef6291888b69764f',
};
const reason = 'تصحيح دفعة 10 ديسمبر: سُجّل التحويل بالخطأ قبل الدفع الفعلي.';

export async function restoreDecember10Payouts(db, now = new Date()) {
  if (payoutWindow(now).periodKey !== period) return;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '12s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('automatic-weekly-payouts'))");
    const complete = await client.query("SELECT 1 FROM payout_transfer_reopenings r JOIN automatic_payout_items i ON i.id=r.item_id WHERE i.period_key=$1 AND r.reversal_id IS NOT NULL LIMIT 1", [period]);
    if (complete.rowCount) {
      await client.query('COMMIT');
      return;
    }
    if (await payoutFundingBlock(client)) throw Error('توجد عملية مراجعة جارية');
    // Lock in the same order as the scheduler and the accountant review path.
    await client.query(`SELECT c.id FROM captains c JOIN automatic_payout_items i ON c.id=i.captain_id
      WHERE i.period_key=$1 AND i.status='transferred' ORDER BY c.id FOR UPDATE OF c`, [period]);
    const {rows} = await client.query(`SELECT i.*,c.phone,p.cutoff_at FROM automatic_payout_items i
      JOIN captains c ON c.id=i.captain_id JOIN automatic_payout_periods p USING(period_key)
      WHERE i.period_key=$1 AND i.status='transferred' ORDER BY i.captain_id FOR UPDATE OF i`, [period]);
    const mills = value => Math.round(Number(value) * 1000);
    const lines = rows.map(r => String(r.phone).replace(/\D/g,'').slice(-8) + '=' + mills(r.amount)).sort();
    const fingerprint = createHash('sha256').update(lines.join('\n')).digest('hex');
    if (rows.length !== approvedBatch.count || rows.reduce((sum,r) => sum + mills(r.amount),0) !== approvedBatch.mills || fingerprint !== approvedBatch.fingerprint) {
      throw Error('دفعة التحويل الحالية تختلف عن الدفعة المعتمدة');
    }
    for (const item of rows) {
      const ids = [item.id, item.ledger_entry_id, item.captain_id, item.amount];
      const debit = await client.query(`SELECT l.id FROM ledger_entries l WHERE l.id=$2 AND l.captain_id=$3
        AND l.amount=-$4::numeric AND l.reference_type='automatic_payout' AND l.reference_id=$1::text
        AND l.entry_type='WITHDRAWAL' AND l.direction='debit' AND l.reversed_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM ledger_entries r WHERE r.reversed_entry_id=l.id) FOR UPDATE`, ids);
      if (debit.rowCount !== 1) throw Error('القيد الأصلي غير مطابق للحوالة ' + item.id);
      await client.query(`INSERT INTO payout_transfer_reopenings
        (item_id, original_debit_id, repayment_reference, original_reviewed_at,original_reviewed_by,original_note,receipt_mime,receipt_data)
        SELECT id,ledger_entry_id,id::text||':repay:'||ledger_entry_id::text,reviewed_at,reviewed_by,note,receipt_mime,receipt_data
        FROM automatic_payout_items WHERE id=$1`, [item.id]);
      const reversal = await client.query(`INSERT INTO ledger_entries
        (captain_id,amount,entry_type,direction,reference_type,reference_id,reversed_entry_id,description,metadata)
        VALUES ($1,$2,'REVERSAL','credit','automatic_payout','void:'||$3::text,$3::bigint,$4,
          jsonb_build_object('originalEntryType','WITHDRAWAL','payoutId',$5::text,'periodKey','2026-12-10'))
        RETURNING id`, [item.captain_id,item.amount,item.ledger_entry_id,reason,item.id]);
      const reversalId = reversal.rows[0].id;
      await client.query('UPDATE payout_transfer_reopenings SET reversal_id=$2 WHERE item_id=$1', [item.id,reversalId]);

      // Validate older reservations under the current rules before publishing them.
      if (item.weekly_policy_version < 1 || item.funding_version < 2) {
        const funds = (await payoutFundingRows(client,[item.captain_id],item.cutoff_at)).get(String(item.captain_id));
        const held = (await client.query("SELECT COALESCE(sum(amount),0) held FROM automatic_payout_items WHERE captain_id=$1 AND status='reserved'",[item.captain_id])).rows[0].held;
        const eligible = calculatePayout({...funds, id:item.captain_id, status:'active',production_count:1,
          consumption_count:item.classification==='MIXED'?1:0,
          current_balance:((mills(funds.current_balance)-mills(held))/1000).toFixed(3),
          cutoff_balance:((mills(funds.cutoff_balance)-mills(held))/1000).toFixed(3)});
        if (mills(eligible.proposedAmount) < mills(item.amount)) throw Error('المستحق القديم يتجاوز صافي الأسبوع للحوالة ' + item.id);
      }
      await client.query(`UPDATE automatic_payout_items SET status='reserved',ledger_entry_id=NULL,reviewed_at=NULL,
        reviewed_by=NULL,receipt_data=NULL,receipt_mime=NULL,note=$2,weekly_policy_version=1,funding_version=2 WHERE id=$1`, [item.id,reason]);
      // A subsequent genuine payment needs its own notification. Preserve prior history.
      await client.query(`UPDATE automatic_payout_notifications SET kind='voided_transfer_dec10',body=$2,
        delivered_at=COALESCE(delivered_at,now()) WHERE item_id=$1 AND kind='transferred'`, [item.id,reason]);
      await client.query(`INSERT INTO audit_logs(action,entity_type,entity_id,details)
        VALUES ('payout.reopened','automatic_payout',$1,jsonb_build_object('periodKey',$2::text,'amount',$3::numeric,
          'captainId',$4::bigint,'originalDebitId',$5::bigint,'reversalId',$6::bigint,'reason',$7::text))`,
        [String(item.id),period,item.amount,item.captain_id,item.ledger_entry_id,reversalId,reason]);
    }
    await client.query('COMMIT');
    return {count:rows.length, amount:(approvedBatch.mills/1000).toFixed(3)};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
