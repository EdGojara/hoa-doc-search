// ============================================================================
// lib/statements/print_handoff.js  (Ed Gojara 2026-12-04: "have Amanda send it to Martha")
// ----------------------------------------------------------------------------
// After the owner approves and releases an association's statement run, Amanda tells the Bedrock staff member who
// prints it that the approved print file is ready, from her OWN mailbox. The file is not attached (an 801-statement
// print PDF is 16 MB, past one message); the staff member opens it in Statement Runs, where it is the approved build.
//
//   trigger    an owner_instruction objective (lib/team/owner_instructions, action 'statement_print_handoff'), recorded
//              by scripts/record_owner_instruction.js from Ed's verified chat line. params: { run_id, to }.
//   checks     the run is a FINAL run the owner approved and released (released_at set); the recipient is ONE active
//              Bedrock staff member (report_delivery.recipientAllowed) whose first name or address is in Ed's
//              recorded words; Amanda holds her routine_correspondence authority.
//   text       fixed (rules as software): association, batch, statement count, where the file is, record printed and
//              mailed on the same card. No internal ids, no amounts beyond the count, no em dashes.
//   send       a write-ahead receipt (outbound_email_drafts) BEFORE graph_send.sendAs; one receipt per run and
//              recipient, so it is never sent twice.
//   verify     Sent Items (report_delivery.sentProof); audit under her routine_correspondence authority.
// ============================================================================
const KIND = 'statement_print_handoff';
const PAGE = 'https://my.bedrocktxai.com/admin/statement-runs';
const norm = (s) => String(s || '').trim().toLowerCase();
const UUID = /^[0-9a-f-]{36}$/i;

/** PURE: the note. */
function compose({ firstName, community, batchNumber, statements, fileName }) {
  const subject = `${community} 2027 assessment statements ready to print (batch ${batchNumber})`;
  const text = [
    `Hi ${firstName},`,
    '',
    `Ed approved ${community}'s 2027 assessment statements, batch ${batchNumber}, and released them for printing: ${statements} statements, one page each with its payment coupon.`,
    '',
    `The print file is in trustEd under Statement Runs (${PAGE}). Open the ${community} batch ${batchNumber} card at the top of the page, then Files, and print ${fileName}. Please print from that file only; it is the approved version.`,
    '',
    'When they are printed, click Record printed on the same card, and Record mailed once they are in the mail.',
    '',
    'Thank you,',
  ].join('\n');
  return { subject, text };
}

/** PURE: is the recipient named in Ed's recorded words (first name or address)? */
function namedInWords(words, { email, fullName }) {
  const w = norm(words);
  const first = norm(String(fullName || '').split(/\s+/)[0]);
  return !!((email && w.includes(norm(email))) || (first.length >= 3 && new RegExp(`\\b${first.replace(/[^a-z]/g, '')}\\b`).test(w)));
}

async function handoff(supabase, ins, deps = {}) {
  const p = ins.params || {};
  if (ins.persona !== 'amanda') return { ok: false, error: 'the print handoff is Amanda\'s', retry: false };
  if (!UUID.test(String(p.run_id || '')) || !p.to) return { ok: false, error: 'params.run_id and params.to are required', retry: false };
  const to = norm(p.to);
  const RD = require('../team/report_delivery');
  const rc = await RD.recipientAllowed(supabase, to);
  if (!rc.ok) return { ok: false, error: `recipient: ${rc.why}`, retry: false };
  const { data: prof } = await supabase.from('user_profiles').select('email, full_name').ilike('email', to).limit(1);
  const person = (prof || [])[0] || {};
  const words = [ins.instruction, ...((ins.instructions || []).map((x) => x.instruction))].join(' \n ');
  if (!namedInWords(words, { email: to, fullName: person.full_name })) return { ok: false, error: 'the recipient is not named in the owner\'s recorded words', retry: false };

  const { data: run, error } = await supabase.from('statement_runs').select('id, community_id, mode, status, batch_number, released_at, files').eq('id', p.run_id).maybeSingle();
  if (error) return { ok: false, error: error.message, retry: true };
  if (!run || run.mode !== 'final' || !run.released_at || !['released'].includes(run.status)) return { ok: false, wait: 'the run is not approved and released by the owner yet', retry: true };
  const fileName = Object.keys(run.files || {}).find((n) => /\.pdf$/i.test(n));
  if (!fileName) return { ok: false, error: 'the run has no print PDF', retry: false };
  const { data: comm } = await supabase.from('communities').select('name').eq('id', run.community_id).maybeSingle();
  const community = (comm && comm.name) || 'the association';
  const { count } = await supabase.from('statement_run_lots').select('property_id', { count: 'exact', head: true }).eq('run_id', run.id);
  const firstName = String(person.full_name || to.split('@')[0]).split(/\s+/)[0];
  const note = compose({ firstName, community, batchNumber: run.batch_number || 1, statements: count, fileName });
  if (/—/.test(note.text)) return { ok: false, error: 'em dash in the note', retry: false };

  const ref = `${KIND}:${run.id}:${to}`;
  const gs = deps.graphSend || require('../email/graph_send');
  const mailbox = gs.AMANDA_MAILBOX;
  const prior = (await supabase.from('outbound_email_drafts').select('id, status, sent_internet_message_id, sent_at').eq('source_email_ref', ref).limit(1)).data || [];
  if (prior.length && ['sent'].includes(prior[0].status)) return { ok: true, already: true, receipt_id: prior[0].id, sent_at: prior[0].sent_at };
  if (prior.length) return { ok: false, wait: `a send was already attempted (receipt ${prior[0].id}, ${prior[0].status}); it is never resent automatically`, retry: false };

  const CA = require('../team/correspondence_authority');
  const authority = deps.authority !== undefined ? deps.authority : await CA.loadAuthority(supabase, 'amanda');
  if (!authority) return { ok: false, error: 'Amanda holds no routine_correspondence authority', retry: false };

  const receipt = { draft_kind: KIND, status: 'send_requested', persona: 'amanda', from_mailbox: mailbox, to_email: to, subject: note.subject, body_text: note.text, attachments: [],
    source_email_ref: ref, related_type: 'objective', related_id: ins.objective_id || null, objective_id: ins.objective_id || null, ai_drafted: false,
    created_by: 'amanda (AI teammate, statement print handoff)', draft_reason: `Owner instruction: ${String(ins.instruction || '').slice(0, 300)}`, send_requested_at: new Date().toISOString(),
    policy: { kind: KIND, authority: CA.authorityRef(authority), run_id: run.id, owner_words: ins.instruction }, provenance: 'teammate_independent' };
  let w = await supabase.from('outbound_email_drafts').insert(receipt).select('id').single();
  if (w.error && /provenance/.test(w.error.message || '')) { const { provenance: _p, ...b } = receipt; w = await supabase.from('outbound_email_drafts').insert(b).select('id').single(); }
  if (w.error) return { ok: false, error: `receipt not written: ${w.error.message}`, retry: true };
  const receiptId = w.data.id;

  const since = new Date(Date.now() - 60e3).toISOString();
  let sent = null; let sendError = null;
  try { sent = await gs.sendAs({ from: mailbox, to, subject: note.subject, text: note.text, communityId: run.community_id }); } catch (e) { sendError = String(e.message).slice(0, 300); }
  let proof = { found: false };
  for (let i = 0; i < (deps.verifyTries || 4) && !proof.found; i++) {
    if (i) await new Promise((r) => setTimeout(r, deps.verifyDelayMs != null ? deps.verifyDelayMs : 5000));
    try { proof = await (deps.sentProof || RD.sentProof)(mailbox, { internetMessageId: sent && sent.internetMessageId, subject: note.subject, to, since }, deps); } catch (e) { proof = { found: false, error: e.message }; }
  }
  if (!proof.found) {
    await supabase.from('outbound_email_drafts').update({ status: 'unverified', last_error: sendError || proof.error || 'not in Sent Items yet' }).eq('id', receiptId);
    return { ok: false, wait: `not verified in Sent Items${sendError ? ` (send error: ${sendError})` : ''}; never resent`, retry: false, receipt_id: receiptId };
  }
  await supabase.from('outbound_email_drafts').update({ status: 'sent', sent_at: proof.sentDateTime, sent_from: mailbox, sent_internet_message_id: proof.internetMessageId, verified_at: new Date().toISOString() }).eq('id', receiptId);
  await CA.recordSendAudit(supabase, { persona: 'amanda', authority, receiptId, inbound: { id: ins.objective_id || null, subject: note.subject, community_id: run.community_id }, screenResult: [], check: null, provenance: 'teammate_independent', to: [to], kind: 'initiated' }).catch(() => null);
  return { ok: true, answer: `Sent from ${mailbox} to ${to} at ${proof.sentDateTime}: "${proof.subject}".`, evidence: [{ type: 'sent_message', internet_message_id: proof.internetMessageId, sent_at: proof.sentDateTime }], records: { outbound_email_draft_ids: [receiptId], statement_run_ids: [run.id] } };
}

module.exports = { KIND, compose, namedInWords, handoff };
