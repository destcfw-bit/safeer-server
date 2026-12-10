CREATE TABLE IF NOT EXISTS weekly_floor_runs (
 period_key DATE PRIMARY KEY, scheduled_at TIMESTAMPTZ NOT NULL,
 start_at TIMESTAMPTZ NOT NULL, status TEXT NOT NULL CHECK(status IN ('completed','partial')),
 eligible_count INTEGER NOT NULL DEFAULT 0, applied_count INTEGER NOT NULL DEFAULT 0,
 existing_count INTEGER NOT NULL DEFAULT 0, reversed_count INTEGER NOT NULL DEFAULT 0,
 pending_count INTEGER NOT NULL DEFAULT 0, conflict_count INTEGER NOT NULL DEFAULT 0,
 checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS weekly_floor_items (
 period_key DATE NOT NULL REFERENCES weekly_floor_runs(period_key),
 captain_id BIGINT NOT NULL REFERENCES captains(id), amount NUMERIC(12,3) NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('applied','existing','reversed','pending','conflict')),
 ledger_entry_id BIGINT REFERENCES ledger_entries(id) ON DELETE SET NULL,
 reason TEXT NOT NULL DEFAULT '', checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(period_key,captain_id)
);
