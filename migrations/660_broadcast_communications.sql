-- ===========================================================================
-- 660_broadcast_communications.sql  (Ed 2026-12-04)
-- ---------------------------------------------------------------------------
-- Broadcast Communications: finish the existing Email Blast engine
-- (email_campaigns / email_campaign_recipients, migrations 185, 193, 217) as
-- the ONE broadcast engine for email blasts, newsletters, meeting notices and
-- portal announcements. No new content table: the campaign row holds the body
-- once; recipient rows are the delivery ledger and never hold the body.
--
-- Ed's instructions (2026-12-04): staff and AI employees prepare; Ed approves
-- community-wide distribution; filter by association, section, street,
-- property, homeowner and board membership; email, portal or both; immediate
-- or scheduled; the actual recipient list with exclusions and reasons before
-- approval; delivery, failures, bounces and missing or invalid addresses
-- tracked; optional versus essential (email is never assumed to satisfy a
-- statutory notice); optional broadcasts stop during a community's wind-down;
-- lib/community/lifecycle.js is the former-client control.
--
-- Record ownership: ASSOCIATION_RECORD (correspondence sent on behalf of the
-- association, and its delivery evidence). Both tables carry community_id
-- (campaign: target_community_id; recipient: community_id).
--
-- Additive only. No existing row changes except: the old UNIQUE(campaign_id,
-- email) is replaced by a per (campaign, channel, contact, property) key so a
-- homeowner with two lots, or with no email at all, has a ledger row.
-- ===========================================================================
BEGIN;

-- 1. Grants (F1). The tables existed with no service-role grant, so every
--    Email Blast call failed. Granted now, together with the approval gate in
--    api/email_campaigns.js (Ed: never unrestricted sending).
GRANT SELECT, INSERT, UPDATE, DELETE ON email_campaigns, email_campaign_recipients TO service_role;

-- 2. email_campaigns: the broadcast.
ALTER TABLE email_campaigns
  ADD COLUMN IF NOT EXISTS channels               TEXT[] NOT NULL DEFAULT '{email}',
  ADD COLUMN IF NOT EXISTS audience_filter        JSONB  NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS notice_class           TEXT   NOT NULL DEFAULT 'optional',
  ADD COLUMN IF NOT EXISTS notice_category        TEXT,
  ADD COLUMN IF NOT EXISTS attachments            JSONB  NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS scheduled_for          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS published_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS portal_pinned          BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS portal_expires_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approval_required      BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS approval_reasons       TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS submitted_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_preview_hash TEXT,
  ADD COLUMN IF NOT EXISTS approved_by_user_id    UUID,
  ADD COLUMN IF NOT EXISTS approved_by_name       TEXT,
  -- An AI teammate the owner delegated approval to (BROADCAST_APPROVERS persona:<name>); NULL for a person.
  ADD COLUMN IF NOT EXISTS approved_by_persona    TEXT,
  ADD COLUMN IF NOT EXISTS approved_at            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approved_preview_hash  TEXT,
  ADD COLUMN IF NOT EXISTS prepared_by_persona    TEXT,
  ADD COLUMN IF NOT EXISTS created_by_user_id     UUID,
  ADD COLUMN IF NOT EXISTS reply_to_mailbox       TEXT,
  ADD COLUMN IF NOT EXISTS is_template            BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS template_name          TEXT,
  ADD COLUMN IF NOT EXISTS source_type            TEXT,
  ADD COLUMN IF NOT EXISTS source_id              UUID,
  ADD COLUMN IF NOT EXISTS objective_id           UUID,
  ADD COLUMN IF NOT EXISTS cancelled_reason       TEXT,
  ADD COLUMN IF NOT EXISTS completed_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suppressed_count       INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bounced_count          INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS complained_count       INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paper_needed_count     INTEGER NOT NULL DEFAULT 0;

-- Replace the inline CHECKs on status and scope (Postgres's automatic names
-- from migration 185).
ALTER TABLE email_campaigns DROP CONSTRAINT IF EXISTS email_campaigns_status_check;
ALTER TABLE email_campaigns DROP CONSTRAINT IF EXISTS email_campaigns_scope_check;

ALTER TABLE email_campaigns
  ADD CONSTRAINT email_campaigns_status_check CHECK (status IN (
    'draft','pending_approval','approved','scheduled','sending','sent','partial_failure','failed','cancelled')),
  ADD CONSTRAINT email_campaigns_scope_check CHECK (scope IN ('single_community','all_communities')),
  ADD CONSTRAINT email_campaigns_notice_class_check CHECK (notice_class IN ('essential_statutory','essential_association','optional')),
  ADD CONSTRAINT email_campaigns_channels_check CHECK (
    cardinality(channels) BETWEEN 1 AND 2 AND channels <@ ARRAY['email','portal']::text[]),
  ADD CONSTRAINT email_campaigns_source_type_check CHECK (source_type IS NULL OR source_type IN ('agenda','newsletter','manual','template_copy')),
  -- An approval is always of one exact preview, by exactly one named approver: a signed-in person
  -- or a delegated AI teammate (never neither, never both).
  ADD CONSTRAINT email_campaigns_approval_hash_check CHECK (approved_at IS NULL OR (approved_preview_hash IS NOT NULL
    AND ((approved_by_user_id IS NOT NULL) <> (approved_by_persona IS NOT NULL)))),
  ADD CONSTRAINT email_campaigns_approved_by_persona_check CHECK (approved_by_persona IS NULL OR approved_by_persona ~ '^[a-z][a-z_]{1,30}$');

CREATE INDEX IF NOT EXISTS idx_email_campaigns_scheduled
  ON email_campaigns (scheduled_for) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_email_campaigns_portal_feed
  ON email_campaigns (target_community_id, published_at DESC) WHERE published_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_campaigns_templates
  ON email_campaigns (management_company_id) WHERE is_template;

-- 3. email_campaign_recipients: the delivery ledger (never the body).
ALTER TABLE email_campaign_recipients
  ADD COLUMN IF NOT EXISTS property_id        UUID REFERENCES properties(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS channel            TEXT NOT NULL DEFAULT 'email',
  ADD COLUMN IF NOT EXISTS suppression_reason TEXT,
  ADD COLUMN IF NOT EXISTS needs_paper        BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS message_id         TEXT,
  ADD COLUMN IF NOT EXISTS batch_key          TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS bounced_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS bounce_type        TEXT,
  ADD COLUMN IF NOT EXISTS complained_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS portal_read_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE email_campaign_recipients ALTER COLUMN email DROP NOT NULL;

ALTER TABLE email_campaign_recipients DROP CONSTRAINT IF EXISTS email_campaign_recipients_status_check;
ALTER TABLE email_campaign_recipients DROP CONSTRAINT IF EXISTS email_campaign_recipients_recipient_role_check;
ALTER TABLE email_campaign_recipients DROP CONSTRAINT IF EXISTS email_campaign_recipients_campaign_id_email_key;

ALTER TABLE email_campaign_recipients
  ADD CONSTRAINT email_campaign_recipients_status_check CHECK (status IN (
    'queued','sending','sent','delivered','failed','bounced','complained','suppressed','skipped','published')),
  ADD CONSTRAINT email_campaign_recipients_recipient_role_check CHECK (recipient_role IS NULL OR recipient_role IN (
    'owner','resident_owner_occupied','resident_renter','resident_family','resident_other','board_member')),
  ADD CONSTRAINT email_campaign_recipients_channel_check CHECK (channel IN ('email','portal')),
  ADD CONSTRAINT email_campaign_recipients_suppression_check CHECK (suppression_reason IS NULL OR suppression_reason IN (
    'no_email','invalid_email','bounced','complained','opted_out','duplicate','excluded_lot','demo_blocked','community_not_operational'));

-- One ledger row per (campaign, channel, person, lot). A board member with no
-- roster contact is keyed by address.
CREATE UNIQUE INDEX IF NOT EXISTS uq_eml_recip_campaign_channel_person_lot
  ON email_campaign_recipients (campaign_id, channel, COALESCE(contact_id::text, lower(email), id::text), COALESCE(property_id::text, ''));
CREATE INDEX IF NOT EXISTS idx_eml_recip_resend_id ON email_campaign_recipients (resend_message_id) WHERE resend_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_eml_recip_message_id ON email_campaign_recipients (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_eml_recip_contact ON email_campaign_recipients (contact_id, created_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_eml_recip_property ON email_campaign_recipients (property_id, created_at DESC) WHERE property_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_email_campaign_recipients_updated_at ON email_campaign_recipients;
CREATE TRIGGER trg_email_campaign_recipients_updated_at
  BEFORE UPDATE ON email_campaign_recipients
  FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();

-- 4. One address-status store: a spam complaint is recorded beside bounces.
ALTER TABLE ea_email_events DROP CONSTRAINT IF EXISTS ea_email_events_kind_check;
ALTER TABLE ea_email_events ADD CONSTRAINT ea_email_events_kind_check
  CHECK (kind IN ('bounce', 'inbound', 'supersede', 'restore', 'complaint'));

-- 5. Preferences (lib/comms/preferences.js reads these; no new table).
--    Optional opt-outs never suppress an essential notice. Electronic notice
--    consent (Tex. Prop. Code 209.0042) is recorded, never assumed.
ALTER TABLE contact_preferences
  ADD COLUMN IF NOT EXISTS optional_email_opt_out_at            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS optional_email_opt_out_source        TEXT,
  ADD COLUMN IF NOT EXISTS optional_categories_opt_out          TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS electronic_notice_consent_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS electronic_notice_consent_source     TEXT,
  ADD COLUMN IF NOT EXISTS electronic_notice_consent_revoked_at TIMESTAMPTZ;

COMMIT;
