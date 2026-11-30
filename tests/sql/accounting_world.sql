-- tests/sql/accounting_world.sql: the accounting tables of the e2e world, shaped like production.
-- Columns and NOT NULLs follow the live schema; CHECKs follow production (validated against
-- tests/sql/production_schema_snapshot.json by scripts/check_schema_snapshot.js). Keep it in step:
-- refresh the snapshot from the owner panel (GET /api/admin/migrations/schema-snapshot) and fix any drift here.
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE management_companies (id uuid PRIMARY KEY);
  CREATE TABLE communities (id uuid PRIMARY KEY, management_company_id uuid, name text, gl_cutover_date date, financials_active boolean);
  CREATE TABLE chart_of_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), fund_id uuid, account_number text NOT NULL, is_summary boolean NOT NULL DEFAULT false, is_active boolean NOT NULL DEFAULT true, UNIQUE (community_id, account_number));
  CREATE TABLE community_account_roles (community_id uuid NOT NULL, role text NOT NULL, account_id uuid NOT NULL REFERENCES chart_of_accounts(id), PRIMARY KEY (community_id, role));
  CREATE TABLE accounting_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, period_start date, period_end date, status text);
  CREATE TABLE journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL REFERENCES communities(id), period_id uuid, posting_date date NOT NULL, reference text NOT NULL,
    description text, source_module text NOT NULL DEFAULT 'manual', source_reference text, total_debits_cents bigint NOT NULL DEFAULT 0, total_credits_cents bigint NOT NULL DEFAULT 0,
    reverses_je_id uuid REFERENCES journal_entries(id), void_reversal_je_id uuid REFERENCES journal_entries(id), status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'voided', 'superseded')),
    voided_at timestamptz, voided_by_user_id uuid, void_reason text, posted_by_user_id uuid, posted_at timestamptz, notes text, UNIQUE (community_id, reference));
  CREATE TABLE journal_entry_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), journal_entry_id uuid NOT NULL REFERENCES journal_entries(id), line_number int NOT NULL, account_id uuid NOT NULL REFERENCES chart_of_accounts(id),
    fund_id uuid, debit_cents bigint NOT NULL DEFAULT 0, credit_cents bigint NOT NULL DEFAULT 0, memo text, property_id uuid, vendor_id uuid, bank_account_id uuid, created_at timestamptz DEFAULT now());
  CREATE TABLE properties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, trusted_account_number text);
  CREATE TABLE ownership_tenures (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, property_id uuid NOT NULL REFERENCES properties(id), kind text DEFAULT 'owner', start_date date, end_date date, vantaca_account_id text);
  CREATE TABLE property_ownerships (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid, contact_id uuid, tenure_id uuid, is_primary boolean DEFAULT true, start_date date);
  CREATE TABLE transaction_upload_batches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), management_company_id uuid NOT NULL, community_id uuid NOT NULL, period_label text NOT NULL, as_of_date date NOT NULL,
    source_format text NOT NULL DEFAULT 'csv', row_count int NOT NULL DEFAULT 0, account_count int NOT NULL DEFAULT 0, total_charges_cents bigint, total_payments_cents bigint,
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'committed', 'reverted')), uploaded_by text, committed_at timestamptz, notes text, min_transaction_date date, max_transaction_date date);
  CREATE TABLE homeowner_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_batch_id uuid NOT NULL REFERENCES transaction_upload_batches(id), source_row_index int NOT NULL, community_id uuid NOT NULL,
    vantaca_account_id text NOT NULL, property_id uuid, contact_id uuid, transaction_date date NOT NULL, description text NOT NULL, txn_type text NOT NULL DEFAULT 'charge', amount_cents bigint NOT NULL,
    running_balance_cents bigint, raw_row_jsonb jsonb, notes text, charge_category text, is_operator_override boolean NOT NULL DEFAULT false, trusted_account_number text, tenure_id uuid REFERENCES ownership_tenures(id),
    reduction_source text, reverses_txn_id uuid, UNIQUE (source_batch_id, source_row_index),
    CONSTRAINT homeowner_transactions_reduction_source_check CHECK (reduction_source IS NULL OR (reduction_source IN ('cash_payment', 'prepaid_credit', 'credit_waiver', 'correcting_adjustment') AND amount_cents < 0)));
  CREATE TABLE ar_charges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, property_id uuid NOT NULL, original_amount_cents bigint NOT NULL, balance_remaining_cents bigint NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'voided', 'written_off')), source_module text NOT NULL, posting_journal_entry_id uuid REFERENCES journal_entries(id), tenure_id uuid);
  CREATE TABLE ap_invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid NOT NULL, vendor_id uuid, total_cents bigint NOT NULL, amount_paid_cents bigint NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'awaiting_approval',
    posting_journal_entry_id uuid REFERENCES journal_entries(id), paid_at timestamptz, voided_at timestamptz, voided_reason text, invoice_date date);
  CREATE TABLE ap_invoice_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid, amount_cents bigint);
  CREATE TABLE ap_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, vendor_id uuid, amount_cents bigint, payment_date date, posting_journal_entry_id uuid, status text, voided_at timestamptz, voided_reason text,
    payment_method text CONSTRAINT ap_payments_payment_method_check CHECK (payment_method IN ('check', 'ach', 'wire', 'credit_card', 'cash', 'other')), notes text);
  CREATE TABLE vendors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
  CREATE TABLE ap_payment_applications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid, invoice_id uuid, applied_cents bigint);
  CREATE TABLE ap_invoice_approvals (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid);
  CREATE TABLE builder_accrual_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), community_id uuid, status text, batch_id uuid, posted_at timestamptz);
  CREATE TABLE builder_assessment_coverage (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), accrual_run_id uuid, status text, covered_through date, amount_cents bigint, journal_entry_id uuid, journal_entry_reference text, homeowner_txn_id uuid, property_id uuid, tenure_id uuid);
  CREATE FUNCTION builder_accrual_finish(p_run uuid, p_period_end date, p_je uuid) RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';   -- 501's, replaced by 604
  CREATE TABLE schema_migrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), filename text NOT NULL UNIQUE, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), applied_by text, duration_ms integer, error text);
  ALTER TABLE journal_entry_lines ADD CONSTRAINT jel_amounts_nonneg CHECK (debit_cents >= 0 AND credit_cents >= 0);
  ALTER TABLE journal_entry_lines ADD CONSTRAINT jel_not_both CHECK (NOT (debit_cents > 0 AND credit_cents > 0));
  ALTER TABLE journal_entry_lines ADD CONSTRAINT jel_not_zero CHECK (debit_cents > 0 OR credit_cents > 0);
  ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_module_check CHECK (source_module IN ('manual','assessment_billing','payment_intake','bank_reconciliation','vantaca_import','ar_snapshot','reserve_transfer','closing_entry','opening_entry','reversal','system','ap_invoice','certified_letter_fee','ap_billback','recognition'));
  ALTER TABLE homeowner_transactions ADD CONSTRAINT homeowner_transactions_txn_type_check CHECK (txn_type IN ('charge', 'payment', 'credit', 'adjustment', 'balance_brought_forward'));
  ALTER TABLE homeowner_transactions ADD CONSTRAINT homeowner_transactions_charge_category_check CHECK (charge_category IS NULL OR charge_category IN ('assessment', 'late_fee', 'interest', 'fine', 'attorney_fee', 'admin_fee', 'payment', 'credit', 'refund', 'adjustment', 'prior_balance', 'other', 'certified_letter', 'attorney_fee_other', 'nsf_fee', 'payment_reversal', 'chargeback'));
  ALTER TABLE homeowner_transactions ADD CONSTRAINT homeowner_transactions_reversal_shape_check CHECK (reverses_txn_id IS NULL OR (amount_cents > 0 AND charge_category IN ('payment_reversal', 'chargeback') AND reduction_source IS NULL));
  ALTER TABLE transaction_upload_batches ADD CONSTRAINT transaction_upload_batches_source_format_check CHECK (source_format IN ('csv', 'pdf', 'manual'));
  ALTER TABLE ap_invoices ADD CONSTRAINT ap_invoices_status_check CHECK (status IN ('awaiting_approval', 'approved', 'partially_paid', 'paid', 'voided', 'disputed', 'on_hold', 'conversion_review'));
