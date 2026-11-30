// ============================================================================
// lib/email/salutation.js  (Ed 2026-11-26, extended 2026-11-30)
// ----------------------------------------------------------------------------
// WHO WE GREET. The one shared rule every AI teammate (Annie, Amanda, Kat,
// Paige, Tessa, Emma, Reese, Claire) uses to open correspondence.
//
// Scars:
//   - WAT-ARC-2026-0054's receipt opened "Hi Open," because the applicant is
//     "Open House Texas Realty & Investments LLC" and the code took the first
//     word of whatever name it had (Ed 2026-11-26).
//   - A builder ACC decision opened "Dear Lennar Homes," although the person who
//     submitted it had written to us under her own name (Ed 2026-11-30: "address
//     the recipient by their first name ... not automated").
//
// THE RULE
//   1. Greet a real person by first name when one is known. Priority:
//        (a) the human who wrote to us (the inbound sender's display name),
//        (b) the named contact person on the application or entity,
//        (c) the email display name.
//   2. Never greet an entity ("Lennar Homes", "... LLC", "Inc", "Homes",
//      "Builders", "Association", "Trust", "Management"), a role or mailbox
//      label ("Treasurer", "ACC Permits") or an email address / local part
//      ("acc.permits"). Never guess a first name from an email address.
//   3. When no person is known, a natural neutral greeting: "Hello,".
//
//   isOrganizationName(name)              -> boolean
//   isPersonName(name)                    -> boolean ("Mr. Doe and Ms. Roe" is a person)
//   personFirstNames(name)                -> "Maria" | "Simon and Maria" | null
//   firstKnownName([a, b, c])             -> the first candidate that is a person's name
//   greeting(nameOrCandidates, { casual }) -> "Hi Maria," | "Dear Maria," | "Hello,"
//   resolveRecipientFirstName(supabase, address, { contactNames, displayName })
//                                         -> async: the first name of the human at an address
//   repairGreeting(text, candidates, { casual })
//                                         -> a body whose opening greets an entity, a role or
//                                            an address is re-greeted under the rule
//   GREETING_RULE                         -> the same rule as prompt text for drafting models
// ============================================================================
const ORG = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|co\b|company|ltd|limited|lp|llp|pllc|pc|trust|trustee|estate of|properties|property|realty|real estate|investments?|holdings?|group|partners|partnership|homes|builders?|construction|development|developers?|management|mgmt|association|hoa|poa|services|enterprises|ventures|capital|fund|bank|church|ministries|foundation|rentals?|leasing|opendoor|offerpad|invitation homes|american homes|lennar|d\.?\s?r\.? horton|pulte|beazer|meritage|chesmar|toll brothers|weekley|ashton woods|taylor morrison|kb home|department|dept|committee|permits?)\b/i;
const TITLE = /^(mr|mrs|ms|dr|mx|miss)\.?\s+/i;
// A role, mailbox or placeholder word is never a person's first name.
const NOT_A_NAME = /^(bedrock|homeowner|owner|owners|resident|tenant|unknown|na|n\/a|none|null|undefined|applicant|builder|treasurer|president|vice|secretary|director|directors|board|manager|chair|chairman|chairperson|member|office|admin|administrator|accounting|accounts|billing|info|information|support|team|sales|service|customer|contact|hello|reception|noreply|mailer|postmaster|acc|arc|hr|it|permits?|dear|hi|valued|friend|sir|madam|there)$/i;
// Suffixes and titles that follow a comma ("Hugh Durlam, President", "Smith, John, Jr.").
const AFTER_COMMA_SUFFIX = /^(jr|sr|ii|iii|iv|v|phd|md|dds|esq|cpa|pe|ra|cam|pcam|mba|president|vice|treasurer|secretary|director|manager|chair|member|coordinator|owner|agent|broker|realtor|permit|permits)\b/i;

function isOrganizationName(name) {
  const n = String(name || '').trim();
  return !!n && ORG.test(n);
}

const looksLikeAddress = (s) => /@/.test(s) || /^[^\s]+[._][^\s]+$/.test(s) || /\d/.test(s);

function looksLikeFirstName(w) {
  return /^[A-Za-z][A-Za-z'’\-]{1,}$/.test(w || '') && !NOT_A_NAME.test(w);
}

// "JOSE" / "jose" -> "Jose"; mixed case ("McKenzie", "DeAnn") is kept as written.
function properCase(w) {
  if (w === w.toUpperCase() || w === w.toLowerCase()) return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  return w;
}

// The given-name part of one person's name, handling "Last, First" and
// "First Last, Title".
function givenPart(n) {
  const segs = n.split(',').map((x) => x.trim()).filter(Boolean);
  if (segs.length >= 2) {
    const [a, b] = segs;
    // "Hugh Durlam, President" / "John Smith, Jr." -> the first segment is the name.
    if (AFTER_COMMA_SUFFIX.test(b) || a.split(/\s+/).length >= 2) return a;
    // "Smith, John" / "Smith, John A." -> the given name follows the comma.
    return b;
  }
  return n;
}

function personFirstNames(name) {
  let n = String(name || '').replace(/["“”]/g, '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || isOrganizationName(n) || /@/.test(n)) return null;
  // A display name that is an email local part ("acc.permits", "jsmith42") is not a name.
  if (!/\s/.test(n) && looksLikeAddress(n)) return null;
  const pick = (part) => {
    const g = givenPart(part).trim();
    const words = g.replace(TITLE, '').trim().split(/\s+/).filter(Boolean);
    // "Mr. Smith" is a courtesy title and a surname: no first name is known.
    if (TITLE.test(g) && words.length < 2) return null;
    const w = words[0] || '';
    return looksLikeFirstName(w) ? properCase(w) : null;
  };
  const parts = n.split(/\s+(?:and|&|\+)\s+/i);
  if (parts.length === 2) {
    const a = pick(parts[0]);
    const b = pick(parts[1]);
    // Never fall through to the whole string: "Mr. Doe and Ms. Roe" would give "Doe".
    return a && b ? `${a} and ${b}` : (a || b || null);
  }
  return pick(n);
}

// True when a name addresses a person (also "Mr. Doe and Ms. Roe", which has no
// first name but is a person): not an entity, a role, a placeholder or an address.
function isPersonName(name) {
  const n = String(name || '').replace(/["“”]/g, '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || isOrganizationName(n) || /@/.test(n)) return false;
  if (!/\s/.test(n) && looksLikeAddress(n)) return false;
  if (personFirstNames(n)) return true;
  const words = n.replace(TITLE, '').split(/\s+(?:and|&|\+)\s+|\s+/i).map((w) => w.replace(TITLE, '').replace(/[.,]/g, '')).filter(Boolean);
  return TITLE.test(n) && words.length > 0 && words.every((w) => /^(mr|mrs|ms|dr|mx|miss)$/i.test(w) || looksLikeFirstName(w));
}

// The first candidate (in priority order) that is a real person's name.
function firstKnownName(candidates) {
  for (const c of [].concat(candidates || [])) {
    const f = personFirstNames(c);
    if (f) return f;
  }
  return null;
}

function greeting(nameOrCandidates, { casual = true } = {}) {
  const f = firstKnownName(nameOrCandidates);
  return f ? `${casual ? 'Hi' : 'Dear'} ${f},` : 'Hello,';
}

const sameAddr = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * Async: the first name of the human at an email address, under the rule's
 * priority: (a) the display name they wrote to us under (latest inbound mail
 * from that address), (b) the named contact person (contactNames, then a
 * contact on file with that email), (c) the display name we hold for the
 * address. Read-only. null when no person is known (greet "Hello,").
 */
async function resolveRecipientFirstName(supabase, address, { contactNames = [], displayName = null, senderNames = [] } = {}) {
  const addr = String(address || '').split(',')[0].trim().toLowerCase();
  const fromSenders = firstKnownName(senderNames);
  if (fromSenders) return fromSenders;
  if (supabase && addr && /@/.test(addr)) {
    try {
      const { data } = await supabase.from('email_messages').select('sender_name, sender_email, received_at')
        .eq('direction', 'inbound').ilike('sender_email', addr).not('sender_name', 'is', null)
        .order('received_at', { ascending: false }).limit(10);
      const f = firstKnownName((data || []).filter((m) => sameAddr(m.sender_email, addr) && !sameAddr(m.sender_name, addr)).map((m) => m.sender_name));
      if (f) return f;
    } catch (_) { /* fall through: a failed read only loses the personal greeting */ }
  }
  const fromContact = firstKnownName(contactNames);
  if (fromContact) return fromContact;
  if (supabase && addr && /@/.test(addr)) {
    try {
      const { data } = await supabase.from('contacts').select('preferred_name, full_name').ilike('primary_email', addr).limit(5);
      const f = firstKnownName((data || []).flatMap((c) => [c.preferred_name, c.full_name]));
      if (f) return f;
    } catch (_) { /* fall through */ }
  }
  if (displayName && !sameAddr(displayName, addr)) return personFirstNames(displayName);
  return null;
}

// "Dear Lennar Homes," / "Hi acc.permits," / "Hello Treasurer HOA," on the first
// line of a body. Captures the greeting word and the name.
const GREETING_LINE = /^(\s*)(Dear|Hi|Hello|Hey|Good (?:morning|afternoon|evening))\s+([^,\n]{1,120}),[ \t]*(\r?\n|$)/i;

/**
 * Re-greet a body whose opening addresses an entity, a role or an address.
 * A greeting that already names a person is left exactly as written.
 */
function repairGreeting(text, candidates = [], { casual = null } = {}) {
  const t = String(text || '');
  const m = GREETING_LINE.exec(t);
  if (!m) return t;
  const named = m[3].trim();
  if (/^there$/i.test(named) || isPersonName(named)) return t;
  const f = firstKnownName(candidates);
  const word = casual === null ? (/^dear$/i.test(m[2]) ? 'Dear' : 'Hi') : (casual ? 'Hi' : 'Dear');
  const line = f ? `${word} ${f},` : 'Hello,';
  return t.slice(0, m.index) + m[1] + line + m[4] + t.slice(m.index + m[0].length);
}

// The rule as instructions for a drafting model (letters, replies, cover notes).
const GREETING_RULE = 'GREETING: address the person you are writing to by their first name when a real person\'s name is known (the person who wrote to us, then the named contact on the application, then their email display name). Never greet a company or entity (for example a builder such as "Lennar Homes", or any name with LLC, Inc, Homes, Builders, Association, Trust or Management), a role label ("Treasurer", "Board") or an email address. If the applicant is a company and a person submitted it, greet that person. If no person\'s name is known, open with "Hello," and no name.';

module.exports = { isOrganizationName, isPersonName, personFirstNames, personFirstName: personFirstNames, firstKnownName, greeting, resolveRecipientFirstName, repairGreeting, GREETING_RULE };
