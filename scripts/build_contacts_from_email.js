// ============================================================================
// scripts/build_contacts_from_email.js  (Ed 2026-08-20)
// ----------------------------------------------------------------------------
// Builds Tessa's address book out of Ed's real email history.
//
// Ed: "is there a way to load and build contacts from my email history so it
// pops up in tessas search i can verbally ask tessa to send it ... i would like
// my contact to include email name and phone and address from email if
// available."
//
// ea_contacts held ZERO rows. That is why "Tessa, send this to the board" had
// nowhere to go — she has a send path, a voice path and a draft path, and no
// addresses. This fills it from the one source that is already complete and
// already correct: who Ed actually corresponds with.
//
// WHO GETS IN, and the filter matters more than the extraction:
//   * Anyone Ed has SENT to is in. Sending is intent; one deliberate send beats
//     ten newsletters.
//   * Anyone who wrote to him at least twice is in.
//   * HOMEOWNERS ARE EXCLUDED. There are thousands, Tessa already searches the
//     contacts table for them, and dropping them here would bury the twenty
//     people Ed actually asks for by voice. A voice assistant that answers
//     "which of these sixty Garcias" is worse than no search at all.
//   * Automated senders are excluded on address, display name and domain.
//
// PHONE AND ADDRESS come from the signature block of the person's own outbound
// mail, read by the model in batches of eight. The model is told to copy only
// what is literally on the page. An invented phone number in Ed's address book
// is a number he will dial.
//
// SAFE ON RE-RUN. Rows a person entered (source='manual') are never overwritten
// by a mined value; the miner fills only empty fields and always refreshes the
// counts. Re-running picks up new correspondents.
//
//   node scripts/build_contacts_from_email.js --dry-run
//   node scripts/build_contacts_from_email.js --months 24
//   node scripts/build_contacts_from_email.js --mailbox info@bedrocktx.com   (archive mailboxes are refused: owner decision 2026-12-01)
//   node scripts/build_contacts_from_email.js --no-ai     (skip signature parse)
// ============================================================================
require('dotenv').config();
const { mailboxUrl } = require('../lib/email/mailbox_guard');
const Anthropic = require('@anthropic-ai/sdk');
const { getToken, isConfigured } = require('../lib/email/graph_send');
const { htmlToText } = require('../lib/email/graph_attachments');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const MODEL = process.env.CONTACT_MINE_MODEL || 'claude-sonnet-4-5';

function arg(name, fallback = null) {
  const eq = process.argv.find((a) => a.startsWith('--' + name + '='));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf('--' + name);
  if (i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return fallback;
}
const DRY = process.argv.includes('--dry-run');
const NO_AI = process.argv.includes('--no-ai');
const MAILBOX = arg('mailbox', 'egojara@bedrocktx.com');
const MONTHS = parseInt(arg('months', '24'), 10);
const OWNER = String(MAILBOX).toLowerCase();

// Machines, not people. Matched on address AND display name, because plenty of
// senders are "Chase Alerts" at a perfectly human-looking address.
const NOISE_ADDR = /(^|[.\-_])(no-?reply|do-?not-?reply|donotrespond|notification|notifications|alerts?|mailer-daemon|postmaster|bounce|bounces|auto-?reply|newsletter|offers|deals|promotions|promo|specials|marketing|calendar-notification|automated)([.\-_]|@)/i;
const NOISE_NAME = /\b(no.?reply|notification|alert|automated|do not reply|bot|daemon)\b/i;
const NOISE_DOMAIN = /(^|\.)(mailchimp|sendgrid|constantcontact|hubspot|salesforce|docusign|zoom\.us|calendly|linkedin|facebook|twitter|instagram|amazonaws|google|microsoft|office365|apple|paypal|intuit|adobe|dropbox|slack|zendesk|atlassian|github|indeed|ziprecruiter|glassdoor|godaddy|namecheap|squarespace|wix|shopify|stripe|twilio|anthropic|openai)\./i;

// People who have left Bedrock. A year of mail makes a departed staffer look
// like one of Ed's closest contacts — Laurie is 37 sent messages, high enough
// to rank above the bank — and an address book that suggests her is an address
// book that gets her emailed. Frequency cannot tell "works here" from "worked
// here", so it has to be stated.
//
// Hand-maintained because there is no staff roster table to ask. When one
// exists, read is_active from it and delete this list.
const DEPARTED = new Set([
  'laurie@bedrocktx.com',   // departed 2026-08-13
]);

// Shared role accounts. These are real contacts when Ed writes TO them
// (billing@vantaca.com is a person who answers), and pure notification streams
// when they only ever write to him (Zoom, Amazon, Verizon, Supabase). Sending
// is intent, so that is the test rather than a blanket ban on the word.
const ROLE_LOCALPARTS = new Set([
  'info', 'support', 'customersupport', 'customerservice', 'customercare', 'help', 'helpdesk',
  'billing', 'accounting', 'acctrec', 'sales', 'admin', 'webmaster', 'security', 'abuse',
  'updates', 'news', 'reminders', 'voicemail', 'scans', 'transitions', 'e-statements',
  'estatements', 'documents', 'messenger', 'communications', 'communication', 'editor',
  'devs', 'hello', 'hey', 'email', 'system', 'store news', 'welcome', 'archive1emails',
]);

function isRoleAccount(addr) {
  const local = String(addr || '').split('@')[0].toLowerCase();
  return ROLE_LOCALPARTS.has(local);
}

function isNoise(addr, name) {
  const a = String(addr || '').toLowerCase();
  if (!a || !a.includes('@')) return true;
  if (a === OWNER) return true;
  if (DEPARTED.has(a)) return true;
  if (NOISE_ADDR.test(a)) return true;
  if (NOISE_DOMAIN.test(a.split('@')[1] || '')) return true;
  if (name && NOISE_NAME.test(name)) return true;
  return false;
}

/** Domain to a readable organization, for when the signature does not say. */
function orgFromDomain(addr) {
  const d = String(addr || '').split('@')[1] || '';
  if (!d) return null;
  if (/bedrocktx\.com$/i.test(d)) return 'Bedrock Association Management';
  const parts = d.replace(/\.(com|net|org|us|co|io|biz|info)$/i, '').split('.');
  const base = parts[parts.length - 1];
  if (!base) return null;
  return base.replace(/[-_]+/g, ' ').split(' ').map(function (w) { return w ? w[0].toUpperCase() + w.slice(1) : w; }).join(' ');
}

function categoryFor(addr, org, title) {
  const hay = (addr + ' ' + (org || '') + ' ' + (title || '')).toLowerCase();
  if (/@bedrocktx\.com$/i.test(addr)) return 'staff';
  if (/^(president|vicepresident|vice-president|secretary|treasurer|director|board)@/i.test(addr)) return 'board';
  if (/\b(bank|banking|newfirst|chase|wells ?fargo|frost|credit union)\b/.test(hay)) return 'bank';
  if (/\b(law|legal|attorney|counsel|llp|winstead|pllc|esq)\b/.test(hay)) return 'attorney';
  if (/\b(insurance|underwrit|assurance)\b/.test(hay)) return 'insurance';
  if (/\b(title|escrow|closing)\b/.test(hay)) return 'title';
  if (/\b(cpa|accounting|bookkeep|audit)\b/.test(hay)) return 'accounting';
  return 'vendor';
}

/** Every homeowner address we know, so they stay out of the EA book. */
async function homeownerAddresses() {
  const set = new Set();
  const sources = [['contacts', 'primary_email'], ['contact_methods', 'value']];
  for (const pair of sources) {
    const table = pair[0], col = pair[1];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from(table).select('id, ' + col)
        .not(col, 'is', null).order('id', { ascending: true }).range(from, from + 999);
      // A broken query here looks exactly like "no homeowners", which would
      // quietly let thousands of them into the address book.
      if (error) throw new Error(table + '.' + col + ' read failed: ' + error.message);
      (data || []).forEach(function (r) {
        const v = String(r[col] || '').trim().toLowerCase();
        if (v.includes('@')) set.add(v);
      });
      if (!data || data.length < 1000) break;
    }
  }
  return set;
}

/** Walk the mailbox and tally everyone Ed corresponds with. */
async function harvest(mailbox, months) {
  const since = new Date(Date.now() - months * 30 * 864e5).toISOString();
  const token = await getToken();
  const sel = 'internetMessageId,subject,from,toRecipients,ccRecipients,receivedDateTime,body,bodyPreview';
  let url = mailboxUrl(mailbox, 'scripts/build_contacts_from_email.js') + '/messages'
    + '?$select=' + sel + '&$top=50&$orderby=receivedDateTime desc&$filter=receivedDateTime ge ' + since;

  const people = new Map();
  function touch(addr, name, when) {
    const a = String(addr || '').trim().toLowerCase();
    if (isNoise(a, name)) return null;
    if (!people.has(a)) {
      people.set(a, { email: a, names: {}, message_count: 0, sent_count: 0, last_seen_at: null, sample: null });
    }
    const p = people.get(a);
    const n = String(name || '').trim();
    // Ignore a display name that is just the address echoed back.
    if (n && n.toLowerCase() !== a && /[a-z]/i.test(n)) p.names[n] = (p.names[n] || 0) + 1;
    if (when && (!p.last_seen_at || when > p.last_seen_at)) p.last_seen_at = when;
    return p;
  }

  let scanned = 0, pages = 0;
  while (url) {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('graph ' + r.status + ': ' + (await r.text()).slice(0, 300));
    const j = await r.json();
    pages++;
    for (const m of j.value || []) {
      scanned++;
      const f = (m.from && m.from.emailAddress) || {};
      const fromAddr = String(f.address || '').toLowerCase();
      const when = m.receivedDateTime || null;

      if (fromAddr === OWNER) {
        // Ed wrote this. Everyone on it is someone he deliberately contacts.
        const rcpts = (m.toRecipients || []).concat(m.ccRecipients || []);
        for (const r2 of rcpts) {
          const ea = r2.emailAddress || {};
          const p = touch(ea.address, ea.name, when);
          if (p) { p.sent_count++; p.message_count++; }
        }
      } else {
        const p = touch(fromAddr, f.name, when);
        if (p) {
          p.message_count++;
          // Keep the newest body they sent. The signature block lives there,
          // and only in mail they wrote themselves.
          if (!p.sample) {
            const body = (m.body && m.body.contentType === 'html')
              ? htmlToText(m.body.content)
              : ((m.body && m.body.content) || m.bodyPreview || '');
            if (body) p.sample = String(body).slice(0, 4000);
          }
        }
      }
    }
    url = j['@odata.nextLink'] || null;
    if (scanned > 40000) break; // hard backstop
  }
  return { people: people, scanned: scanned, pages: pages };
}

/** Read signature blocks. Batched, because one call per contact is wasteful. */
async function parseSignatures(list) {
  const out = new Map();
  if (NO_AI || !process.env.ANTHROPIC_API_KEY) return out;
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const withSample = list.filter(function (p) { return !!p.sample; });
  const BATCH = 8;

  for (let i = 0; i < withSample.length; i += BATCH) {
    const chunk = withSample.slice(i, i + BATCH);
    const blocks = chunk.map(function (p, n) {
      // The signature is at the BOTTOM. Send the tail, not the top.
      const tail = p.sample.length > 1400 ? p.sample.slice(-1400) : p.sample;
      return '--- ' + (n + 1) + ' --- ' + p.email + '\n' + tail;
    }).join('\n\n');

    const prompt = 'Below are ' + chunk.length + ' email excerpts, each the END of a message written by the person at that address. Pull their contact details out of the signature block.\n\n'
      + 'Copy ONLY what is literally written. If a field is not there, use null. Never guess a phone number, never infer an address from a company name, never expand an abbreviation. These go into a real address book and get dialled and mailed.\n\n'
      + 'For each numbered excerpt return:\n'
      + '  email    the address on the --- line, unchanged\n'
      + "  name     the person's full name\n"
      + '  title    their job title\n'
      + '  org      their company\n'
      + '  phone    main or direct office number, formatted as written\n'
      + '  mobile   only if labelled mobile or cell\n'
      + '  address  full street address on one line, only if a street address is present. A city and state alone is not an address.\n\n'
      + blocks + '\n\n'
      + 'Return STRICT JSON, no code fences: {"contacts":[{"email":"...","name":null,"title":null,"org":null,"phone":null,"mobile":null,"address":null}]}';

    try {
      const r = await anthropic.messages.create({
        model: MODEL, max_tokens: 1800, messages: [{ role: 'user', content: prompt }],
      });
      const raw = String((r.content && r.content[0] && r.content[0].text) || '')
        .replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      const j = JSON.parse(raw);
      for (const c of j.contacts || []) {
        if (c && c.email) out.set(String(c.email).toLowerCase(), c);
      }
      process.stdout.write('    signatures ' + Math.min(i + BATCH, withSample.length) + '/' + withSample.length + '\r');
    } catch (e) {
      console.warn('\n    ! signature batch failed (' + e.message.slice(0, 60) + ') — those contacts keep name and email only');
    }
  }
  if (withSample.length) process.stdout.write('\n');
  return out;
}

/** The name Outlook itself shows for this address. Authoritative. */
function displayName(p) {
  const entries = Object.entries(p.names).sort(function (a, b) { return b[1] - a[1]; });
  return entries.length ? entries[0][0] : null;
}

// Token-based rather than regex-based, on purpose.
//
// The word-boundary escape here was mangled into a literal control byte three
// times by editing tooling, and it fails SILENTLY: the credential stripping
// stops while the tests keep passing through the substring fallback beneath
// it. Nothing throws. Matching on tokens has no escapes to mangle.

const CREDENTIALS = new Set(['jr','sr','ii','iii','mr','mrs','ms','dr','cmca','ams','pcam','cpa','esq','phd','md']);

function normName(s) {
  let t = String(s || '').toLowerCase();
  // Exchange writes plenty of display names as "Hess,Melody". Flip those before
  // punctuation is stripped, or the surname ends up first and the comparison
  // reads Melody Hess and Hess Melody as two different people.
  const comma = t.match(/^([^,]+),([^,]+)$/);
  if (comma) {
    const tail = comma[2].replace(/[^a-z]/g, '').trim();
    // "Hess, Melody" is a reversed name; "Hess, CPA" is a credential.
    if (tail && !CREDENTIALS.has(tail)) t = comma[2] + ' ' + comma[1];
  }
  return t.replace(/[^a-z ]/g, ' ').split(' ')
    .filter(function (w) { return w && !CREDENTIALS.has(w); })
    .join(' ').trim();
}

/**
 * Does the signature belong to the person who SENT this message?
 *
 * On a forwarded or replied thread the bottom of the body is the OLDEST
 * message, so the signature down there is whoever started the thread. Martha
 * forwards a vendor proposal, the vendor's signature is at the foot of it, and
 * a parser that trusts position files the vendor's name and phone under
 * Martha's address. That is exactly what happened on the first run:
 * mbravo@bedrocktx.com came back as "Ramsey Gonzalez",
 * president@canyongateatcincoranch.com came back as "Martha Bravo".
 *
 * Outlook's display name is not guessed — it is what the mailbox is called. So
 * the display name wins, and the signature is only believed when it agrees
 * about WHO it is. When it disagrees, the phone and address in it belong to a
 * different person and are dropped with the name.
 */
function signatureMatchesSender(sigName, dispName) {
  const a = normName(sigName), b = normName(dispName);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const at = a.split(' ').filter(Boolean), bt = b.split(' ').filter(Boolean);
  if (!at.length || !bt.length) return false;
  // Same surname, and the first names agree or one is genuinely an initial of
  // the other. Matching on first LETTER alone is too loose: John Smith and Jane
  // Smith pass it, and married couples and siblings share both a surname and an
  // inbox often enough that it would happen.
  if (at[at.length - 1] !== bt[bt.length - 1]) return false;
  if (at[0] === bt[0]) return true;
  const oneIsInitial = at[0].length === 1 || bt[0].length === 1;
  return oneIsInitial && at[0][0] === bt[0][0];
}

/** "Hess,Melody" is how Exchange stores it; "Melody Hess" is how Ed says it. */
function tidyName(s) {
  const m = String(s || '').match(/^\s*([^,]+?)\s*,\s*([^,]+?)\s*$/);
  if (!m) return String(s || '').trim();
  if (/^(jr|sr|ii|iii|cmca|ams|pcam|cpa|esq|phd|md)\.?$/i.test(m[2].trim())) return String(s).trim();
  return (m[2] + ' ' + m[1]).replace(/\s+/g, ' ').trim();
}

/**
 * Outlook sometimes hands back the address itself as the display name, quotes
 * and all: "'propertymanager@canyongatecincoranch.com'". That is not a name,
 * and it is what voice search would have to match against.
 */
function looksLikeAddress(s) {
  const t = String(s || '').replace(/^['"s]+|['"s]+$/g, '');
  // Only a real address counts. An earlier version also treated any
  // single word as address-shaped, which flagged Zoom, Porsche and FedEx and
  // would have renamed them to the local part of their marketing address:
  // Zoom became Zoomtopia and Porsche became Info. A brand name is a name.
  return !t || t.includes('@');
}

/**
 * A display name that carries an address alongside real words keeps the words:
 * "Vantaca Billing (billing@vantaca.com)" is Vantaca Billing, not the local
 * part of the address, which would have renamed it to "System".
 */
function stripAddressFromName(s) {
  let t = String(s || '').trim();
  // Cut at the first bracket that opens an address. Done by hand rather than
  // with a character class, because the escapes in this file have been mangled
  // by tooling repeatedly and a broken pattern here fails silently.
  for (const open of ['(', '<', '[']) {
    const at = t.indexOf(open);
    if (at > 0 && t.slice(at).includes('@')) t = t.slice(0, at);
  }
  t = t.split('').filter(function (c) { return c !== String.fromCharCode(39) && c !== String.fromCharCode(34); }).join('');
  t = t.replace(/\s+/g, ' ').trim().replace(/^[,;-]+|[,;-]+$/g, '').trim();
  return t.includes('@') ? '' : t;
}

function prettyLocalPart(email) {
  const local = String(email || '').split('@')[0].replace(/[._-]+/g, ' ').trim();
  if (!local) return String(email || '');
  return local.split(' ').map(function (w) { return w ? w[0].toUpperCase() + w.slice(1) : w; }).join(' ');
}

function bestName(p, sig) {
  const disp = displayName(p);
  if (disp && !looksLikeAddress(disp)) return tidyName(disp);
  // Fall back to the signature only when the display name is unusable.
  if (sig && sig.name && !looksLikeAddress(sig.name)) return tidyName(sig.name);
  const stripped = stripAddressFromName(disp);
  if (stripped) return tidyName(stripped);
  return prettyLocalPart(p.email);
}

// Exported so the identity-matching rule can be tested without a 20 minute
// mailbox walk. main() only runs when this file is the entry point.
module.exports = { isRoleAccount, stripAddressFromName, signatureMatchesSender, normName, tidyName, looksLikeAddress, prettyLocalPart, categoryFor, orgFromDomain, isNoise };

if (require.main !== module) return;

(async function main() {
  if (!isConfigured()) { console.error('graph_not_configured'); process.exit(1); }
  console.log('Reading ' + MAILBOX + ', last ' + MONTHS + ' months' + (DRY ? '  [DRY RUN]' : ''));

  const homeowners = await homeownerAddresses();
  console.log('  ' + homeowners.size + ' homeowner addresses on file — these stay out of the EA book');

  const h = await harvest(MAILBOX, MONTHS);
  console.log('  ' + h.scanned + ' messages over ' + h.pages + ' pages, ' + h.people.size + ' distinct correspondents');

  const all = Array.from(h.people.values());
  const droppedHomeowners = all.filter(function (p) { return homeowners.has(p.email); }).length;
  const candidates = all.filter(function (p) {
    if (homeowners.has(p.email)) return false;
    // A shared role account earns its place only if Ed wrote TO it. Inbound-only
    // means it is a notification stream, not a person.
    if (isRoleAccount(p.email)) return p.sent_count > 0;
    return p.sent_count > 0 || p.message_count >= 2;
  }).sort(function (a, b) {
    return (b.sent_count - a.sent_count) || (b.message_count - a.message_count);
  });

  console.log('  ' + candidates.length + ' qualify (' + droppedHomeowners + ' were homeowners, '
    + (all.length - candidates.length - droppedHomeowners) + ' were one-off inbound)');

  const sigs = await parseSignatures(candidates);

  let added = 0, updated = 0, skipped = 0, withPhone = 0, withAddress = 0;
  let sigRejected = 0;
  const written = new Map();
  for (const p of candidates) {
    let sig = sigs.get(p.email) || {};
    // Believe the signature only if it is about the person who sent the mail.
    // A phone number under the wrong name is worse than a blank field: it is
    // the one Ed would actually dial.
    //
    // An UNNAMED signature is not a pass. Guarding on `sig.name && !match` let
    // every signature the model could not name through unchecked, and that is
    // the common shape on a forwarded thread where the tail is a footer with a
    // phone number and no person. It put Martha's direct line on both the
    // Canyon Gate president and vice-president aliases. If there is nothing to
    // verify against, the fields cannot be attributed, so they are dropped.
    const hasDetail = !!(sig.phone || sig.mobile || sig.address || sig.title);
    if (hasDetail && !signatureMatchesSender(sig.name || '', displayName(p))) { sig = {}; sigRejected++; }
    const org = sig.org || orgFromDomain(p.email);
    const row = {
      name: bestName(p, sig),
      email: p.email,
      organization: org || null,
      title: sig.title || null,
      phone: sig.phone || null,
      mobile: sig.mobile || null,
      address: sig.address || null,
      category: categoryFor(p.email, org, sig.title),
      source: 'email',
      message_count: p.message_count,
      sent_count: p.sent_count,
      last_seen_at: p.last_seen_at,
      created_by: MAILBOX,
    };
    if (row.phone || row.mobile) withPhone++;
    if (row.address) withAddress++;
    written.set(p.email, row);

    if (DRY) { added++; continue; }

    const ex = await supabase.from('ea_contacts').select('*').ilike('email', p.email).limit(1);
    if (ex.error) { console.warn('  ! lookup ' + p.email + ': ' + ex.error.message); skipped++; continue; }

    if (ex.data && ex.data.length) {
      const cur = ex.data[0];
      // Never clobber something a person entered. Fill blanks, refresh counts.
      const patch = { message_count: row.message_count, sent_count: row.sent_count, last_seen_at: row.last_seen_at };
      for (const k of ['name', 'organization', 'title', 'phone', 'mobile', 'address', 'category']) {
        if (!cur[k] && row[k]) patch[k] = row[k];
      }
      const up = await supabase.from('ea_contacts').update(patch).eq('id', cur.id);
      if (up.error) { console.warn('  ! update ' + p.email + ': ' + up.error.message); skipped++; continue; }
      updated++;
    } else {
      const ins = await supabase.from('ea_contacts').insert(row);
      if (ins.error) { console.warn('  ! insert ' + p.email + ': ' + ins.error.message); skipped++; continue; }
      added++;
    }
  }

  console.log('\n' + (DRY ? 'would add ' : 'added ') + added + ', updated ' + updated + ', skipped ' + skipped);
  console.log('  ' + withPhone + ' have a phone, ' + withAddress + ' have a street address');
  console.log('  ' + sigRejected + ' signature(s) discarded — belonged to someone else on a forwarded thread');
  // Report what was WRITTEN, not what was parsed. This block read the raw
  // signature map, so it printed phone numbers the identity check had already
  // thrown away: it showed Martha's direct line against the Canyon Gate
  // vice-president while the database correctly held null. This output is the
  // surface used to judge whether a run was any good, so a summary that
  // disagrees with the table is worse than no summary. Same family as the
  // Preview-count scar in CLAUDE.md. (Ed 2026-08-20.)
  console.log('\nTop 15 by how often Ed writes to them (as stored):');
  for (const p of candidates.slice(0, 15)) {
    const w = written.get(p.email) || {};
    console.log('  ' + String(p.sent_count).padStart(4) + ' sent  '
      + String(w.name || '').slice(0, 26).padEnd(28)
      + p.email.padEnd(42) + (w.phone || w.mobile || ''));
  }
})().catch(function (e) { console.error('contact build failed:', e.message); process.exit(1); });
