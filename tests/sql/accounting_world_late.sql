-- tests/sql/accounting_world_late.sql: production's journal_entries totals checks (migration 170). The e2e adds
-- them after 599 so it shows the 599 header defect 603 fixed; scripts/check_schema_snapshot.js counts them as
-- part of the world.
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_total_debits_cents_check CHECK (total_debits_cents > 0) NOT VALID;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_totals_balance_check CHECK (total_debits_cents = total_credits_cents) NOT VALID;
