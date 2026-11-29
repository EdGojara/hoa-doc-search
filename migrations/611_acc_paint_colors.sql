-- ============================================================================
-- 611_acc_paint_colors.sql  (2026-11-29)
-- ----------------------------------------------------------------------------
-- Manufacturer paint colors as ACC evidence (lib/acc/paint_colors.js).
--
-- 1) acc_paint_colors: a cache of manufacturer color data (Behr, Sherwin-Williams,
--    Benjamin Moore, PPG, Valspar, ...), filled on first use from the
--    manufacturer's public color page (or, when the manufacturer site refuses
--    automated requests, a secondary public reference), with the source URL and
--    retrieval time on every row. One row per brand + code (or brand + name when
--    no code is known). The review reads hex, LRV, family and undertone from
--    here; lib/acc/paint_colors computes Lab, the classification and CIEDE2000.
--    Record ownership: workpaper (Bedrock reference data, not any association's
--    record; it holds no homeowner or community data, so it has no community FK).
--
-- 2) communities.acc_paint_standards: an association's measurable paint rules,
--    entered from ITS governing documents (never hard-coded): LRV range,
--    allowed / prohibited families, closeness to the existing color, approved
--    palettes, each with the citation it comes from. NULL = no measurable rules
--    on file; the reviewer applies the governing documents retrieved for the
--    review. Shape (all keys optional):
--      { "citation": "Design Guidelines Sec. 4.2", "library_document_id": "<uuid>",
--        "applies_to": ["body","trim"], "lrv_min": 20, "lrv_max": 85,
--        "families_allowed": ["white","off-white","earth tone","light neutral","neutral"],
--        "families_prohibited": ["saturated"], "max_delta_e_from_existing": 10,
--        "approved_palettes": [{ "brand": "Sherwin-Williams", "codes": ["SW7005"] }],
--        "notes": "..." }
--
-- No existing rows change.
-- ============================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS acc_paint_colors (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand        text NOT NULL,
  brand_key    text NOT NULL,
  code         text,
  code_key     text,
  name         text,
  name_key     text,
  lookup_key   text NOT NULL,                 -- code_key when known, else name_key
  hex          text NOT NULL CHECK (hex ~ '^#[0-9A-Fa-f]{6}$'),
  lrv          numeric CHECK (lrv IS NULL OR (lrv > 0 AND lrv <= 100)),
  lrv_source   text NOT NULL DEFAULT 'computed_from_hex'
               CHECK (lrv_source IN ('manufacturer', 'secondary', 'manual', 'computed_from_hex')),
  family       text,                          -- as the source names it
  description  text,
  source_url   text NOT NULL,
  source_kind  text NOT NULL CHECK (source_kind IN ('manufacturer', 'secondary', 'manual')),
  fetched_at   timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT acc_paint_colors_brand_lookup_key UNIQUE (brand_key, lookup_key)
);
CREATE INDEX IF NOT EXISTS acc_paint_colors_code_idx ON acc_paint_colors (brand_key, code_key) WHERE code_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS acc_paint_colors_name_idx ON acc_paint_colors (brand_key, name_key);

DROP TRIGGER IF EXISTS acc_paint_colors_updated_at ON acc_paint_colors;
CREATE TRIGGER acc_paint_colors_updated_at BEFORE UPDATE ON acc_paint_colors
  FOR EACH ROW EXECUTE FUNCTION trusted_set_updated_at();

GRANT SELECT, INSERT, UPDATE ON acc_paint_colors TO service_role;
GRANT SELECT ON acc_paint_colors TO authenticated;

ALTER TABLE communities ADD COLUMN IF NOT EXISTS acc_paint_standards jsonb;
COMMENT ON COLUMN communities.acc_paint_standards IS
  'Measurable ACC paint rules from this association''s governing documents (lib/acc/paint_colors.checkAgainstStandards). NULL = none on file.';

COMMIT;
