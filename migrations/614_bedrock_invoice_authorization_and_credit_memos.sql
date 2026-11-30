-- ============================================================================
-- 614_bedrock_invoice_authorization_and_credit_memos.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- Two gaps in Bedrock's own billing (Bedrock bills the associations it manages;
-- the invoices table is Bedrock's receivable, and lib/billing/post_fee_to_ap.js
-- records each Bedrock invoice in the association's payables).
--
-- 1) Owner authorization of ONE Bedrock invoice for the association's payables.
--    Until now the only path was the owner's "approved" email reply to a Tessa
--    billing-package review, which posts the whole package. This adds the scope
--    bedrock_invoice_ap_postings to the Owner Authorization Service:
--      * bedrock_invoice_ap_sha256(invoice)   what the owner sees: the invoice,
--        its amount, period and lines; recomputed at execution, so an invoice
--        that changed after the request is not posted
--      * owner_authorization_request_bedrock_invoice_ap(...)  exactly one invoice
--        per request; refuses a void, builder or zero invoice, an invoice already
--        in the association's payables, and a second open request for it
--    The executor (lib/authorization/bedrock_invoice_ap.js) posts that one
--    invoice through the SAME postBedrockInvoiceToAP the email path uses (its
--    cutoff, books-of-record, fee-commencement and duplicate checks unchanged).
--    Recording only: the payable lands awaiting approval; paying it stays the
--    separate tier-3 payment release.
--
-- 2) Bedrock credit memos. The only correction to a Bedrock invoice was a void,
--    which rewrites history (and a paid invoice cannot be voided at all).
--    bedrock_credit_memos is append-only and names the original invoice; the
--    invoice itself never changes again once it is credited (guarded below).
--    association_effect records what the credit does on the association's side:
--      linked_vendor_credit    the association ALREADY recorded this credit
--                              (ap_vendor_credits, migration 608); the memo links
--                              to it and posts nothing, so it is never credited twice
--      vendor_credit_recorded  the memo records the association's vendor credit in
--                              the same transaction (ap_vendor_credits posts nothing
--                              until it is applied to a bill through the engine)
--      none_not_in_trusted_ap  the invoice is not in the association's trustEd
--                              payables (Vantaca books or before the cutover); the
--                              database refuses this when the payable exists
--    v_bedrock_invoice_net nets each invoice by its credits for the billing views
--    and the revenue and receivable report.
--
-- Scope and invoice-event CHECKs are EXTENDED in place (the live list is read from
-- the constraint), so applying this before or after another migration that adds a
-- value never drops one. No journal entry, invoice or authorization row changes.
-- ============================================================================
BEGIN;

-- 1) owner authorization of one Bedrock invoice -------------------------------------
DO $$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'owner_authorizations'::regclass AND c.conname = 'owner_authorizations_scope_check';
  IF def IS NULL THEN RAISE EXCEPTION 'owner_authorizations_scope_check not found'; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected scope constraint shape: %', def; END IF;
  IF position('bedrock_invoice_ap_postings' IN def) = 0 THEN
    EXECUTE 'ALTER TABLE owner_authorizations DROP CONSTRAINT owner_authorizations_scope_check';
    EXECUTE format('ALTER TABLE owner_authorizations ADD CONSTRAINT owner_authorizations_scope_check CHECK (scope = ANY (ARRAY[%s, %L::text]))', list, 'bedrock_invoice_ap_postings');
  END IF;
END $$;

-- What the owner authorizes: this invoice, this amount, this period, these lines.
CREATE OR REPLACE FUNCTION bedrock_invoice_ap_sha256(p_invoice_id uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT conversion_sha256_jsonb(jsonb_build_object('id', i.id::text, 'invoice_number', i.invoice_number, 'community_id', i.community_id::text, 'invoice_type', i.invoice_type,
    'service_period_start', i.service_period_start, 'service_period_end', i.service_period_end, 'total', i.total::text,
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object('description', li.description, 'amount', li.amount::text) ORDER BY li.sort_order, li.id), '[]'::jsonb)
                FROM invoice_line_items li WHERE li.invoice_id = i.id)))
  FROM invoices i WHERE i.id = p_invoice_id;
$$;

-- The association's payable for a Bedrock invoice, if one exists (vendor = the Bedrock payee).
CREATE OR REPLACE FUNCTION bedrock_invoice_ap_bill(p_invoice_id uuid)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT a.id FROM invoices i
    JOIN ap_invoices a ON a.community_id = i.community_id AND a.vendor_invoice_number = i.invoice_number
    JOIN vendors v ON v.id = a.vendor_id AND v.management_company_id = i.management_company_id AND v.name ILIKE 'Bedrock Association Management%'
   WHERE i.id = p_invoice_id
   ORDER BY a.created_at LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION owner_authorization_request_bedrock_invoice_ap(p_subject text, p_summary text, p_invoice_id uuid, p_owner_email text, p_requested_by text, p_hours integer DEFAULT 72)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE inv invoices%ROWTYPE; items jsonb; new_id uuid; bill uuid; cents bigint;
BEGIN
  IF p_hours IS NULL OR p_hours < 1 OR p_hours > 168 THEN RAISE EXCEPTION 'an authorization request expires within 1 to 168 hours' USING ERRCODE = 'check_violation'; END IF;
  IF length(btrim(coalesce(p_owner_email, ''))) < 3 THEN RAISE EXCEPTION 'the owner email is required' USING ERRCODE = 'check_violation'; END IF;
  IF coalesce(p_subject, '') !~ '^Owner authorization [0-9A-F]{8}\M' THEN RAISE EXCEPTION 'the subject starts with "Owner authorization <CODE>"' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO inv FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bedrock invoice % not found', p_invoice_id USING ERRCODE = 'check_violation'; END IF;
  IF inv.invoice_type NOT IN ('fixed', 'activity') THEN RAISE EXCEPTION 'invoice %: only a management (fixed) or activity invoice is recorded in an association''s payables', inv.invoice_number USING ERRCODE = 'check_violation'; END IF;
  IF inv.status = 'void' THEN RAISE EXCEPTION 'invoice % is void', inv.invoice_number USING ERRCODE = 'check_violation'; END IF;
  cents := round(inv.total * 100)::bigint;
  IF cents <= 0 THEN RAISE EXCEPTION 'invoice % has no amount', inv.invoice_number USING ERRCODE = 'check_violation'; END IF;
  bill := bedrock_invoice_ap_bill(inv.id);
  IF bill IS NOT NULL THEN RAISE EXCEPTION 'invoice % is already in the association''s payables (bill %)', inv.invoice_number, bill USING ERRCODE = 'check_violation'; END IF;
  IF EXISTS (SELECT 1 FROM owner_authorizations o WHERE o.scope = 'bedrock_invoice_ap_postings' AND o.status IN ('requested', 'authorized') AND now() <= o.expires_at
             AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.items) y WHERE y->>'invoice_id' = inv.id::text)) THEN
    RAISE EXCEPTION 'an open request already covers invoice %', inv.invoice_number USING ERRCODE = 'check_violation';
  END IF;
  items := jsonb_build_array(jsonb_build_object('n', 1, 'object_type', 'bedrock_invoice', 'invoice_id', inv.id::text, 'community_id', inv.community_id::text,
    'invoice_number', inv.invoice_number, 'invoice_type', inv.invoice_type, 'service_period_start', inv.service_period_start, 'amount_cents', cents,
    'fingerprint', bedrock_invoice_ap_sha256(inv.id)));
  INSERT INTO owner_authorizations (scope, subject, summary, items, items_sha256, owner_email, requested_by, expires_at, coordinator, sensitivity_tier)
  VALUES ('bedrock_invoice_ap_postings', btrim(p_subject), p_summary, items, conversion_sha256_jsonb(items), lower(btrim(p_owner_email)), p_requested_by,
    now() + make_interval(hours => p_hours), 'ai-team:amanda', 1)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id, 'items', items, 'items_sha256', conversion_sha256_jsonb(items));
END $fn$;

REVOKE ALL ON FUNCTION bedrock_invoice_ap_sha256(uuid), bedrock_invoice_ap_bill(uuid), owner_authorization_request_bedrock_invoice_ap(text, text, uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bedrock_invoice_ap_sha256(uuid), bedrock_invoice_ap_bill(uuid), owner_authorization_request_bedrock_invoice_ap(text, text, uuid, text, text, integer) TO service_role;

-- 2) Bedrock credit memos ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bedrock_credit_memos (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  management_company_id  uuid NOT NULL REFERENCES management_companies(id) ON DELETE RESTRICT,
  community_id           uuid NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
  invoice_id             uuid NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  memo_number            text NOT NULL,
  memo_date              date NOT NULL,
  amount_cents           bigint NOT NULL CHECK (amount_cents > 0),
  reason                 text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence               jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND evidence <> '{}'::jsonb),
  association_effect     text NOT NULL CHECK (association_effect IN ('linked_vendor_credit', 'vendor_credit_recorded', 'none_not_in_trusted_ap')),
  ap_vendor_credit_id    uuid REFERENCES ap_vendor_credits(id) ON DELETE RESTRICT,
  idempotency_key        text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  actor_name             text NOT NULL CHECK (length(btrim(actor_name)) > 0),
  actor_user_id          uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bedrock_credit_memos_effect_link CHECK ((association_effect = 'none_not_in_trusted_ap') = (ap_vendor_credit_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS bedrock_credit_memos_number_unique ON bedrock_credit_memos (management_company_id, memo_number);
CREATE UNIQUE INDEX IF NOT EXISTS bedrock_credit_memos_vendor_credit_unique ON bedrock_credit_memos (ap_vendor_credit_id) WHERE ap_vendor_credit_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bedrock_credit_memos_idempotency_unique ON bedrock_credit_memos (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_bedrock_credit_memos_invoice ON bedrock_credit_memos (invoice_id);

-- Append-only, and every rule checked in the database at insert.
CREATE OR REPLACE FUNCTION bedrock_credit_memos_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE inv invoices%ROWTYPE; vc ap_vendor_credits%ROWTYPE; prior bigint; is_bedrock boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'bedrock_credit_memos is append-only: a credit memo is never edited or deleted; issue another memo instead'; END IF;
  SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id FOR UPDATE;   -- serializes memos on one invoice
  IF NOT FOUND THEN RAISE EXCEPTION 'credit memo: invoice % not found', NEW.invoice_id; END IF;
  IF inv.community_id <> NEW.community_id OR inv.management_company_id <> NEW.management_company_id THEN RAISE EXCEPTION 'credit memo: the community and company must be the invoice''s'; END IF;
  IF inv.invoice_type NOT IN ('fixed', 'activity') THEN RAISE EXCEPTION 'credit memo: invoice % is a % invoice; only management and activity invoices are credited here', inv.invoice_number, inv.invoice_type; END IF;
  IF inv.status IN ('draft', 'review', 'void') THEN RAISE EXCEPTION 'credit memo: invoice % is %; only an issued invoice is credited (correct a draft directly)', inv.invoice_number, inv.status; END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO prior FROM bedrock_credit_memos WHERE invoice_id = inv.id;
  IF prior + NEW.amount_cents > round(inv.total * 100)::bigint THEN
    RAISE EXCEPTION 'credit memo: invoice % has % cents left to credit; % cannot be credited', inv.invoice_number, round(inv.total * 100)::bigint - prior, NEW.amount_cents;
  END IF;
  IF NEW.ap_vendor_credit_id IS NOT NULL THEN
    SELECT * INTO vc FROM ap_vendor_credits WHERE id = NEW.ap_vendor_credit_id;
    IF vc.id IS NULL OR vc.community_id <> NEW.community_id THEN RAISE EXCEPTION 'credit memo: the vendor credit is not of the invoice''s association'; END IF;
    SELECT EXISTS (SELECT 1 FROM vendors v WHERE v.id = vc.vendor_id AND v.management_company_id = NEW.management_company_id AND v.name ILIKE 'Bedrock Association Management%') INTO is_bedrock;
    IF NOT is_bedrock THEN RAISE EXCEPTION 'credit memo: the vendor credit is not a credit from Bedrock'; END IF;
    IF vc.amount_cents <> NEW.amount_cents THEN RAISE EXCEPTION 'credit memo: the memo (% cents) and the association''s vendor credit (% cents) must be the same credit', NEW.amount_cents, vc.amount_cents; END IF;
    IF NEW.association_effect = 'vendor_credit_recorded' AND vc.credit_reference <> 'Bedrock credit memo ' || NEW.memo_number THEN
      RAISE EXCEPTION 'credit memo: a vendor credit recorded by the memo carries its number';
    END IF;
  ELSIF bedrock_invoice_ap_bill(inv.id) IS NOT NULL THEN
    RAISE EXCEPTION 'credit memo: invoice % is in the association''s payables; link the association''s vendor credit or record one with the memo', inv.invoice_number;
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_bedrock_credit_memos_guard ON bedrock_credit_memos;
CREATE TRIGGER trg_bedrock_credit_memos_guard BEFORE INSERT OR UPDATE OR DELETE ON bedrock_credit_memos FOR EACH ROW EXECUTE FUNCTION bedrock_credit_memos_guard();

-- A credited invoice is the issued record: its amount, lines and identity never change again,
-- and it is never voided, returned to draft or deleted. Status may still move forward (sent,
-- paid, past due, disputed) and delivery fields (sent_at, pdf_url, recipient) may still be set.
CREATE OR REPLACE FUNCTION invoices_credited_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bedrock_credit_memos WHERE invoice_id = OLD.id) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'invoice % has a credit memo and is never deleted', OLD.invoice_number; END IF;
  IF (NEW.total, NEW.subtotal, NEW.invoice_number, NEW.community_id, NEW.management_company_id, NEW.invoice_type, NEW.service_period_start, NEW.service_period_end, NEW.contract_id, NEW.invoice_date)
     IS DISTINCT FROM (OLD.total, OLD.subtotal, OLD.invoice_number, OLD.community_id, OLD.management_company_id, OLD.invoice_type, OLD.service_period_start, OLD.service_period_end, OLD.contract_id, OLD.invoice_date) THEN
    RAISE EXCEPTION 'invoice % has a credit memo: the issued invoice is never changed; issue another credit memo instead', OLD.invoice_number;
  END IF;
  IF NEW.status IN ('draft', 'review', 'void') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'invoice % has a credit memo and cannot become %', OLD.invoice_number, NEW.status;
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_invoices_credited_guard ON invoices;
CREATE TRIGGER trg_invoices_credited_guard BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION invoices_credited_guard();

CREATE OR REPLACE FUNCTION invoice_line_items_credited_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN ids := ARRAY[NEW.invoice_id];
  ELSIF TG_OP = 'UPDATE' THEN ids := ARRAY[NEW.invoice_id, OLD.invoice_id];
  ELSE ids := ARRAY[OLD.invoice_id]; END IF;
  IF EXISTS (SELECT 1 FROM bedrock_credit_memos WHERE invoice_id = ANY (ids)) THEN
    RAISE EXCEPTION 'the invoice has a credit memo: its lines are never changed; issue another credit memo instead';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_invoice_line_items_credited_guard ON invoice_line_items;
CREATE TRIGGER trg_invoice_line_items_credited_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_line_items FOR EACH ROW EXECUTE FUNCTION invoice_line_items_credited_guard();

-- The invoice's event log carries the credit too.
DO $$
DECLARE def text; list text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
   WHERE c.conrelid = 'invoice_events'::regclass AND c.conname = 'invoice_events_kind_check';
  IF def IS NULL THEN RAISE EXCEPTION 'invoice_events_kind_check not found'; END IF;
  IF position('credit_memo_issued' IN def) > 0 THEN RETURN; END IF;
  list := substring(def FROM 'ARRAY\[(.*)\]');
  IF list IS NULL THEN RAISE EXCEPTION 'unexpected invoice event constraint shape: %', def; END IF;
  EXECUTE 'ALTER TABLE invoice_events DROP CONSTRAINT invoice_events_kind_check';
  EXECUTE format('ALTER TABLE invoice_events ADD CONSTRAINT invoice_events_kind_check CHECK (kind = ANY (ARRAY[%s, %L::text]))', list, 'credit_memo_issued');
END $$;

-- Record one memo, atomically: the memo, the association's vendor credit when the memo records it,
-- and the invoice event. Idempotent on p_idempotency_key: the same key returns the memo already recorded.
--   p_link_vendor_credit_id  the association's vendor credit already recorded (posts nothing)
--   p_new_vendor_credit      { vendor_id, credit_account_id } to record the association's vendor credit
--   neither                  the invoice is not in the association's trustEd payables (refused when it is)
CREATE OR REPLACE FUNCTION bedrock_credit_memo_record(p_invoice_id uuid, p_amount_cents bigint, p_memo_date date, p_reason text, p_evidence jsonb,
  p_actor_name text, p_actor_user_id uuid, p_idempotency_key text, p_link_vendor_credit_id uuid DEFAULT NULL, p_new_vendor_credit jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE inv invoices%ROWTYPE; prior bedrock_credit_memos%ROWTYPE; n int; num text; vcid uuid; effect text; new_id uuid;
BEGIN
  IF length(btrim(coalesce(p_idempotency_key, ''))) = 0 THEN RAISE EXCEPTION 'an idempotency key is required' USING ERRCODE = 'check_violation'; END IF;
  IF p_link_vendor_credit_id IS NOT NULL AND p_new_vendor_credit IS NOT NULL THEN RAISE EXCEPTION 'link the association''s vendor credit OR record one, not both' USING ERRCODE = 'check_violation'; END IF;
  SELECT * INTO prior FROM bedrock_credit_memos WHERE idempotency_key = btrim(p_idempotency_key);
  IF FOUND THEN
    IF prior.invoice_id <> p_invoice_id OR prior.amount_cents <> p_amount_cents OR prior.ap_vendor_credit_id IS DISTINCT FROM coalesce(p_link_vendor_credit_id, prior.ap_vendor_credit_id) THEN
      RAISE EXCEPTION 'idempotency key % already recorded memo % with different terms', p_idempotency_key, prior.memo_number USING ERRCODE = 'check_violation';
    END IF;
    RETURN jsonb_build_object('id', prior.id, 'memo_number', prior.memo_number, 'amount_cents', prior.amount_cents, 'association_effect', prior.association_effect,
      'ap_vendor_credit_id', prior.ap_vendor_credit_id, 'already_recorded', true);
  END IF;
  SELECT * INTO inv FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bedrock invoice % not found', p_invoice_id USING ERRCODE = 'check_violation'; END IF;
  SELECT count(*) + 1 INTO n FROM bedrock_credit_memos WHERE invoice_id = inv.id;
  num := inv.invoice_number || '-CM' || n;
  IF p_link_vendor_credit_id IS NOT NULL THEN
    vcid := p_link_vendor_credit_id; effect := 'linked_vendor_credit';
  ELSIF p_new_vendor_credit IS NOT NULL THEN
    INSERT INTO ap_vendor_credits (community_id, vendor_id, credit_reference, credit_date, amount_cents, credit_account_id, reason, evidence, actor_name, actor_user_id)
    VALUES (inv.community_id, (p_new_vendor_credit->>'vendor_id')::uuid, 'Bedrock credit memo ' || num, p_memo_date, p_amount_cents, (p_new_vendor_credit->>'credit_account_id')::uuid,
      btrim(p_reason), coalesce(p_evidence, '{}'::jsonb) || jsonb_build_object('bedrock_credit_memo', num, 'bedrock_invoice', inv.invoice_number), btrim(p_actor_name), p_actor_user_id)
    RETURNING id INTO vcid;
    effect := 'vendor_credit_recorded';
  ELSE
    effect := 'none_not_in_trusted_ap';
  END IF;
  INSERT INTO bedrock_credit_memos (management_company_id, community_id, invoice_id, memo_number, memo_date, amount_cents, reason, evidence, association_effect, ap_vendor_credit_id,
    idempotency_key, actor_name, actor_user_id)
  VALUES (inv.management_company_id, inv.community_id, inv.id, num, p_memo_date, p_amount_cents, btrim(p_reason), p_evidence, effect, vcid,
    btrim(p_idempotency_key), btrim(p_actor_name), p_actor_user_id)
  RETURNING id INTO new_id;
  INSERT INTO invoice_events (invoice_id, kind, actor_user_id, payload)
  VALUES (inv.id, 'credit_memo_issued', p_actor_user_id, jsonb_build_object('credit_memo_id', new_id, 'memo_number', num, 'amount_cents', p_amount_cents, 'memo_date', p_memo_date,
    'association_effect', effect, 'ap_vendor_credit_id', vcid, 'actor', btrim(p_actor_name), 'reason', btrim(p_reason)));
  RETURN jsonb_build_object('id', new_id, 'memo_number', num, 'amount_cents', p_amount_cents, 'association_effect', effect, 'ap_vendor_credit_id', vcid, 'already_recorded', false);
END $fn$;

REVOKE ALL ON FUNCTION bedrock_credit_memo_record(uuid, bigint, date, text, jsonb, text, uuid, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bedrock_credit_memo_record(uuid, bigint, date, text, jsonb, text, uuid, text, uuid, jsonb) TO service_role;

-- Each Bedrock invoice net of its credit memos (billing views, revenue and receivable report).
CREATE OR REPLACE VIEW v_bedrock_invoice_net WITH (security_invoker = true) AS
SELECT i.id AS invoice_id, i.management_company_id, i.community_id, i.invoice_number, i.invoice_type, i.status,
       i.service_period_start, i.service_period_end, i.invoice_date,
       round(i.total * 100)::bigint AS total_cents,
       coalesce(m.credited_cents, 0)::bigint AS credited_cents,
       (round(i.total * 100)::bigint - coalesce(m.credited_cents, 0))::bigint AS net_cents,
       coalesce(m.memo_count, 0)::int AS credit_memo_count
  FROM invoices i
  LEFT JOIN (SELECT invoice_id, sum(amount_cents) AS credited_cents, count(*) AS memo_count FROM bedrock_credit_memos GROUP BY invoice_id) m ON m.invoice_id = i.id;

ALTER TABLE bedrock_credit_memos ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON bedrock_credit_memos TO service_role;
GRANT SELECT ON v_bedrock_invoice_net TO service_role;
REVOKE ALL ON v_bedrock_invoice_net FROM anon, authenticated;
COMMENT ON TABLE bedrock_credit_memos IS 'management_company_record: Bedrock credit memos against its own issued invoices (append-only; the invoice is never changed). association_effect says whether the association''s vendor credit was already recorded (linked, posts nothing), recorded with the memo, or not applicable. Migration 614.';

COMMIT;
