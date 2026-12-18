-- Additive migration: legacy balances, settlements and archives remain intact.
CREATE TABLE IF NOT EXISTS automatic_payout_control (
 id INTEGER PRIMARY KEY CHECK(id=1), enabled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO automatic_payout_control(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS automatic_payout_preferences (
 captain_id BIGINT PRIMARY KEY REFERENCES captains(id),
 mode TEXT NOT NULL DEFAULT 'automatic' CHECK(mode IN ('automatic','accumulate')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS automatic_payout_periods (
 period_key DATE PRIMARY KEY, start_at TIMESTAMPTZ NOT NULL, cutoff_at TIMESTAMPTZ NOT NULL,
 visible_at TIMESTAMPTZ NOT NULL, completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 snapshots JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS automatic_payout_items (
 id BIGSERIAL PRIMARY KEY, period_key DATE NOT NULL REFERENCES automatic_payout_periods(period_key),
 captain_id BIGINT NOT NULL REFERENCES captains(id),
 classification TEXT NOT NULL CHECK(classification IN ('PRODUCER','MIXED')),
 amount NUMERIC(12,3) NOT NULL CHECK(amount>=5),
 reserve_amount NUMERIC(12,3) NOT NULL CHECK(reserve_amount>=0),
 payout_identifier TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','transferred','cancelled','kept')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), reviewed_at TIMESTAMPTZ,
 reviewed_by BIGINT REFERENCES users(id), ledger_entry_id BIGINT UNIQUE REFERENCES ledger_entries(id),
 receipt_mime TEXT, receipt_data BYTEA, note TEXT NOT NULL DEFAULT '',
 UNIQUE(period_key,captain_id)
);
CREATE INDEX IF NOT EXISTS automatic_payout_reserved ON automatic_payout_items(captain_id) WHERE status='reserved';
CREATE TABLE IF NOT EXISTS payout_transfer_reopenings (
 item_id BIGINT PRIMARY KEY REFERENCES automatic_payout_items(id),
 original_debit_id BIGINT NOT NULL UNIQUE REFERENCES ledger_entries(id),
 reversal_id BIGINT UNIQUE REFERENCES ledger_entries(id),
 repayment_reference TEXT NOT NULL UNIQUE,
 original_reviewed_at TIMESTAMPTZ, original_reviewed_by BIGINT REFERENCES users(id),
 original_note TEXT, receipt_mime TEXT, receipt_data BYTEA,
 corrected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS automatic_payout_notifications (
 id BIGSERIAL PRIMARY KEY, captain_id BIGINT NOT NULL REFERENCES captains(id),
 item_id BIGINT NOT NULL REFERENCES automatic_payout_items(id), kind TEXT NOT NULL,
 body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), delivered_at TIMESTAMPTZ,
 UNIQUE(item_id,kind)
);

ALTER TABLE payout_transfer_reopenings ADD COLUMN IF NOT EXISTS policy_limit_at_reopen NUMERIC(12,3);

-- Every ledger writer takes the same captain lock. Protect reservations even in
-- legacy/manual/WhatsApp debit paths, not just the new HTTP endpoints.
CREATE OR REPLACE FUNCTION protect_automatic_payout_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap BIGINT; held NUMERIC; bal NUMERIC; delta NUMERIC; earned NUMERIC; unresolved INTEGER;
BEGIN
 cap := CASE WHEN TG_OP='DELETE' THEN OLD.captain_id ELSE NEW.captain_id END;
 PERFORM id FROM captains WHERE id=cap FOR UPDATE;
 IF TG_OP='UPDATE' AND NEW.captain_id IS DISTINCT FROM OLD.captain_id THEN
   RAISE EXCEPTION 'ledger_captain_immutable';
 END IF;
 IF TG_OP IN ('UPDATE','DELETE') AND OLD.reference_type='automatic_payout' THEN
   RAISE EXCEPTION 'automatic_payout_ledger_immutable';
 END IF;
 IF TG_OP='INSERT' AND NEW.reversed_entry_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM ledger_entries WHERE id=NEW.reversed_entry_id AND reference_type='automatic_payout'
 ) AND NOT EXISTS (
   SELECT 1 FROM payout_transfer_reopenings r
   JOIN automatic_payout_items i ON i.id=r.item_id AND i.ledger_entry_id=r.original_debit_id
   JOIN ledger_entries original ON original.id=r.original_debit_id
   WHERE r.original_debit_id=NEW.reversed_entry_id AND r.reversal_id IS NULL
    AND i.period_key=DATE '2026-12-10' AND i.status='transferred'
    AND i.captain_id=cap AND original.captain_id=cap AND NEW.amount=i.amount
    AND original.amount=-NEW.amount AND NEW.direction='credit' AND NEW.entry_type='REVERSAL'
    AND NEW.reference_type='automatic_payout' AND NEW.reference_id='void:'||original.id::text
 ) THEN RAISE EXCEPTION 'automatic_payout_requires_reconciliation'; END IF;
 delta := CASE WHEN TG_OP='INSERT' THEN NEW.amount WHEN TG_OP='DELETE' THEN -OLD.amount ELSE NEW.amount-OLD.amount END;
 IF delta<0 THEN
   SELECT COALESCE(SUM(amount),0) INTO held FROM automatic_payout_items WHERE captain_id=cap AND status='reserved';
   IF held>0 THEN
     SELECT COALESCE(SUM(amount),0) INTO bal FROM ledger_entries WHERE captain_id=cap;
     IF bal+delta<held THEN RAISE EXCEPTION 'automatic_payout_funds_reserved' USING ERRCODE='P0001'; END IF;
   END IF;
   -- Also reject an older application writer attempting to pay prepaid capital.
   IF TG_OP='INSERT' AND NEW.entry_type='WITHDRAWAL' AND NEW.reference_type='automatic_payout' THEN
     WITH RECURSIVE roots AS (
       SELECT l.id,l.captain_id,CASE WHEN l.entry_type='REVERSAL' THEN COALESCE(l.metadata->>'originalEntryType',l.entry_type) ELSE l.entry_type END kind,
         l.reference_type ref,ARRAY[l.id]::bigint[] path
       FROM ledger_entries l WHERE l.captain_id=cap AND l.reversed_entry_id IS NULL
       UNION ALL
       SELECT l.id,l.captain_id,r.kind,r.ref,r.path||l.id
       FROM ledger_entries l JOIN roots r ON l.reversed_entry_id=r.id AND l.captain_id=r.captain_id
       WHERE l.captain_id=cap AND NOT(l.id=ANY(r.path))
     ) SELECT COALESCE(SUM(l.amount),0)-GREATEST(0,COALESCE(SUM(l.amount) FILTER(WHERE r.kind='RECHARGE' OR r.ref='recharge_code'),0)),
       COUNT(*) FILTER(WHERE r.id IS NULL)::int
       INTO earned,unresolved FROM ledger_entries l LEFT JOIN roots r ON r.id=l.id WHERE l.captain_id=cap;
     IF unresolved>0 OR earned+delta<held THEN RAISE EXCEPTION 'payout_recharge_protected' USING ERRCODE='P0001'; END IF;
   END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS automatic_payout_balance_guard ON ledger_entries;
CREATE TRIGGER automatic_payout_balance_guard BEFORE INSERT OR UPDATE OR DELETE ON ledger_entries
 FOR EACH ROW EXECUTE FUNCTION protect_automatic_payout_balance();

-- Existing reservations must be checked against the earned-only funding basis.
ALTER TABLE automatic_payout_items ADD COLUMN IF NOT EXISTS funding_version INTEGER NOT NULL DEFAULT 1;

-- Producer: any positive earned excess over retained 1 JOD. Mixed minimum stays 5.
ALTER TABLE automatic_payout_items DROP CONSTRAINT IF EXISTS automatic_payout_items_amount_check;
ALTER TABLE automatic_payout_items DROP CONSTRAINT IF EXISTS automatic_payout_class_amount_check;
ALTER TABLE automatic_payout_items ADD CONSTRAINT automatic_payout_class_amount_check
 CHECK(amount>0 AND (classification='PRODUCER' OR amount>=5));

ALTER TABLE automatic_payout_items ADD COLUMN IF NOT EXISTS weekly_policy_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automatic_payout_items ADD COLUMN IF NOT EXISTS producer_policy_version INTEGER NOT NULL DEFAULT 0;
-- Defence against stale application writers: only this closed week's work can pay.
CREATE OR REPLACE FUNCTION protect_weekly_payout_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item RECORD; work NUMERIC; maximum NUMERIC; held NUMERIC; unresolved INTEGER;
BEGIN
 IF NEW.entry_type<>'WITHDRAWAL' OR NEW.reference_type IS DISTINCT FROM 'automatic_payout' THEN RETURN NEW; END IF;
 SELECT i.*,p.start_at,p.cutoff_at INTO item FROM automatic_payout_items i JOIN automatic_payout_periods p USING(period_key)
 LEFT JOIN payout_transfer_reopenings r ON r.item_id=i.id AND r.reversal_id IS NOT NULL
 WHERE COALESCE(r.repayment_reference,i.id::text)=NEW.reference_id AND i.captain_id=NEW.captain_id;
 IF NOT FOUND OR item.classification<>'PRODUCER' OR item.weekly_policy_version<1 OR item.funding_version<2 OR NEW.amount<>-item.amount
  OR NEW.created_at<item.cutoff_at OR NEW.created_at>=item.cutoff_at+INTERVAL '7 days' THEN
  RAISE EXCEPTION 'payout_weekly_period_invalid';
 END IF;
 IF item.producer_policy_version>=1 THEN
  WITH RECURSIVE roots AS (
   SELECT l.id,l.captain_id,CASE WHEN l.entry_type='REVERSAL' THEN COALESCE(l.metadata->>'originalEntryType',l.entry_type) ELSE l.entry_type END kind,
    l.reference_type ref,ARRAY[l.id]::bigint[] path
   FROM ledger_entries l WHERE l.captain_id=NEW.captain_id AND l.reversed_entry_id IS NULL
   UNION ALL
   SELECT l.id,l.captain_id,r.kind,r.ref,r.path||l.id
   FROM ledger_entries l JOIN roots r ON l.reversed_entry_id=r.id AND l.captain_id=r.captain_id WHERE NOT(l.id=ANY(r.path))
  ) SELECT COALESCE(SUM(l.amount),0)-GREATEST(0,COALESCE(SUM(l.amount) FILTER(WHERE r.kind='RECHARGE' OR r.ref='recharge_code'),0)),
   COUNT(*) FILTER(WHERE r.id IS NULL)::int INTO work,unresolved
   FROM ledger_entries l LEFT JOIN roots r ON r.id=l.id WHERE l.captain_id=NEW.captain_id;
  IF unresolved>0 THEN RAISE EXCEPTION 'payout_recharge_protected'; END IF;
  SELECT COALESCE(SUM(amount),0) INTO held FROM automatic_payout_items
   WHERE captain_id=NEW.captain_id AND status='reserved' AND id<>item.id;
  held:=held+(SELECT COALESCE(SUM(amount),0) FROM captain_withdrawal_requests
   WHERE captain_id=NEW.captain_id AND status IN ('pending','approved'));
  maximum:=GREATEST(0,work-held-1.500);
 ELSE
 WITH RECURSIVE roots AS (
  SELECT l.id,l.captain_id,l.entry_type kind,l.reference_type ref,l.created_at at,l.amount original_amount,l.metadata meta,ARRAY[l.id]::bigint[] path
  FROM ledger_entries l WHERE l.captain_id=NEW.captain_id AND l.reversed_entry_id IS NULL
  UNION ALL
  SELECT l.id,l.captain_id,r.kind,r.ref,r.at,r.original_amount,r.meta,r.path||l.id
  FROM ledger_entries l JOIN roots r ON l.reversed_entry_id=r.id AND l.captain_id=r.captain_id WHERE NOT(l.id=ANY(r.path))
 ) SELECT COALESCE(SUM(l.amount),0) INTO work FROM ledger_entries l JOIN roots r ON r.id=l.id
 WHERE l.captain_id=NEW.captain_id AND r.at>=item.start_at AND r.at<item.cutoff_at
 AND r.kind NOT IN ('RECHARGE','WITHDRAWAL','FRIDAY_SETTLEMENT') AND COALESCE(r.ref,'') NOT IN ('recharge_code','automatic_payout','friday_payment')
 AND ((r.kind IN ('PRODUCTION','CONSUMPTION') AND r.meta->>'type' IN ('PASSENGER','ORDER')) OR r.kind='WEEKLY_DEDUCTION' OR r.original_amount<0);
 maximum:=CASE WHEN item.classification='PRODUCER' THEN GREATEST(0,work-1) ELSE FLOOR(GREATEST(0,work)*700)/1000 END;
 END IF;
 IF -NEW.amount>maximum AND NOT (NEW.created_by_user_id IS NOT NULL AND item.status='transferred' AND item.reviewed_by=NEW.created_by_user_id) THEN RAISE EXCEPTION 'payout_weekly_work_protected'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS weekly_payout_source_guard ON ledger_entries;
CREATE TRIGGER weekly_payout_source_guard BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION protect_weekly_payout_source();

CREATE TABLE IF NOT EXISTS payout_share_links (
 id BIGSERIAL PRIMARY KEY,
 period_key DATE NOT NULL REFERENCES automatic_payout_periods(period_key),
 nonce TEXT NOT NULL UNIQUE,
 created_by BIGINT REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 revoked_by BIGINT REFERENCES users(id), revoked_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS payout_share_one_active_week
 ON payout_share_links(period_key) WHERE revoked_at IS NULL;


