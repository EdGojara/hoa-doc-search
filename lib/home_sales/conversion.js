// ============================================================================
// lib/home_sales/conversion.js  (Ed 2026-12-02: historical conversion corrections)
// ----------------------------------------------------------------------------
// Ed: "This is a historical conversion correction. Do not generate transfer fees, prorations, accounting entries,
// welcome packets or new closing correspondence."
//
// A pending ownership transfer Reese prepares for a verified pre-conversion ownership change carries
// evidence.conversion_correction = true. The evidence is written once, by the database prepare function
// (migration 627 ownership_proposal_prepare_ai), and is part of the proposal's fingerprint, so the flag cannot be added
// or removed after it was prepared. Every path that would otherwise follow a completed transfer reads it here:
//   transfer_batch.summarize / approveOne   no proration gate, no afterTransfer, no Home Sales row
//   transfer_package.buildPackage           never in a closing package (fees, capitalization, prorations)
//   closing_completion.capitalizationStatus no capitalization fee
//   closing_sale.ensureSaleForTransfer      no sale row (nothing for closing correspondence to follow)
// The welcome packet has no transfer trigger at all (api/welcome_packets is staff-run), and stays that way.
// ============================================================================

/** PURE: is this proposal (or its evidence) a historical conversion correction? */
function isConversionCorrection(p) {
  const ev = p && (p.evidence !== undefined ? p.evidence : p);
  return !!(ev && typeof ev === 'object' && ev.conversion_correction === true);
}

const SKIP_NOTE = 'historical conversion correction: no transfer fee, proration, capitalization, accounting entry, welcome packet or closing correspondence';

module.exports = { isConversionCorrection, SKIP_NOTE };
