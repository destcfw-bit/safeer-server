-- Additive accounting records. No UPDATE/DELETE of operational balances or rules.
CREATE TABLE IF NOT EXISTS finance_meta (
 id boolean PRIMARY KEY DEFAULT true CHECK(id), installed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO finance_meta(id) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS finance_source_archive (
 source_table text NOT NULL, source_id text NOT NULL, payload jsonb NOT NULL,
 deleted boolean NOT NULL DEFAULT false, observed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(source_table,source_id)
);
CREATE TABLE IF NOT EXISTS finance_source_events (
 id bigserial PRIMARY KEY, source_table text NOT NULL, source_id text NOT NULL,
 operation text NOT NULL, old_payload jsonb, new_payload jsonb,
 observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_source_events_lookup ON finance_source_events(source_table,source_id,observed_at);
CREATE TABLE IF NOT EXISTS finance_months (
 month date PRIMARY KEY CHECK(extract(day from month)=1),
 snapshot jsonb NOT NULL, closed_at timestamptz NOT NULL DEFAULT now(), closed_by bigint,
 CHECK(jsonb_typeof(snapshot)='object')
);
CREATE TABLE IF NOT EXISTS finance_journal (
 id bigserial PRIMARY KEY, request_id uuid NOT NULL UNIQUE,
 effective_date date NOT NULL, debit_account text NOT NULL, credit_account text NOT NULL,
 amount numeric(16,3) NOT NULL CHECK(amount>0), category text NOT NULL,
 note text NOT NULL CHECK(char_length(note) BETWEEN 1 AND 2000),
 source_key text UNIQUE, correction_of bigint REFERENCES finance_journal(id),
 attachment bytea, attachment_mime text,
 created_by bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(debit_account<>credit_account), CHECK(octet_length(attachment)<=5242880)
);
CREATE INDEX IF NOT EXISTS finance_journal_date ON finance_journal(effective_date,id);
CREATE TABLE IF NOT EXISTS finance_audit (
 id bigserial PRIMARY KEY, user_id bigint, action text NOT NULL,
 entity_id text, details jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION finance_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Immutable financial record: post a documented correction'; END $$;
DROP TRIGGER IF EXISTS finance_months_immutable ON finance_months;
CREATE TRIGGER finance_months_immutable BEFORE UPDATE OR DELETE ON finance_months FOR EACH ROW EXECUTE FUNCTION finance_immutable();
DROP TRIGGER IF EXISTS finance_journal_immutable ON finance_journal;
CREATE TRIGGER finance_journal_immutable BEFORE UPDATE OR DELETE ON finance_journal FOR EACH ROW EXECUTE FUNCTION finance_immutable();
DROP TRIGGER IF EXISTS finance_audit_immutable ON finance_audit;
CREATE TRIGGER finance_audit_immutable BEFORE UPDATE OR DELETE ON finance_audit FOR EACH ROW EXECUTE FUNCTION finance_immutable();
CREATE OR REPLACE FUNCTION finance_capture_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p jsonb; k text;
BEGIN
 p:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 -- Deliberately omit PII, passwords, payment images and operational message content.
 IF TG_TABLE_NAME='captains' THEN
   p:=jsonb_build_object('id',p->'id','status',p->'status','created_at',p->'created_at','group_state',p->'group_state','balance_mode',p->'balance_mode');
 ELSE
   p:=p-'code'-'phone'-'name'-'password_hash'-'image_data'-'image_token'-'image_mime'-'legacy_image_url'-'reference_text'-'note'-'description'-'payout_identifier'-'cliq_alias'-'bank_name';
 END IF;
 k:=p->>'id';
 INSERT INTO finance_source_archive(source_table,source_id,payload,deleted)
 VALUES(TG_TABLE_NAME,k,p,TG_OP='DELETE')
 ON CONFLICT(source_table,source_id) DO UPDATE SET payload=excluded.payload,deleted=excluded.deleted,observed_at=now();
 INSERT INTO finance_source_events(source_table,source_id,operation,old_payload,new_payload)
 VALUES(TG_TABLE_NAME,k,TG_OP,CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN jsonb_build_object('status',to_jsonb(OLD)->'status') ELSE NULL END,p);
 RETURN NULL;
END $$;
CREATE TABLE IF NOT EXISTS finance_account_openings (
 account text PRIMARY KEY, effective_date date NOT NULL, amount numeric(16,3) NOT NULL,
 note text NOT NULL, created_by bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS finance_account_openings_immutable ON finance_account_openings;
CREATE TRIGGER finance_account_openings_immutable BEFORE UPDATE OR DELETE ON finance_account_openings FOR EACH ROW EXECUTE FUNCTION finance_immutable();
CREATE TABLE IF NOT EXISTS finance_cash_counts (
 id bigserial PRIMARY KEY, business_date date NOT NULL, amount numeric(16,3) NOT NULL,
 note text NOT NULL, created_by bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS finance_cash_counts_immutable ON finance_cash_counts;
CREATE TRIGGER finance_cash_counts_immutable BEFORE UPDATE OR DELETE ON finance_cash_counts FOR EACH ROW EXECUTE FUNCTION finance_immutable();

CREATE OR REPLACE FUNCTION finance_capture_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE finance_source_archive SET deleted=true,observed_at=now() WHERE source_table=TG_TABLE_NAME;
 INSERT INTO finance_source_events(source_table,source_id,operation,new_payload) VALUES(TG_TABLE_NAME,'*','TRUNCATE','{}'::jsonb);
 RETURN NULL;
END $$;
