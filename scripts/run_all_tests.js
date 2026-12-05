#!/usr/bin/env node
// ============================================================================
// run_all_tests.js  (Ed 2026-08-18)
// ----------------------------------------------------------------------------
// Runs EVERY check and reports at the end. Replaces the `a && b && c` chain
// that used to be `npm test`.
//
// THE SCAR. The chain short-circuited on the first failure. On 2026-08-18
// `test_vendor_master.js` sat at step 7 of 33 and was failing on a data
// condition (two duplicate active vendor rows). That meant the other 26 steps
// NEVER RAN, including:
//
//   test_claire_guardrails      — the limits on what Claire may say
//   test_board_access           — board portal access scoping
//   test_board_vote_token       — vote token security
//   check_owner_concentration   — the guard added after the owner-collapse
//   check_pagination            — the 1000-row truncation control
//   check_inline_scripts        — a page script that won't parse (every tab dead)
//   check_credential_claims     — CPA/assurance language in customer copy
//   check_stored_email_body     — a stored message that kept only its preview
//   test_balance_asof           — stale balances shown as current
//
// Every one of those was silently inert, and the suite still looked like it
// was "failing for a known reason." That is the worst possible state for a
// control: present, trusted, and not running. It is the same meta-scar
// CLAUDE.md already names — a rule nobody executes is decoration.
//
// This runner keeps going, so one dirty fixture can never again disable the
// checks behind it. Exit code is non-zero if ANY check failed.
//
//   npm test                 run everything
//   npm test -- --bail       stop at the first failure (old behaviour)
//   npm test -- --only=board run just the checks whose name matches
//
// PRODUCTION SAFETY (Ed 2026-12-01). A development test run never touches the
// production database. Before any check starts this runner refuses to run if
// SUPABASE_URL (or DATABASE_URL, TEST_SUPABASE_URL, ...) points at production,
// unless ALLOW_PROD_ENV_IN_TESTS=1 is set; and every child gets a scrubbed
// environment (no Supabase/Anthropic/OpenAI/Graph/... keys, nothing named
// like a secret) plus scripts/test_env_preload.js, which makes dotenv a no-op
// and refuses network calls to Supabase hosts. A test database is passed
// only as TEST_SUPABASE_URL / TEST_SUPABASE_KEY and only if it is not
// production. Read-only production checks: `npm run verify:prod`.
// See lib/testing/prod_guard.js.
// ============================================================================
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const guard = require('../lib/testing/prod_guard');

// ---- production guard: runs before anything else -------------------------------
const prodTargets = guard.productionTargets(process.env, { root: ROOT });
if (prodTargets.length && process.env.ALLOW_PROD_ENV_IN_TESTS !== '1') {
  console.error('\n  npm test refused: ' + prodTargets.join(', ') + ' points at the PRODUCTION database.');
  console.error('  Development tests must not run against production. Unset it, or use a local');
  console.error('  database via TEST_SUPABASE_URL / TEST_SUPABASE_KEY. Read-only production');
  console.error('  checks are `npm run verify:prod`. (ALLOW_PROD_ENV_IN_TESTS=1 lets the run start;');
  console.error('  the children still receive no production credentials.)\n');
  process.exit(2);
}
let CHILD_ENV;
try {
  const scrubbed = guard.childTestEnv(process.env, { root: ROOT });
  CHILD_ENV = scrubbed.env;
  if (scrubbed.removed.length) console.log(`[test guard] ${scrubbed.removed.length} secret env var(s) withheld from test processes`);
  console.log(scrubbed.testDb ? '[test guard] test database: TEST_SUPABASE_URL (non-production)'
    : '[test guard] no database credentials passed to tests; .env files are not loaded');
} catch (e) {
  console.error('\n  npm test refused: ' + e.message + '\n');
  process.exit(2);
}

// Order preserved from the original chain: cheap static checks first, then
// fixtures, then the live-data checks.
const CHECKS = [
  // Production safety first: npm test refuses a production URL, children get no secrets,
  // verify:prod is read-only (Ed 2026-12-01).
  'tests/test_prod_test_guard.js',
  // Mailbox access guard (Ed 2026-12-01): every Graph /users/{mailbox}/ URL goes through
  // lib/email/mailbox_guard.js; the static check fails the build on a bypass.
  'scripts/check_mailbox_guard.js',
  'tests/test_mailbox_guard.js',
  'tests/test_archive_read_only.js',
  'scripts/check_constraint_values.js',
  // AI decision layer — all OFFLINE/deterministic (no API): the router safety
  // gate, the ACC contract semantics, the six adjudicated ACC fixtures, the
  // shadow no-execution/failure-isolation guarantees, and the eval-of-the-
  // evaluator. These are the regression lock on "everything we learned" about
  // the ACC autonomy work (Ed/ChatGPT 2026-09-19).
  'lib/ai/selftest.js',
  'lib/ai/tasks/acc.selftest.js',
  'lib/ai/tasks/acc.fixtures.test.js',
  'lib/ai/shadow/acc_shadow.selftest.js',
  'lib/ai/shadow/acc_stability.selftest.js',
  'lib/ai/shadow/evidence_package.test.js',
  'lib/ai/shadow/evidence_conflict.test.js',
  'evals/evaluator-check.js',
  'tests/test_vantaca_extraction.js',
  'tests/test_verify_deploy.js',
  'tests/test_public_upload_limits.js',
  'tests/test_no_polling.js',
  'tests/test_onboarding_resume.js',
  'tests/test_journal_entry_runs.js',
  'tests/test_void_lineless_journal_entry.js',
  'tests/test_owner_run_authorization.js',
  'tests/test_delegated_authority.js',
  'tests/test_policy_fee_corrections.js',
  'tests/test_owner_instruction_recorder.js',
  'tests/test_team_run_now.js',
  'tests/test_initiate_external.js',
  'tests/test_kat_authority_expansion.js',
  'tests/test_tessa_kat_handoff.js',
  'tests/test_error_correction_not_waiver.js',
  'tests/test_billing_excludes_held_letters.js',
  'tests/test_account_2300_rec.js',
  'tests/test_retrieval_regression.js',
  'tests/test_fact_fastpath.js',
  'tests/test_completion_thanks.js',
  'tests/test_builder_letter_validate.js',
  'tests/test_builder_arc_review.js',
  'tests/test_staff_gate_post_only.js',
  'tests/test_portal_gate_allowlist.js',
  'tests/test_portal_request_link_hold.js',
  // A grant is history, not ownership: a former owner is refused on every owner route (Ed 2026-12-01).
  'tests/test_former_owner_portal_access.js',
  'tests/test_portal_board_lot_hold.js',         // a board account's homeowner lots honor the hold on every path; board-only access unaffected
  'tests/test_portal_access_request.js', // first-time registration: no association list, unique lot by account + address, code to the phone on file, no enumeration, owner-of-record grants, launch hold; portal.bedrocktx.com redirect
  'tests/test_portal_launch_hold.js',            // the public launch hold on every invitation / sign-in-link path; owner-only release
  'tests/test_portal_multi_lot_access.js',       // second+ lots need a verified identity link; unverified lots inert, nothing changed
  'tests/test_portal_upcoming_assessment.js',    // upcoming assessment line, separate from the balance, never posted
  'tests/test_portal_balance_summary.js',        // account summary at the top: current / upcoming / in process / total, verified as-of
  'tests/test_portal_account.js',          // My Account & Payments: scoping, fail-closed, instructions, running balance = balance
  'tests/test_arc_completeness_portal.js',
  // Violation letters: the stage on the mail record, certified-mail guards,
  // mail states and audited reductions (Ed 2026-10-23).
  'tests/test_stale_letter_guard.js',
  'tests/test_delivery_receipts_access.js',
  'tests/test_letter_mail_states.js',
  'tests/test_advance_audit.js',
  // Homeowner 360 writes use the employee's own sign-in, never the shared cookie (Ed 2026-10-24).
  'tests/test_h360_staff_auth.js',
  'tests/test_h360_per_property.js',       // Homeowner 360 per property (2026-12-01): each lot its own account, no combined balance, per-lot recap + teammate lookups
  // Permanent audit trail, closure outcomes, legacy priors never auto-count (Ed 2026-10-24, migration 545).
  'tests/test_audit_closures.js',
  'tests/test_courtesy2_reminder.js',
  'tests/test_advance_letter_workflow.js',
  'tests/test_mailing_evidence.js',
  // Fines: Ed-only approval, board schedule required, posting closed until
  // notice + hearing are recorded, automation never fines (Ed 2026-10-24).
  'tests/test_fine_safeguards.js',
  'tests/test_forecast_engine.js',
  'tests/test_budget_four_columns.js',
  'tests/test_check_receipts.js',
  'tests/test_receipt_bankruptcy_hold.js',
  'tests/test_recognition_balance_per_account.js',
  'tests/test_collection_notices.js',
  'tests/test_lockbox_scanline.js',
  'tests/test_newfirst_payor_file.js',
  'tests/test_owner_display_name.js',
  'tests/test_owner_name_parse.js',        // the one Vantaca owner-name parser + every importer that uses it
  'tests/test_homeowner_descriptions.js',   // homeowner-facing ledger labels (display only), statement + portal
  'tests/test_scheduler_backoff_lease.js', // failure backoff, default single-runner lease, Kat blockers as open work (Ed 2026-12-02)
  'tests/test_chamber_poll.js',
  'tests/test_portal_chamber_access.js', // homeowners see open meetings only, never a room link, even by direct API (Ed 2026-12-02)          // portal chamber polling: stop on 401, backoff, meeting window, hidden tab (Ed 2026-12-02)
  'tests/test_run_provenance.js',        // every accounting run names who prepared it; Kat prepares missed-month interest (Ed 2026-12-01)
  'tests/test_annual_statement_run.js',     // annual statement: announcement from validated JSON, coupon text, preview watermark, final gates
  'tests/test_statement_hold_review.js',
  'tests/test_assessment_readiness.js',
  'tests/test_local_statement_render.js',
  'tests/test_statement_prep_request.js',
  'tests/test_county_deed.js',
  'tests/test_reese_work_tools.js',
  'tests/test_kat_check_receipt_lookup.js',
  'tests/test_reese_backlog.js',
  'tests/test_reese_self_start.js',
  'tests/test_reese_needs_reply.js',
  'tests/test_reese_revoke_access.js',
  'tests/test_reese_historical_correction.js',
  'tests/test_reese_follow_through.js',
  'tests/test_reese_conversion_transfer.js',
  'tests/test_reese_post_correction.js',
  'tests/test_reese_draft_grounding.js',
  'tests/test_statement_hold_requirements_db.js', // release requirements, reclassify, evidence release in real Postgres (PGlite), migrations 629/636/637/638   // hold release needs evidence; owner approval for restricted holds; Amanda's review (Ed 2026-12-01)
  'tests/test_statement_runs.js',          // statement runs in trustEd: holds, cutoff, owner-only approval, release after approval (Ed 2026-12-01)
  'tests/test_statement_batches.js',       // statement batches: lots selected per batch, issued once, batch-scoped cutoff gate, printed then mailed (Ed 2026-12-04)
  'tests/test_statement_batches_db.js',    // statement batches in real Postgres (PGlite): migrations 629 + 653 (Ed 2026-12-04)
  'tests/test_statement_run_records.js',   // the permanent per-lot record + rules copy of a statement run (Ed 2026-12-04)
  'tests/test_community_archived.js',
  'tests/test_legal_review_suggest.js',
  'tests/test_legal_review_data.js',
  'tests/test_legal_pdf_matters.js',
  'tests/test_legal_review_triage.js',
  'tests/test_recognition_schedule.js',
  'tests/test_forward_note_voice.js',
  'tests/test_persona_knows_team.js',
  'tests/test_vendor_master.js',
  'tests/test_forward_hygiene.js',
  'tests/test_payment_dedup.js',
  'tests/test_payment_effective_date.js',
  'tests/test_mud_period_dedup.js',
  'tests/test_ap_intake_date_and_near_dup.js',
  'tests/test_community_jurisdiction.js',
  'tests/test_board_package_registry.js',
  'tests/test_bill_classifier.js',
  'tests/test_ap_restatement.js',
  'tests/test_interfund.js',
  'tests/test_vendor_address.js',
  'tests/test_lunch.js',
  'tests/test_property_resolution.js',
  'tests/test_updated_at_triggers.js',
  'tests/test_je_status.js',
  'tests/test_homeowner_ledger_path.js',
  'tests/test_ap_as_of.js',
  'tests/test_ap_cutover.js',
  'tests/test_posted_je_immutable.js',
  'tests/test_home_sales_balance.js',
  'tests/test_home_sales_property_match.js',
  'tests/test_ownership_transfer_single_path.js',
  'tests/test_home_sales_closing_checks.js',
  'tests/test_closing_payoff_receipt.js',
  'tests/test_graph_send_errors.js',
  'tests/test_budget_phase0.js',
  'tests/test_report_categories.js',
  'tests/test_budget_monthly_plan.js',
  'tests/test_statement_periods.js',
  'tests/test_living_budget_prior_year.js',
  'tests/test_statement_package.js',
  'tests/test_bva_print.js',
  'tests/test_statement_presentation.js',
  'tests/test_bs_one_row_one_page.js',
  'tests/test_monthly_interest.js',
  'tests/test_interest_cutoff_period_guard.js',
  'tests/test_interest_effective_dates.js',
  'tests/test_interest_corrections.js',
  'tests/test_duplicate_owner_aware.js',
  'tests/test_owner_chat_chain_skew.js',   // owner_chat chain allows mid-turn delivery skew (2026-11-28)
  'tests/test_owner_chat_compaction.js',   // owner_chat chain across Claude Code compaction (2026-12-01)
  'tests/test_owner_chat_save.js',         // save on the owner's verified chat instruction: drafts + owner-approved config only; final acts refused
  'tests/test_stripe_connect_onboarding.js', // Set up online payments: stale sandbox ids audited+replaced, prefill from records, owner-chat entry point
  'tests/sql/597_channel_independent_authorization_e2e.mjs',   // possible-duplicate check is owner-aware (2026-11-28)
  'tests/sql/599_subledger_control_accounts_e2e.mjs',           // control accounts: registry, engine, observe -> enforce (2026-11-28)
  'tests/sql/606_607_rec_links_e2e.mjs',                       // opening-item links (606) and attached recognition postings (607), through the tool (2026-11-29)
  'tests/sql/616_cutoff_release_e2e.mjs',                       // a one-month cutoff deferral's release attaches as its recognition (616), through the tool (2026-11-29)
  'tests/sql/627_reese_pending_transfers_e2e.mjs',              // Reese prepares pending transfers (617 + 627, 625 superseded); a person approves, in app or verified chat (2026-12-01)
  'tests/sql/626_owner_of_record_corrections_e2e.mjs',            // owner-of-record corrections: propose, owner authorization, apply, invariants (2026-12-01)
  'tests/sql/628_interest_policy_rows_e2e.mjs',                  // 628 interest policy rows through the apply tool: net +2 rows (2 inserts, 2 updates in place) (2026-12-01)
  'tests/sql/630_owner_of_record_correction_sets_e2e.mjs',          // owner-of-record correction sets: a swap applied atomically under one owner authorization (2026-12-01)
  'tests/sql/635_owner_of_record_proposal_provenance_e2e.mjs',      // owner-of-record proposals record who prepared them (claude_code_* never as a teammate) (2026-12-01)
  'tests/sql/632_qr_interest_ten_percent_e2e.mjs',               // 632 Quail Ridge interest 12% -> 10% through the apply tool: net 0 rows, other rows unchanged (2026-12-01)
  'tests/sql/633_assessment_due_date_rules_e2e.mjs',             // 633 assessment due-date rules (Canyon Gate per section) through the apply tool; the resolver (2026-12-01)
  'tests/test_interest_catchup.js',
  'tests/test_interest_posting_pause.js',
  'tests/test_interest_unidentified_receipts.js',
  'tests/test_interest_account_isolation.js',
  'tests/test_cutoff_legal_isolation.js',
  'tests/test_cutoff_read_latest.js',
  'tests/test_receipt_source_normalize.js',
  'tests/test_interest_reversal_class.js',
  'tests/test_receipt_accounts_scope.js',
  'tests/test_assessment_due_date_consumers.js',
  'tests/test_autopay_open_payable.js',
  'tests/test_vendor_payment_paid_in_payables.js',
  'tests/test_shared_inbox_and_accounting_bills.js',
  'tests/test_ap_accrual_at_intake.js',
  'tests/test_ap_line_detail_gap.js',        // no or unreconciled line items: flagged for review, not lumped to one account
  'tests/test_kat_event_driven.js',
  'tests/test_bank_monthly_rec.js',
  'tests/test_bank_rec_correction_pairs.js',
  'tests/test_bank_error_carry.js',
  'tests/test_bank_rec_receipts.js',
  'tests/test_bank_rec_propay_channel.js',
  'tests/test_bank_rec_propay_grouping.js',  // one ProPay transfer = several owner receipts (2026-11-29)
  'tests/test_bank_rec_standing.js',
  'tests/test_bank_rec_completion_standard.js',
  'tests/test_bank_rec_payout_named_date.js',
  'tests/test_bank_rec_prior_copy.js',
  'tests/test_bank_statement_versions.js',
  'tests/test_kat_statement_intake.js',
  'tests/test_payment_file_intake.js',
  'tests/test_stage_c3_crosswalk.js',
  'tests/test_remittance_accounts.js',
  'tests/test_bank_statement_tie.js',
  'tests/test_bank_rec_workpaper.js',
  'tests/test_bank_rec_suspense_transfer.js',
  'tests/test_crossfund_transfer_presentation.js',
  'tests/test_bank_rec_combined_match.js',
  'tests/test_cutoff_bs_presentation.js',
  'tests/test_positive_pay_notice.js',
  'tests/test_positive_pay_watch.js',
  'tests/test_graph_push_desks.js',
  'tests/test_agent_browser_guard.js',
  'tests/test_agent_browser_auth.js',
  'tests/test_home_dashboard_script.js',
  'tests/test_agent_desk.js',
  'tests/test_positive_pay.js',
  'tests/test_positive_pay_submissions.js',
  'tests/test_ap_association_resolution.js',
  'tests/test_former_client_filters.js',
  // Former clients: every operational path checks lifecycle (was written but never registered here).
  'tests/test_former_client_everywhere.js',
  // Broadcasts (Ed 2026-12-04, migration 660): recipients, exclusions, approval, sanitizer, webhook.
  'tests/test_broadcast_policy.js',
  'tests/test_broadcast_controls.js',
  'tests/test_bank_correspondence.js',
  'tests/test_vigilance.js',
  'tests/test_reply_engine.js',
  'tests/test_working_forecast.js',
  'tests/test_budget_line_basis.js',
  'tests/test_contract_review.js',
  'tests/test_folder_ingest.js',
  'tests/test_reclassifications.js',
  'tests/test_board_report.js',
  'tests/test_reserve_plan.js',
  'tests/test_mission_control_graph.js',
  'tests/test_mission_control.js',
  'tests/test_mission_control_search.js',
  'tests/test_mission_control_conversion.js',
  'tests/test_conversion_prior_owner_ended_tenure.js',
  'tests/test_conversion_revert_committed.js',
  'tests/test_board_budget_funds.js',
  'tests/test_board_reporting.js',
  'tests/test_reply_recipient.js',
  'tests/test_reply_learning.js',
  'tests/test_acc_application_matching.js',
  'tests/test_recurrence_escalation.js',
  'tests/test_route_specialist.js',
  'tests/test_board_access.js',
  'tests/test_board_motions.js',
  'tests/test_board_vote_token.js',
  'tests/test_board_vote_reply.js',
  'tests/test_statement_lines.js',
  'tests/test_gl_concept.js',
  'tests/test_letter_batch.js',
  'tests/test_bd_card.js',
  'tests/test_claire_guardrails.js',
  // Phone homeowner security boundary (Ed 2026-11-27): private records are
  // closed on the phone until a real verification step exists. Offline.
  'tests/test_phone_private_records_gate.js',
  // Claire + Amanda on the telephone (Ed 2026-11-27): code to the number on file, principals, agents. Offline.
  'tests/test_phone_agents.js',
  'tests/test_amanda_guardrails.js',
  'tests/test_amanda_audience.js',
  'tests/test_amanda_disposition.js',
  'tests/test_persona_configs.js',
  'tests/test_operator_actions.js',
  'tests/test_legal_threat_detect.js',
  'tests/test_shadow.js',
  'tests/test_objectives.js',
  'tests/test_reconcile.js',
  'tests/test_bedrock_ops.js',
  'tests/test_legal_billback.js',
  'tests/test_legal_evidence_store.js',
  'tests/test_legal_treatment.js',
  'tests/test_ledger_line.js',
  'tests/test_reply_send_safeguards.js',
  'tests/test_reply_inline_images.js',
  'tests/test_ai_signature_everywhere.js',
  'tests/test_accounting_ownership.js',
  'tests/test_legal_team.js',
  'tests/test_legal_team_e2e.js',
  'tests/test_objective_constraints.js',
  'tests/test_legal_ai_operator.js',
  'tests/test_early_prepay.js',
  'tests/test_opening_ap_guard.js',
  'tests/test_tessa_schedule.js',
  'tests/test_insurance_compare.js',
  'tests/test_insurance_renewal.js',
  'tests/test_insurance_rfp_validate.js',
  'tests/test_insurance_rfp_render.js',
  'tests/test_amanda_insurance_rfp.js',
  'tests/test_nda.js',
  'tests/test_prepaid_amortization.js',
  'tests/test_billing_arc_dedupe.js',
  'tests/test_billing_worksheet_drafts.js',
  'tests/test_team_roster.js',
  'tests/test_claire_scope.js',
  'tests/test_claire_voice_ws_auth.js',   // Claire voice sockets: staff-only Live, signed-in STT (2026-12-01 containment)
  'tests/test_claire_homeowner_scope.js',  // Portal Claire locked to the homeowner's own lots + association, every persona; staff keep portfolio (2026-12-01)
  'scripts/check_owner_concentration.js',
  'scripts/check_pagination.js',
  'scripts/check_posted_lines_immutable.js',
  'scripts/check_inline_scripts.js',
  // lib/onboarding stays source- and community-agnostic (no UUID literals; no community names in code).
  'scripts/check_onboarding_community_agnostic.js',
  'scripts/check_credential_claims.js',
  'scripts/check_stored_email_body.js',
  'scripts/check_retrieval_truncation.js',
  'scripts/check_source_bytes.js',
  'scripts/check_requires_tracked.js',
  'scripts/check_micr_pitch.js',
  'tests/test_check_renderer.js',
  'tests/test_check_reprint.js',
  'tests/test_check_remittance_layout.js',
  'tests/test_contact_mining.js',
  'tests/test_persona_routing.js',
  'tests/test_welcome_mailbox.js',
  'tests/test_website_inquiry.js',
  'tests/test_pull_welcome.js',
  'tests/test_tessa_delegation.js',
  'tests/test_tessa_rls.js',
  'tests/test_tessa_threaded_reply.js',
  'tests/test_signature_identity.js',
  'tests/test_email_body_links.js',
  'tests/test_signature_headshot_size.js',
  'tests/test_forward_signature.js',
  'tests/test_self_help_config.js',
  'tests/test_amanda_email_console.js',
  'tests/test_amanda_inbox.js',
  'tests/test_reply_judgment.js',
  'tests/test_amanda_emma_handoff.js',
  'tests/test_tessa_mailbox_fallback.js',
  'tests/test_reply_includes_history.js',
  'tests/test_tessa_voice.js',
  'tests/test_tessa_interview.js',
  'tests/test_tessa_calendar_intent.js',
  'tests/test_tessa_confirm_intent.js',
  'tests/test_tessa_bounced_address.js',
  'tests/test_transfer_proration.js',
  'tests/test_transfer_package.js',
  'tests/test_transfer_batch.js',                                // batch approval of pending transfers + Reese prepares (625, 2026-12-01)
  'tests/test_owner_of_record_flow.js',   // owner-of-record corrections: owner approval executes at once; proposals state who prepared them (2026-12-01)
  'tests/test_transfer_sale_sync.js',
  'tests/test_resale_closing_package.js',
  'tests/test_closing_completion.js',
  'tests/test_check_allocations.js',
  'tests/test_legal_reversals.js',
  'tests/test_amanda_internal_replies.js',
  'tests/test_routine_correspondence.js',
  'tests/test_portal_intake.js',
  'tests/test_portal_files.js',
  'tests/test_claire_email.js',
  'tests/test_demo_email_test_exception.js',
  'tests/test_messaging_release.js',
  'tests/test_comms_threads.js',
  'tests/test_draft_unread_attachments.js',
  'tests/test_portal_responder.js',
  'tests/test_disclosure_discipline.js',
  'tests/test_report_delivery.js',
  'tests/test_completion_claims.js',
  'tests/test_closing_statement.js',
  'tests/test_closing_packets.js',
  'tests/test_builder_ownership.js',
  'tests/test_builder_positions.js',
  'tests/test_builder_accrual.js',
  'tests/test_tessa_request.js',
  'tests/test_tessa_identity.js',
  'tests/test_tessa_groups.js',
  'tests/test_tessa_reply_recipients.js',
  'tests/test_tessa_board_command.js',
  'tests/test_presentation_mode.js',
  'tests/test_checkout_preview_gate.js',
  'tests/test_attachment_names_intent.js',
  'tests/test_paige_doc_review.js',
  'tests/test_meetings_step1.js',          // Meeting Recorder Step 1: completeness/gap verification + upload key (offline)
  'tests/test_draft_attachments.js',
  'tests/test_ap_attach_document.js',
  'tests/test_community_lifecycle.js',
  'tests/test_bedrock_pay.js',
  'tests/test_refund_routing.js',
  'tests/test_autopay.js',
  'tests/test_paige_annual_meeting.js',
  'tests/test_balance_asof.js',
  'tests/test_amanda_review.js',
  'tests/test_staff_directives.js',
  'tests/test_presentation_parity.js',
  'tests/test_proposal_boundary.js',
  'tests/test_community_boundary.js',
  'tests/test_dependency_count.js',
  'tests/test_lma_board_access.js',
  'tests/test_lma_asset_accounting.js',
  'scripts/check_mgmt_id.js',
  'tests/test_character_registry.js',
  'tests/test_identity_drift.js',           // identity drift: headshot, photos, avatar from replaced face, voice catalog, website portraits
  'tests/test_character_approval.js',
  'tests/test_character_production.js',
  'tests/test_voices_routes.js',          // /api/voices/tts-sample is not captured by the /:persona picker route   // the Canon governs renders: one approved look, approved ElevenLabs voice, no fallbacks
  'tests/test_payment_foundation.js',
  'tests/test_autopay_intent.js',         // autopay on the one-time path: platform enrollment, off-session destination charge, notice fee+total, switch, in-flight
  'tests/test_autopay_compliance.js',     // AutoPay terms: schedule, 10-day notice, 3 business days, Nacha retries, 21-day changed terms, staff cancellation, ownership, emails
  'tests/test_payment_fees_v2.js',       // per-method fee schedule: percent + fixed, min/max, debit vs credit, legacy read, disclosure, owner preview
  'tests/test_payment_method_switch.js', // per-method on/off (cards fail-closed), disclosures, apply-to-all associations
  'tests/test_payment_terms.js',         // versioned Payment Terms: fail-closed, acceptance + fee snapshot, append-only (mig 647)
  'tests/test_partial_payments.js',      // partial online payments: under the balance, $1.00 floor, fee on the amount paid
  'tests/test_refund_fee_retention.js',  // refunds: homeowner request keeps the fee; our error / duplicate refund it (Terms 4.7)
  'tests/test_refund_owner_only.js',     // refund execution is owner-only (same check as the fee schedule save)
  'tests/test_payment_quote.js',          // funding-aware fees: credit-only surcharge cap, server-side confirm, PI webhook settlement
  'tests/test_portal_pay_access.js',      // one pay permission check: owner pays, manager/staff view previews (setup only), friendly messages
  'tests/test_homeowner_pay_paths.js',    // every homeowner pay entry (home, balance page, pay link) -> /portal/pay; fee only from the schedule, fail-closed; fee never on the ledger
  'tests/test_payments_go_live.js', // per-association go-live gates (Online Payments, readiness report); ACH preselected; payments switch refuses when payments cannot post to the books
  'tests/test_stripe_live_activation.js', // live activation: stored account must exist in this Stripe mode (E1); owner's $1 live verification + auto-refund (E2)
  'tests/test_payout_bank_check.js',      // Online payments: Stripe payout bank last 4 = operating account, charges/payouts enabled (read-only)
  'tests/test_payment_receipts.js',       // receipt + ACH submitted email once per payment: confirmation number, replay/concurrency, refunds/disputes never send
  'tests/test_stripe_payout_rec.js',      // Stripe payout staging, one-deposit match proposed (never posted), 1090 month-end tie-out
  'tests/test_portal_financials_fail_closed.js',
  'tests/test_portal_launch.js',
  'tests/test_homeowner_portal_comms.js',
  'tests/test_portal_invite_roster.js',
  'tests/test_portal_adoption_counts.js',
  'tests/test_portal_silent_create_authorization.js',   // OAS silent account creation: hash/status refusals, no email or link, idempotent
  'tests/sql/469_payment_rehearsal.mjs',
  'tests/test_migrations_superseded.js',   // Superseded migrations are never pending or applied (2026-11-28)
  'tests/sql/469_apply_one_e2e.mjs',
  'tests/sql/631_apply_one_e2e.mjs',
  'tests/sql/640_apply_one_e2e.mjs',
  'tests/sql/653_apply_one_e2e.mjs',
  'tests/sql/654_apply_one_e2e.mjs',
  'tests/sql/473_apply_one_e2e.mjs',
  'tests/sql/474_apply_one_e2e.mjs',
  'tests/sql/475_apply_one_e2e.mjs',
  'tests/test_recover_historical_letters.js',
  'tests/sql/476_apply_one_e2e.mjs',
  'tests/sql/477_apply_one_e2e.mjs',
  'tests/sql/478_apply_one_e2e.mjs',
  'tests/sql/479_apply_one_e2e.mjs',
  'tests/sql/480_apply_one_e2e.mjs',
  'tests/sql/576_acc_revised_e2e.mjs',
  'tests/sql/481_apply_one_e2e.mjs',
  'tests/sql/482_apply_one_e2e.mjs',
  'tests/sql/483_apply_one_e2e.mjs',
  'tests/sql/484_apply_one_e2e.mjs',
  'tests/sql/485_apply_one_e2e.mjs',
  'tests/sql/486_apply_one_e2e.mjs',
  'tests/sql/487_community_canonical_e2e.mjs',
  'tests/sql/488_apply_one_e2e.mjs',
  'tests/sql/onboarding_operator_e2e.mjs',
  'tests/sql/onboarding_preflight_e2e.mjs',
  'tests/sql/onboarding_bridge_refresh_e2e.mjs',
  'tests/sql/onboarding_execute_e2e.mjs',
  'tests/sql/onboarding_execute_straddle_e2e.mjs',
  'tests/sql/499_apply_one_e2e.mjs',
  'tests/sql/500_transfer_proration_e2e.mjs',
  'tests/sql/501_conversion_builder_e2e.mjs',
  'tests/sql/535_conversion_primitives_e2e.mjs',
  'tests/sql/502_month_end_close_e2e.mjs',
  'tests/sql/505_balance_sheet_categories_e2e.mjs',
  'tests/sql/506_working_forecasts_e2e.mjs',
  'tests/sql/onboarding_service_e2e.mjs',
  'tests/sql/489_apply_one_e2e.mjs',
  'tests/sql/491_apply_one_e2e.mjs',
  'tests/sql/514_apply_one_e2e.mjs',
  'tests/sql/515_apply_one_e2e.mjs',
  'tests/sql/516_apply_one_e2e.mjs',
  'tests/sql/517_close_policy_e2e.mjs',
  'tests/sql/518_apply_one_e2e.mjs',
  'tests/sql/540_apply_one_e2e.mjs',
  'tests/sql/542_apply_one_e2e.mjs',
  'tests/sql/540_541_decision_authority_e2e.mjs',
  'tests/sql/569_acc_routine_annie_e2e.mjs',
  'tests/sql/547_time_attendance_e2e.mjs',
  'tests/test_time_attendance_hours.js',
  'tests/test_time_attendance_api.js',
  'tests/sql/548_user_profiles_lockdown_e2e.mjs',
  'tests/sql/549_mailing_address_e2e.mjs',
  'tests/sql/643_teammate_contact_details_e2e.mjs',
  'tests/sql/644_retire_withdrawn_owner_of_record_requests_e2e.mjs',
  'tests/sql/645_disbursement_release_and_hold_e2e.mjs',
  'tests/sql/550_vault_documents_e2e.mjs',
  'tests/sql/553_ownership_start_dates_e2e.mjs',
  'tests/test_vault_documents.js',
  'tests/test_mailing_address_resolver.js',
  'tests/test_user_profiles_lockdown.js',
  'tests/sql/519_apply_one_e2e.mjs',
  'tests/sql/520_apply_one_e2e.mjs',
  'tests/sql/521_apply_one_e2e.mjs',
  'tests/sql/522_apply_one_e2e.mjs',
  'tests/sql/523_apply_one_e2e.mjs',
  'tests/sql/524_apply_one_e2e.mjs',
  'tests/sql/525_apply_one_e2e.mjs',
  'tests/sql/526_apply_one_e2e.mjs',
  'tests/sql/527_apply_one_e2e.mjs',
  'tests/sql/584_apply_one_e2e.mjs',
  'tests/sql/596_delegated_authority_e2e.mjs',
  'tests/sql/529_apply_one_e2e.mjs',
  'tests/sql/529_guards_combined_e2e.mjs',
  'tests/test_ai_router.js',
  'tests/test_check_register_grouping.js',
  'scripts/check_model_ids.js',
  'scripts/check_migration_immutability.js',
  'scripts/check_migration_checks.js',
  'tests/sql/apply_one_rehearsal.mjs',
  'tests/test_apply_one_snapshot.js',   // the apply runs in one REPEATABLE READ snapshot (630 attempt 3726d48a, 2026-12-01)
  'tests/test_tb_drilldown.js',
  'tests/sql/tb_drilldown_rehearsal.mjs',
  'tests/test_je_transaction_summary.js',
  'tests/test_mail_queue_bundle_print.js',
  'tests/test_mail_manifest_envelopes.js',
  'tests/test_operator_briefing.js',
  'tests/test_manager_phase1.js',
  'tests/test_amanda_decision_ready.js',
  'tests/test_amanda_reply_focus.js',
  'tests/test_reply_focus_shared_paths.js',
  'tests/test_board_facts.js',
  'tests/test_scheduled_agent_guardrails.js',
  'tests/test_ops_feed_phase1.js',
  'tests/test_amanda_request.js',
  'tests/test_amanda_conversation.js',     // Talk to Amanda (2026-11-26): brain, token, policy invariant, measurements
  'tests/test_amanda_greeting.js',         // Amanda greets naturally, lets Ed lead, sounds like a person (Ed 2026-12-02)
  'tests/test_pdf_quiet.js',               // pdf.js font-hinting warnings silenced; extraction intact (Ed 2026-12-02)
  'tests/test_shared_lookups.js',          // Shared records lookups (2026-11-27): access by principal in code, dispatch, completion
  'tests/test_team_answer_engine.js',     // The AI team's shared questions + work requests (2026-11-28): search_ledger, engine, ask_teammate, request ledger, send gate. Offline
  'tests/test_evidence_reconciliation.js', // Evidence reconciliation (2026-11-28): a reader misread the account number and the request correct is matched without asking; money-order dates; no-date = received date; a true conflict asks one question; resume uses the existing receipt. Offline, synthetic
  'tests/test_staff_send_rules_all_teammates.js', // No internal ids or technical detail in any teammate's staff mail; business identifiers kept; reply-all keeps the original To and Cc (2026-12-02). Offline
  'tests/test_inactive_teammate_mailboxes.js', // Not-activated teammates (Isabella, Mei, Priya) are never subscribed, synced or ingested; staff see the status; a tenant-policy 403 backs off a day, logged once (2026-12-02). Offline
  'tests/test_teammate_mailbox_ownership.js', // Every teammate mailbox connected; the To-addressee owns the message; a copied teammate never answers another's work; pre-connect mail is backlog (2026-12-02). Offline
  'tests/test_teammate_email_workflow.js',  // The shared teammate email workflow (2026-12-01): full To/Cc header, the complete authorized thread (quoted history, dates, protected mailboxes excluded), routing on the intended response (external -> Draft Queue), held/failed replies tracked with overdue alert, long-thread JSON parsing, date-claim check. Offline
  'tests/test_requests_waiting_on_sender.js', // Missing information, every teammate (2026-11-28): ask once in the thread, waiting_on_sender, resume on reply or record, business-day follow-ups, Amanda flag; check intake batch id, earlier attachments, address lookup, unposted interest, focused replies. Offline
  'tests/test_lot_identity_guard.js', // Lot identity (Ed 2026-12-01): every address lookup resolves through lib/lookups/lot_identity; a bare house number is refused, a full address resolves to one lot, partial or ambiguous addresses list candidates and pick none, and every lot named carries association, property_id and account number. Offline, synthetic
  'tests/test_emma_bill_lookup_by_number.js', // Emma finds a bill by its number in its association (letters and dashes, voided included); no ask or follow-up for a bill the records hold (2026-12-01). Offline
  'tests/test_amanda_email_door.js',
  'tests/test_amanda_auto_reply.js',
  'tests/test_amanda_status_intent.js',
  'tests/test_team_portraits.js',
  'tests/test_graph_push.js',
  'tests/test_reconciliation_ar_readiness.js',
  'tests/test_today_scope.js',
  'tests/test_data_readiness.js',
  'tests/test_financial_home.js',
  'tests/test_ops_overview.js',
  // Inspection stages: complete / review-complete / 5 PM reminder / 8 AM flag (mig 546).
  'tests/test_inspection_closeout.js',
  'tests/test_ap_upload_intake.js',
  'tests/test_ap_invoice_document.js',
  'tests/test_landing.js',
  'tests/test_login_next.js',
  'scripts/check_brand_token_parity.js',
  'tests/test_emma_reimbursement.js',
  'tests/test_ownership_history.js',
  'tests/test_ap_commit_review_flag.js',
  'tests/test_emma_intake_robust.js',
  'tests/test_ap_replay_and_monitor.js',
  'tests/test_replay_vendor_parity.js',
  'tests/test_1099_reporting_rule.js',
  'tests/test_exception_suggested_vendor.js',
  'tests/test_ap_exception_no_date.js',
  'tests/test_w9_queue_secure_form.js',
  'tests/test_acc_finalize.js',
  'tests/test_acc_documents.js',
  'tests/test_acc_letter_citations.js',
  'tests/test_acc_completion.js',
  'tests/test_acc_finalization_record.js',
  'tests/test_acc_letter_conditions.js',
  'tests/test_acc_decision_authority.js',
  'tests/test_acc_receipt.js',
  'tests/test_acc_work_views.js',
  'tests/test_acc_first_contact.js',
  // WHO WE GREET (Ed 2026-11-30): a person by first name, never an entity ("Lennar Homes").
  'tests/test_greeting_rule.js',
  // Paint colors as ACC evidence + Annie answering the conversation (Ed 2026-11-29).
  'tests/test_acc_paint_colors.js',
  'tests/test_acc_correspondence.js',
  'tests/test_acc_portal_door.js',
  // One ACC workflow: in-thread reply, one fee per application, resume (Ed 2026-11-29).
  'tests/test_acc_one_workflow.js',
  'tests/test_delivery_window.js',
  'tests/test_acc_annie_issue.js',
  'tests/test_acc_committee_voting_retired.js',
  'tests/test_acc_property_history.js',
  'tests/test_acc_case_thread.js',
  'tests/test_ssot_readers.js',
  'tests/test_acc_intake_exceptions.js',
  'tests/test_acc_saved_drafts.js',
  'tests/test_acc_approval_queue.js',
  'tests/test_acc_attachment_guard.js',
  'tests/test_acc_reconsideration.js',
  'tests/test_master_plan_notice_guard.js',
  'tests/test_onboarding_engine.js',
  'tests/test_onboarding_source_discrepancy.js',
  'tests/test_onboarding_conversion_primitives.js',
  'tests/onboarding_quail_ridge_local.js',
  'tests/test_vantaca_balance_sheet_funds.js',
  'tests/onboarding_canyon_gate_bs_local.js',
  'tests/test_vantaca_ap_gl_layouts.js',
  'tests/onboarding_cg_normalize_local.js',
  'tests/test_vantaca_ar_aging_detail_governs.js',
  'tests/test_ar_aging_reconciliation.js',
  'tests/test_board_financials_gate.js',
  'tests/test_close_controls.js',
  'tests/test_statement_review.js',
  'tests/test_statement_review_on_demand.js',
  'tests/test_report_attribution.js',
  'tests/test_budget_package_check.js',
  'tests/test_reporting_standard.js',
  'tests/test_reserve_deferral_claims.js',
  'tests/test_ap_check_voided.js',
  'tests/test_void_redate.js',
  'tests/test_subledger_control.js',
  'tests/test_ap_autodraft_standing.js',                          // Emma: cleared drafts of bills awaiting approval (2026-11-28)
  'scripts/check_definer_writers.js',                             // engine-table writers are SECURITY DEFINER (migration 612)
  'scripts/check_engine_writers.js',                              // no accounting writer outside the engine (2026-11-29)
  'scripts/check_schema_snapshot.js',                             // e2e accounting world carries production's NOT NULLs and CHECKs (2026-11-29)
  'tests/test_schema_snapshot.js',                              // control accounts: owner-level rules (2026-11-28)
  'tests/test_close_policy.js',
  'tests/test_close_recurring_expense.js',   // EXP-01/02 recurring expense completeness (Ed 2026-11-28)
  'tests/test_close_check_defects.js',       // pre-cutover scope, EXP-01 corrections + vendor accounts, DATA-03 as-of backing, AP prepayments (Ed 2026-11-29)
  'tests/test_fee_commencement_and_account_addition.js', // any-type account addition (owner only); management-fee commencement (2026-11-29)
  'tests/test_vendor_activity.js',          // vendor subsidiary ledger read model, AP-03/04 (Ed 2026-11-29)
  'tests/test_subledger_rollout_fixes.js',  // conversion owners without tenure, lineless neutralization corrections (2026-11-29)
  'tests/test_expense_subledgers.js',        // accrued / prepaid expense subsidiary ledgers (Ed 2026-11-29, migration 609)
  'tests/test_recognition_schedule_standing.js', // Kat approves supported draft recognition schedules under standing authority (Ed 2026-11-29)
  'tests/test_ap_restore.js',               // restore a bill voided in error; attach a payment already in the GL (migration 610)
  'tests/test_ap_recode_keeps_status.js',   // a re-code keeps the bill's status: the replacement accrual sets it back in the engine (2026-11-30)
  'tests/test_gl_activity.js',               // one reporting source + cross-report consistency to the cent (Ed 2026-11-29)
  'tests/test_offset_recorded.js',           // an offset entry no longer records a bank line; autodraft cash account from the bank line (2026-11-29)
  'tests/test_ap_payment_void.js',           // ACH/autodraft payment void through the engine (2026-11-29)
  'tests/test_bank_rec_opening_links.js',    // opening-item links: pairing, carry-forward through the stored prior (2026-11-29)
  'tests/test_ap_vendor_change.js', // a posted bill moved to the right vendor by reversal + identical replacement (2026-12-01)
  'tests/test_ap_debit_card_never_check.js', // Amazon / debit-card bills are paid electronically, never a check (2026-12-01)
  'tests/test_payment_controls.js', // every payment names who recorded it, its date, bank account and evidence; void never approves (migration 622, 2026-12-01)
  'tests/test_amazon_marketplace_vendor.js', // Amazon-billed orders -> the existing Amazon vendor; discounts are not credits (2026-12-01)
  'tests/test_ap_fee_and_vendor_credits.js', // fee guard on structured state; vendor credits through the engine (2026-11-29)
  'tests/test_bedrock_invoice_authorization_and_credit_memos.js', // one Bedrock invoice by owner authorization; append-only Bedrock credit memos (migration 614)
  'tests/test_bedrock_invoice_ap_posting.js', // Bedrock invoice -> association AP: own date + service period, closed-period rule, activity line roles, fail closed (2026-11-29)
  'tests/test_run_approval_channel.js',
  'tests/test_cutoff_adjustments.js',
  'tests/test_recognition_scheduled_date.js',   // approval vs scheduled date vs actual recognition (Ed 2026-12-01)
  'tests/test_source_controls_owner_model.js',
  'tests/test_onboarding_api.js',
  'tests/test_onboarding_approval_package.js',
  'tests/test_onboarding_snapshot.js',
  'tests/test_onboarding_bridge.js',
  'tests/test_onboarding_bridge_evidence.js',
  'tests/test_onboarding_preflight.js',
  'tests/test_onboarding_community_identity.js',
  'tests/test_identity_safety.js',
  'tests/test_onboarding_prepaid_report.js',
  'tests/test_onboarding_ap_aging.js',
  'tests/test_onboarding_source_package.js',
  'tests/test_onboarding_intake_ui.js',
];

const args = process.argv.slice(2);
const bail = args.includes('--bail');
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length) : null;

const queue = only ? CHECKS.filter((c) => c.includes(only)) : CHECKS;
if (!queue.length) {
  console.error(`No checks matched --only=${only}`);
  process.exit(1);
}

const results = [];
const started = Date.now();

for (const rel of queue) {
  const label = rel.replace(/^(tests|scripts)\//, '').replace(/\.js$/, '');
  process.stdout.write(`\n──────── ${label} ────────\n`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, rel)], {
    cwd: ROOT, stdio: 'inherit', env: CHILD_ENV,
  });
  const ms = Date.now() - t0;
  const ok = r.status === 0;
  results.push({ label, rel, ok, ms, status: r.status });
  if (!ok && bail) {
    console.error(`\n--bail: stopping at first failure (${label}).`);
    break;
  }
}

const failed = results.filter((r) => !r.ok);
const skipped = queue.length - results.length;

console.log('\n' + '='.repeat(64));
console.log(`  ${results.length - failed.length}/${results.length} checks passed` +
  (skipped ? `  (${skipped} not reached — --bail)` : '') +
  `   ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log('='.repeat(64));

if (failed.length) {
  console.log('\n  FAILED:');
  for (const f of failed) console.log(`    ✗ ${f.label}   (exit ${f.status})   node ${f.rel}`);
  console.log('\n  Every other check still ran. A failure here no longer hides the ones behind it.\n');
  process.exit(1);
}
console.log('\n  ✓ All checks passed.\n');
