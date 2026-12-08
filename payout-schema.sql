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
CREATE TABLE IF NOT EXISTS automatic_payout_notifications (
 id BIGSERIAL PRIMARY KEY, captain_id BIGINT NOT NULL REFERENCES captains(id),
 item_id BIGINT NOT NULL REFERENCES automatic_payout_items(id), kind TEXT NOT NULL,
 body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), delivered_at TIMESTAMPTZ,
 UNIQUE(item_id,kind)
);

-- Every ledger writer takes the same captain lock. Protect reservations even in
-- legacy/manual/WhatsApp debit paths, not just the new HTTP endpoints.
CREATE OR REPLACE FUNCTION protect_automatic_payout_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap BIGINT; held NUMERIC; bal NUMERIC; delta NUMERIC;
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
 ) THEN RAISE EXCEPTION 'automatic_payout_requires_reconciliation'; END IF;
 delta := CASE WHEN TG_OP='INSERT' THEN NEW.amount WHEN TG_OP='DELETE' THEN -OLD.amount ELSE NEW.amount-OLD.amount END;
 IF delta<0 THEN
   SELECT COALESCE(SUM(amount),0) INTO held FROM automatic_payout_items WHERE captain_id=cap AND status='reserved';
   IF held>0 THEN
     SELECT COALESCE(SUM(amount),0) INTO bal FROM ledger_entries WHERE captain_id=cap;
     IF bal+delta<held THEN RAISE EXCEPTION 'automatic_payout_funds_reserved' USING ERRCODE='P0001'; END IF;
   END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS automatic_payout_balance_guard ON ledger_entries;
CREATE TRIGGER automatic_payout_balance_guard BEFORE INSERT OR UPDATE OR DELETE ON ledger_entries
 FOR EACH ROW EXECUTE FUNCTION protect_automatic_payout_balance();
