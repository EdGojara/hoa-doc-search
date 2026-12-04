// ============================================================================
// lib/legal/review_suggest.js — Legal Invoice Review suggestions (PURE)
// (Issue #9 step 2: draft-only)
// ----------------------------------------------------------------------------
// Turns an attorney invoice's lines into suggested review items (matters) and
// allocations, with the evidence behind every owner match. Deterministic and
// explainable: every suggestion lists what it saw. Nothing here writes.
// Tested in tests/test_legal_review_suggest.js.
//
// Rules (Issue #9, ChatGPT review):
//   - Match to PROPERTY + OWNER TENURE, never a name alone. A name only
//     corroborates an address or account match; name-only is low confidence
//     and needs review.
//   - Disagreement (address and account point at different properties, or the
//     name printed matches a former owner rather than the current one) is a
//     review condition, never an auto-match.
//   - Tenure is resolved against WHEN THE WORK WAS DONE, not the invoice date:
//     a date printed on the line wins; an invoice service period is a RANGE
//     that must sit wholly inside one owner period (a range across a sale is
//     unresolved, never collapsed to its end date). With
//     no defensible service date, an ownership change near the invoice date
//     makes the tenure "unresolved" (review), never silently "current".
//   - A former-owner period is surfaced as "former" and never suggested as a
//     charge to the current owner.
//   - Bankruptcy (on file, or named in the line text) is a hard review stop.
//   - Charge category: assessment/collection work → 'attorney_fee' (assessment-
//     related, §209.0063 priority); deed-restriction/violation work →
//     'attorney_fee_other'. Unclear → no category, review.
//   - Suggestions only: the reviewer decides; the posting slice is separate.
// ============================================================================
(function (root) {
  'use strict';

  var er = (typeof module !== 'undefined' && module.exports) ? require('../entity_resolution') : root.EntityResolution;

  var SUFFIX = '(?:Dr|Drive|St|Street|Ct|Court|Ln|Lane|Way|Rd|Road|Blvd|Boulevard|Cir|Circle|Pl|Place|Trl|Trail|Pkwy|Parkway|Ave|Avenue|Loop|Cv|Cove|Bnd|Bend|Pass|Run|Path|Xing|Crossing|Holw|Hollow|Ter|Terrace|Sq|Square|Pt|Point|Rdg|Ridge|Grv|Grove|Hts|Heights)';
  var ADDRESS_RE = new RegExp('\\b(\\d{3,6})\\s+((?:[A-Za-z][A-Za-z\'.-]*\\s+){0,4}' + SUFFIX + ')\\b\\.?', 'gi');
  var DAY = 86400000;

  // Keyword families. Order of evaluation matters: bankruptcy first (hard stop),
  // then association/corporate, then collection vs deed-restriction work.
  var BANKRUPTCY_RE = /\b(bankrupt\w*|chapter\s*(?:7|11|13)|trustee|discharge(?:d)?|automatic stay|proof of claim|dismissal\/discharge)\b/i;
  var COLLECTION_RE = /\b(collect\w*|delinquen\w*|assessment\w*|lien\w*|demand|foreclos\w*|judgment|abstract of judgment|lis pendens|account (?:history|balance|ledger)|ledger|debt|payment plan|original petition|citation|answer date|small claims)\b/i;
  var DEED_RESTRICTION_RE = /\b(deed restriction\w*|violation\w*|dccrs?|ccrs?|covenant\w*|10[\s-]?day|force(?:d)? (?:removal|mow)|self[\s-]?help|architectural|acc\b|arc\b|notice of alleged violation|tree)\b/i;
  var STATUS_REPORT_RE = /\b(?:prepar\w*|draft\w*|review\w*)?\s*(?:deed restriction |collections? |legal |monthly )?status reports?\b/i;
  var ASSOCIATION_RE = /\b(general matters?|board|management (?:company|agreement)|realmanage|agreement|governing documents?|bylaws|annual meeting|election|insurance|contract|opinion|status report|termination notice|meeting|budget|amendment|dumping|public street|county)\b/i;

  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

  // ---- evidence extraction from one line of text -----------------------------
  function extractEvidence(text) {
    var t = norm(text);
    var addresses = [];
    var m;
    ADDRESS_RE.lastIndex = 0;
    while ((m = ADDRESS_RE.exec(t))) {
      var raw = (m[1] + ' ' + m[2]).replace(/\.$/, '');
      var n = er.normalizeAddress(raw);
      if (n.canonical && !addresses.some(function (a) { return a.normalized === n.canonical; })) addresses.push({ raw: raw, normalized: n.canonical });
    }
    var numbers = [];
    (t.match(/\b[A-Za-z]{0,4}\d{6,12}\b/g) || []).forEach(function (x) { if (numbers.indexOf(x) < 0) numbers.push(x); });
    // "Surname, Given [& ...] - <address>" (Daughtry & Farine style).
    var name = null;
    var nm = t.match(/^([^-—]{3,80}?,[^-—]{1,60}?)\s*[-—]\s*\d{3,6}\s/);
    if (nm) name = nm[1].trim();
    return { text: t, addresses: addresses, numbers: numbers, name: name };
  }

  function classifyText(text) {
    var t = norm(text);
    var out = { bankruptcy: BANKRUPTCY_RE.test(t), category: null, association: false, reasons: [] };
    if (out.bankruptcy) out.reasons.push('mentions bankruptcy');
    var coll = COLLECTION_RE.test(t), drv = DEED_RESTRICTION_RE.test(t), assoc = ASSOCIATION_RE.test(t);
    if (coll && !drv) { out.category = 'attorney_fee'; out.reasons.push('collection / assessment work'); }
    else if (drv && !coll) { out.category = 'attorney_fee_other'; out.reasons.push('deed-restriction / violation work'); }
    else if (coll && drv) { out.reasons.push('mentions both collection and violation work'); }
    if (assoc && !coll && !drv) { out.association = true; out.reasons.push('association / corporate work'); }
    else if (STATUS_REPORT_RE.test(t)) { out.association = true; out.reasons.push('the attorney\u2019s status report for the association'); }
    return out;
  }

  // ---- context index ------------------------------------------------------------
  // ctx: { properties:[{id, street_address, unit, normalized_address, trusted_account_number, vantaca_account_id}],
  //        tenures:[{id, property_id, kind, start_date, end_date, origin}],
  //        owners:[{property_id, tenure_id, name}],
  //        bankruptcyPropertyIds:[...], legalStates:{property_id: state} }
  // Street-type words as the address normalizer spells them out. An address
  // printed without one ("1234 Sample Loch") is matched on number + street name
  // only when exactly one property in the community fits.
  // Full words as the normalizer writes them, plus abbreviations it leaves
  // alone (e.g. "Wy"), so "5678 Example Ridge Wy" meets "... Ridge Way".
  var STREET_TYPES = /\s(drive|court|street|lane|way|road|boulevard|circle|place|trail|parkway|avenue|loop|cove|bend|pass|run|path|crossing|hollow|terrace|square|point|ridge|grove|heights|dr|ct|st|ln|wy|rd|blvd|cir|pl|trl|pkwy|ave|cv|bnd|xing|holw|ter|sq|pt|rdg|grv|hts)$/;
  function stem(canonical) { return String(canonical || '').replace(STREET_TYPES, ''); }

  function buildIndex(ctx) {
    var byAddr = {}, byStem = {}, byAcct = {}, props = {}, tenures = {}, owners = {};
    (ctx.properties || []).forEach(function (p) {
      props[p.id] = p;
      var key = p.normalized_address || er.normalizeAddress(p.street_address).canonical;
      if (key) { (byAddr[key] = byAddr[key] || []).push(p.id); (byStem[stem(key)] = byStem[stem(key)] || []).push(p.id); }
      [p.trusted_account_number, p.vantaca_account_id].forEach(function (a) { if (a) (byAcct[String(a).toUpperCase()] = byAcct[String(a).toUpperCase()] || []).push(p.id); });
    });
    (ctx.tenures || []).forEach(function (t) { if (t.kind === 'owner') (tenures[t.property_id] = tenures[t.property_id] || []).push(t); });
    (ctx.owners || []).forEach(function (o) { (owners[o.property_id] = owners[o.property_id] || []).push(o); });
    return { byAddr: byAddr, byStem: byStem, byAcct: byAcct, props: props, tenures: tenures, owners: owners,
      bankrupt: new Set(ctx.bankruptcyPropertyIds || []), legal: ctx.legalStates || {} };
  }

  function dateMs(d) { return d ? Date.parse(String(d).slice(0, 10) + 'T12:00:00Z') : null; }

  // A backfilled tenure's start_date is when trustEd's records begin (often the
  // roster import date), not a sale. Unless a recorded prior period ends on or
  // before it, its real start is unknown: treat it as open-started and never as
  // an ownership change. Only a 'transfer' start (or a tenure with no origin
  // given) or a recorded end date is a change.
  function effectiveStart(t, list) {
    if (!t.start_date) return null;
    if (!t.origin || t.origin === 'transfer') return t.start_date;
    var s = dateMs(t.start_date);
    var predecessor = list.some(function (o) { return o !== t && o.end_date && dateMs(o.end_date) <= s; });
    return predecessor ? t.start_date : null;
  }

  // ---- service basis: WHEN was the work done? ---------------------------------------
  // 1) A date printed on the line/matter wins (source 'line_text'). One distinct
  //    date is a point; several are a range (earliest to latest). Only dates in
  //    a plausible window (two years before the invoice to a week after) count.
  // 2) Otherwise the invoice's service period, kept as a RANGE (a point only
  //    when start = end). Never collapsed to its end date.
  // 3) A period with only one bound says when billing ended, not when the work
  //    was done: treated as no service date (the conservative rule applies).
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  var DATE_RE = /\b(?:(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})|(\d{4})-(\d{2})-(\d{2})|(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4}))\b/gi;
  function iso(y, m, d) {
    y = Number(y); m = Number(m); d = Number(d);
    if (y < 100) y += 2000;
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) return null;
    return dt.toISOString().slice(0, 10);
  }
  function lineDates(text, invoiceDate) {
    var out = [], raws = [], m, inv = dateMs(invoiceDate);
    DATE_RE.lastIndex = 0;
    while ((m = DATE_RE.exec(String(text || '')))) {
      var d = m[1] ? iso(m[3], m[1], m[2]) : m[4] ? iso(m[4], m[5], m[6]) : iso(m[9], MONTHS[m[7].toLowerCase()], m[8]);
      if (!d) continue;
      if (inv && (dateMs(d) < inv - 730 * DAY || dateMs(d) > inv + 7 * DAY)) continue;
      if (out.indexOf(d) < 0) { out.push(d); raws.push(m[0]); }
    }
    var order = out.map(function (d, i) { return i; }).sort(function (a, b) { return out[a] < out[b] ? -1 : 1; });
    return { dates: order.map(function (i) { return out[i]; }), raws: order.map(function (i) { return raws[i]; }) };
  }
  function serviceBasis(invoice, text) {
    var ld = lineDates(text, invoice && invoice.invoice_date);
    if (ld.dates.length === 1) return { date: ld.dates[0], start: null, end: null, source: 'line_text', raw: ld.raws[0] };
    if (ld.dates.length > 1) return { date: null, start: ld.dates[0], end: ld.dates[ld.dates.length - 1], source: 'line_text', raw: ld.raws.join(', ') };
    var s = invoice && invoice.service_period_start, e = invoice && invoice.service_period_end;
    if (s && e) {
      if (s === e) return { date: s, start: null, end: null, source: 'invoice_service_period' };
      if (e < s) return { date: null, start: null, end: null, source: 'none', note: 'the invoice service period ends before it starts; treated as no service date' };
      return { date: null, start: s, end: e, source: 'invoice_service_period' };
    }
    if (s || e) return { date: null, start: null, end: null, source: 'none', note: 'the invoice shows only one end of its service period (' + (s || e) + '), not when the work was done; treated as no service date' };
    return { date: null, start: null, end: null, source: 'none' };
  }
  function describeBasis(b) {
    if (!b || b.source === 'none') return (b && b.note) || 'no service date on the line or the invoice';
    var src = b.source === 'line_text' ? 'printed on the line' + (b.raw ? ' (“' + b.raw + '”)' : '') : b.source === 'staff' ? 'entered by staff' : b.source === 'pdf_entry' ? 'the dates of the attorney’s time and expense entries on the invoice PDF' : 'the invoice service period';
    return (b.date ? 'service date ' + b.date : 'service period ' + b.start + ' to ' + b.end) + ', from ' + src;
  }

  // Which owner tenure covers the work? `svc` is the service basis:
  //   a point  { date }            (or a bare 'YYYY-MM-DD' string)
  //   a range  { start, end }      the WHOLE range must sit inside one owner
  //                                period; a range that crosses a sale, or
  //                                that no single period covers, is unresolved
  //                                (never collapsed to its end date)
  //   null                         no service date: an ownership change within
  //                                180 days of the invoice date is unresolved
  function resolveTenure(ix, propertyId, svc, invoiceDate) {
    var list = (ix.tenures[propertyId] || []).slice();
    if (!list.length) return { tenure_id: null, match: 'unresolved', reason: 'no ownership history on file for this property' };
    var current = list.filter(function (t) { return !t.end_date; })[0] || null;
    if (typeof svc === 'string') svc = { date: svc };
    if (svc && (svc.date || (svc.start && svc.end))) {
      var from = dateMs(svc.date || svc.start), to = dateMs(svc.date || svc.end);
      var what = svc.date ? 'the service date (' + svc.date + ')' : 'the whole service period (' + svc.start + ' to ' + svc.end + ')';
      var hit = list.filter(function (t) { var st = effectiveStart(t, list); return (!st || dateMs(st) <= from) && (!t.end_date || dateMs(t.end_date) >= to); });
      if (hit.length > 1) return { tenure_id: null, match: 'unresolved', reason: 'more than one ownership period covers ' + what };
      if (!hit.length) {
        var touches = list.filter(function (t) { var st = effectiveStart(t, list); return (!st || dateMs(st) <= to) && (!t.end_date || dateMs(t.end_date) >= from); });
        return { tenure_id: null, match: 'unresolved', reason: touches.length > 1 ? 'the service period (' + svc.start + ' to ' + svc.end + ') crosses an ownership change; decide which owner each part belongs to'
          : 'no ownership period on file covers ' + what };
      }
      if (hit[0].end_date) return { tenure_id: hit[0].id, match: 'former', reason: what + ' falls in a former owner’s period (ended ' + hit[0].end_date + '); never charged to the current owner' };
      return { tenure_id: hit[0].id, match: 'current', reason: what + ' falls in the current owner’s period' };
    }
    if (!current) return { tenure_id: null, match: 'unresolved', reason: 'no current owner on file' };
    var inv = dateMs(invoiceDate) || Date.now();
    var recentChange = list.some(function (t) {
      var st = effectiveStart(t, list);
      return (st && inv - dateMs(st) <= 180 * DAY && inv - dateMs(st) >= -30 * DAY)
        || (t.end_date && inv - dateMs(t.end_date) <= 180 * DAY && inv - dateMs(t.end_date) >= -30 * DAY);
    });
    if (recentChange) return { tenure_id: null, match: 'unresolved', reason: 'no service date on the invoice, and ownership changed within 180 days of the invoice date' };
    return { tenure_id: current.id, match: 'current', reason: 'no service date on the invoice; no ownership change within 180 days, so the current owner' };
  }

  function namesOn(ix, propertyId, tenureId) {
    return (ix.owners[propertyId] || []).filter(function (o) { return !tenureId || o.tenure_id === tenureId; }).map(function (o) { return o.name; }).filter(Boolean);
  }
  // Names on file are messy (suffix in the middle, two owners joined with a
  // slash, one contact holding both spouses), so compare tokens, not strings.
  //   'match'    a printed surname AND its given name (or its initial) are on file
  //   'partial'  a printed surname is on file; the given name isn't confirmed
  //   'mismatch' no printed surname is on file at all
  var NOISE = { jr: 1, sr: 1, ii: 1, iii: 1, iv: 1, mr: 1, mrs: 1, ms: 1, dr: 1, et: 1, al: 1, and: 1, the: 1, estate: 1, of: 1, trust: 1 };
  function tokens(s) {
    return String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(function (w) { return w && !NOISE[w]; });
  }
  // "Last, First [M.][, Jr.] & Last2, First2" or "Last, First & First2" (shared surname).
  function printedPeople(printed) {
    var firstSurname = null;
    return String(printed).split(/\s*&\s*/).map(function (p) {
      var bits = p.split(',');
      var surname = bits.length > 1 ? tokens(bits[0]) : [];
      var given = tokens(bits.length > 1 ? bits.slice(1).join(' ') : bits[0]);
      // No comma and no earlier surname to share ("Testerly-Farrow", "Pemberton"): the
      // order is unknown, so every word is a candidate surname and no given
      // name is claimed, so it can only ever be 'partial'.
      if (!surname.length && !firstSurname) return { surname: given, given: [], loose: true };
      if (!surname.length) surname = firstSurname;
      else if (!firstSurname) firstSurname = surname;
      return { surname: surname, given: given };
    }).filter(function (x) { return x.surname.length; });
  }
  function nameVerdict(printed, names) {
    if (!printed || !names.length) return null;
    if (names.some(function (n) { return er.namesAreEquivalent(printed, n); })) return 'match';
    var onFile = [];
    names.forEach(function (n) { onFile = onFile.concat(tokens(n)); });
    var has = function (w) { return onFile.indexOf(w) >= 0; };
    var verdict = 'mismatch';
    printedPeople(printed).forEach(function (p) {
      if (!p.surname.some(has)) return;
      if (p.loose) { if (verdict !== 'match') verdict = 'partial'; return; }
      var g = p.given[0];
      if (g && (has(g) || has(g[0]))) verdict = 'match';   // full given name, or the initial on file ("M. Naylor")
      else if (verdict !== 'match') verdict = 'partial';
    });
    return verdict;
  }

  // ---- match one line's evidence to a property ----------------------------------
  function matchProperty(ix, ev) {
    var addrHits = [], acctHits = [];
    var stemmed = [];
    ev.addresses.forEach(function (a) {
      var hits = ix.byAddr[a.normalized] || [];
      if (!hits.length && ix.byStem) {
        // Read the printed words both ways: as the whole street name with the
        // type left off ("9903 Fixture Bend" for "... Bend Court"), and with a
        // trailing type word removed ("... Ridge Wy" for "... Ridge Way").
        var cand = (ix.byStem[a.normalized] || []).concat(ix.byStem[stem(a.normalized)] || []).filter(function (v, i, arr) { return arr.indexOf(v) === i; });
        if (cand.length === 1) { hits = cand; stemmed.push(a); }
      }
      hits.forEach(function (id) { if (addrHits.indexOf(id) < 0) addrHits.push(id); });
    });
    ev.numbers.forEach(function (n) { (ix.byAcct[String(n).toUpperCase()] || []).forEach(function (id) { if (acctHits.indexOf(id) < 0) acctHits.push(id); }); });
    var evidence = [];
    ev.addresses.forEach(function (a) {
      var viaStem = stemmed.indexOf(a) >= 0;
      evidence.push({ kind: 'address', value: a.raw + (viaStem ? ' (street type missing or abbreviated; the only property in the community with that number and street name)' : ''), matched: viaStem ? 1 : (ix.byAddr[a.normalized] || []).length });
    });
    ev.numbers.forEach(function (n) { if (ix.byAcct[String(n).toUpperCase()]) evidence.push({ kind: 'account', value: n, matched: ix.byAcct[String(n).toUpperCase()].length }); });
    if (ev.name) evidence.push({ kind: 'name', value: ev.name });

    if (addrHits.length > 1) return { property_id: null, conflict: 'the address matches more than one property', evidence: evidence };
    if (acctHits.length > 1) return { property_id: null, conflict: 'the account number matches more than one property', evidence: evidence };
    if (addrHits.length && acctHits.length && addrHits[0] !== acctHits[0]) return { property_id: null, conflict: 'the address and the account number point at different properties', evidence: evidence };
    var pid = addrHits[0] || acctHits[0] || null;
    return { property_id: pid, via: { address: !!addrHits.length, account: !!acctHits.length }, evidence: evidence };
  }

  // ---- decide one allocation suggestion for a property match --------------------
  // basis: a service basis from serviceBasis() (or a bare date string).
  function assess(ix, match, ev, cls, basis, invoiceDate) {
    var reasons = [];
    var a = { property_id: match.property_id || null, tenure_id: null, tenure_match: 'not_applicable', confidence: 'none',
      bankruptcy_stop: !!cls.bankruptcy, charge_category: cls.category, classification: 'needs_review', evidence: match.evidence.slice() };
    if (match.conflict) { reasons.push(match.conflict); a.evidence.push({ kind: 'conflict', value: match.conflict }); }
    if (a.property_id) {
      var b = typeof basis === 'string' ? { date: basis, source: 'staff' } : basis;
      var t = resolveTenure(ix, a.property_id, b && b.source !== 'none' ? b : null, invoiceDate);
      a.tenure_id = t.tenure_id; a.tenure_match = t.match;
      a.evidence.push({ kind: 'service_basis', value: describeBasis(b) });
      a.evidence.push({ kind: 'tenure', value: t.reason });
      var currentNames = namesOn(ix, a.property_id, t.match === 'current' ? t.tenure_id : null);
      var anyNames = namesOn(ix, a.property_id, null);
      var verdict = ev.name ? nameVerdict(ev.name, t.match === 'current' ? currentNames : anyNames) : null;
      var nameOk = verdict === 'match' ? true : verdict === 'mismatch' ? false : null;
      if (verdict) a.evidence.push({ kind: 'name_check', value: verdict === 'match' ? 'the printed name matches the owner on file'
        : verdict === 'partial' ? 'the printed surname matches the owner on file; the given name could not be confirmed'
        : 'the printed name does not match the owner on file for this period' });
      if (ix.bankrupt.has(a.property_id)) { a.bankruptcy_stop = true; a.evidence.push({ kind: 'bankruptcy', value: 'bankruptcy on file for this property' }); }
      if (ix.legal[a.property_id]) a.evidence.push({ kind: 'legal_status', value: ix.legal[a.property_id].replace(/_/g, ' ') });

      var corroborated = (match.via.address && match.via.account) || ((match.via.address || match.via.account) && nameOk === true)
        // A minor name variation (surname matches, given name formatted differently) does not
        // need a person when the address or account, the current owner and the attorney's
        // case reference naming the owner all agree (Ed 2026-10-12).
        || ((match.via.address || match.via.account) && verdict === 'partial' && t.match === 'current' && a.evidence.some(function (e) { return e && e.kind === 'pdf_matter'; }));
      a.confidence = corroborated ? 'high' : nameOk === false ? 'low' : 'medium';
      if (nameOk === false) reasons.push('the printed name does not match the owner on file');
      if (t.match !== 'current') reasons.push(t.reason);
      if (a.bankruptcy_stop) reasons.push('bankruptcy: hard stop for legal review');
      if (!a.charge_category) reasons.push('the work type (collection vs deed restriction) is not clear from the text');
      if (!reasons.length && a.confidence !== 'low') a.classification = 'homeowner_recoverable';
    } else if (cls.association) {
      a.classification = 'association_legal_expense'; a.confidence = 'medium'; a.charge_category = null;
      if (!a.evidence.some(function (e) { return e.kind === 'work_type'; })) a.evidence.push({ kind: 'work_type', value: 'association / corporate work, no property named: supported by the line text' });
      if (a.bankruptcy_stop) { a.classification = 'needs_review'; reasons.push('bankruptcy: hard stop for legal review'); }
    } else {
      reasons.push(match.conflict ? match.conflict : 'no property or account named on this line; check the invoice PDF for the matter');
    }
    if (a.classification !== 'homeowner_recoverable') a.charge_category = a.classification === 'association_legal_expense' ? null : a.charge_category;
    if (a.classification === 'needs_review' && a.property_id == null) a.charge_category = null;
    a.review_reasons = reasons;
    return a;
  }

  // ---- evidence from the attorney's PDF (step 2b) ---------------------------------
  // ctx.extraction = { id, matters, line_map } is present ONLY for an extraction
  // that reconciled to the payable (lib/legal/pdf_matters.js 'valid'). A matter
  // supplies what the AP line text lacks: the property address, the owner
  // account, the parties, the work type (from its heading / title) and the
  // dates of its time and expense entries (never dates merely mentioned).
  var WORK = {
    collection: { category: 'attorney_fee', reason: 'collection work (invoice PDF)' },
    deed_restriction: { category: 'attorney_fee_other', reason: 'deed-restriction work (invoice PDF)' },
  };
  function matterEvidence(m) {
    var addresses = [];
    var addAddr = function (raw) {
      var n = raw ? er.normalizeAddress(raw).canonical : null;
      if (n && !addresses.some(function (a) { return a.normalized === n; })) addresses.push({ raw: raw, normalized: n });
    };
    addAddr(m.property_address);
    extractEvidence(m.title || '').addresses.forEach(function (a) { addAddr(a.raw); });
    return { text: norm(m.title), addresses: addresses, numbers: m.owner_account_number ? [m.owner_account_number] : [],
      name: m.parties && m.parties.length ? m.parties.join(' & ') : null };
  }
  // The model's work-type label is EVIDENCE, not authority (ChatGPT review):
  // the charge category it implies decides owner-charge treatment and
  // statutory priority, so the label is checked against the printed heading,
  // title and entry text:
  //   supported      the text points the same way → category suggested
  //   unsupported    the text says nothing either way → category suggested,
  //                  flagged "model label only: confirm before posting"
  //   contradicted   the text points the other way → no category, review
  // A future posting step must never treat an unsupported label as enough.
  var HEAD_COLLECTION = /\b(collection|cltn|lien|assessment|delinquen)/i;
  var HEAD_DRV = /\b(deed restriction|violation|covenant|architectural)/i;
  var HEAD_GENERAL = /\b(general|corporate|hoa representation|association matters?|board)\b/i;
  function workTypeSupport(m) {
    var heading = [m.section_heading, m.title].filter(Boolean).join(' | ');
    var entries = (m.entries || []).map(function (e) { return e.description; }).join(' | ');
    var textCls = classifyText(heading + ' | ' + entries);
    var headColl = HEAD_COLLECTION.test(heading), headDrv = HEAD_DRV.test(heading);
    var textSays = headColl && !headDrv ? 'attorney_fee' : headDrv && !headColl ? 'attorney_fee_other' : textCls.category;
    var where = headColl || headDrv ? 'the heading / title' : 'the entry text';
    if (m.work_type === 'general') {
      // An association / corporate matter: supported by a general-matter
      // heading or title, or by entry text that reads as association work;
      // contradicted when the matter names a homeowner or a property, or its
      // text reads as collection / deed-restriction work with no general
      // heading; otherwise the model's label only.
      var names = (m.parties && m.parties.length) || m.property_address || m.owner_account_number;
      if (names) return { support: 'contradicted', textCls: textCls, note: 'contradicted: the matter names a homeowner or a property' };
      if (HEAD_GENERAL.test(heading)) return { support: 'supported', textCls: textCls, note: 'supported by the heading / title' };
      if (textCls.association && !textCls.category) return { support: 'supported', textCls: textCls, note: 'supported by the entry text' };
      if (textSays) return { support: 'contradicted', textCls: textCls, note: 'contradicted by ' + where + ', which reads as ' + (textSays === 'attorney_fee' ? 'collection' : 'deed-restriction') + ' work' };
      return { support: 'unsupported', textCls: textCls, note: 'the model’s label only; the heading and entry text don’t confirm it (confirm before any posting)' };
    }
    if (!WORK[m.work_type]) return { support: null, textCls: textCls };
    var want = WORK[m.work_type].category;
    if (textSays === want) return { support: 'supported', textCls: textCls, note: 'supported by ' + where };
    if (textSays && textSays !== want) return { support: 'contradicted', textCls: textCls, note: 'contradicted by ' + where + ', which reads as ' + (textSays === 'attorney_fee' ? 'collection' : 'deed-restriction') + ' work' };
    return { support: 'unsupported', textCls: textCls, note: 'the model’s label only; the heading and entry text don’t confirm it (confirm before any posting)' };
  }
  function matterClass(m) {
    var wt = workTypeSupport(m);
    var textCls = wt.textCls;
    var out = { bankruptcy: m.work_type === 'bankruptcy' || textCls.bankruptcy, category: null, association: false, reasons: [], work_type_support: wt.support };
    // A general matter the firm files under collections / deed restrictions
    // (e.g. D&F 2706.0001 "General Matters (Deed Restrictions)") that names no
    // homeowner or property and whose work is the attorney's status report for
    // the board is association work, not an enforcement charge to anyone (#278001).
    var named = (m.parties && m.parties.length) || m.property_address || m.owner_account_number;
    var entryText = (m.entries || []).map(function (e) { return e.description; }).join(' | ');
    if (WORK[m.work_type] && !named && HEAD_GENERAL.test(m.title || '') && STATUS_REPORT_RE.test(entryText || m.title || '') && !out.bankruptcy) {
      out.association = true; out.reasons.push('general matter: the attorney\u2019s status report for the association (invoice PDF)');
      out.evidence = { kind: 'work_type', value: 'general / association matter per the invoice PDF: supported by the title (' + (m.title || '') + ') and the status-report entry; no homeowner or property named' };
      return out;
    }
    if (WORK[m.work_type]) {
      if (wt.support !== 'contradicted') { out.category = WORK[m.work_type].category; out.reasons.push(WORK[m.work_type].reason); }
      out.evidence = { kind: 'work_type', value: (m.work_type === 'collection' ? 'collection' : 'deed-restriction') + ' work per the invoice PDF: ' + wt.note };
    }
    else if (m.work_type === 'general') {
      // A contradicted association label is not treated as association work:
      // it falls to a homeowner-vs-association decision (a hard exception).
      if (wt.support !== 'contradicted') { out.association = true; out.reasons.push('general / association matter (invoice PDF)'); }
      out.evidence = { kind: 'work_type', value: 'general / association matter per the invoice PDF: ' + wt.note };
    }
    else if (m.work_type === 'bankruptcy') out.reasons.push('bankruptcy matter (invoice PDF)');
    else { out.category = textCls.category; out.association = textCls.association; out.reasons = textCls.reasons; }
    if (out.bankruptcy && out.reasons.indexOf('mentions bankruptcy') < 0) out.reasons.push('mentions bankruptcy');
    return out;
  }
  function pdfNote(m) {
    return { kind: 'pdf_matter', value: 'invoice PDF' + (m.matter_ref ? ' matter ' + m.matter_ref : '') + ': ' + (m.title || 'untitled') + (m.section_heading ? ' (' + m.section_heading + ')' : '') };
  }

  // Signals for one item built from these AP lines. Used by the suggestions AND
  // by the server's draft save, so the two can never disagree.
  //   lines: [{ id, description }]   extraction: ctx.extraction or null
  function itemSignals(ix, invoice, lines, extraction) {
    lines = lines || [];
    var text = lines.map(function (l) { return norm(l.description); }).join(' | ');
    var mapped = extraction ? lines.map(function (l) { return extraction.line_map[l.id]; }) : [];
    var idxs = mapped.filter(function (v, i, a) { return v != null && a.indexOf(v) === i; });
    var allMapped = !!extraction && lines.length > 0 && mapped.every(function (v) { return v != null; });
    if (allMapped && idxs.length === 1) {
      var m = extraction.matters[idxs[0]];
      var ev = matterEvidence(m);
      var match = matchProperty(ix, ev);
      match.evidence.unshift(pdfNote(m));
      var cls = matterClass(m);
      if (cls.evidence) match.evidence.splice(1, 0, cls.evidence);
      var basis = m.service_basis && m.service_basis.source === 'pdf_entry' ? m.service_basis : serviceBasis(invoice, text);
      return { text: text, ev: ev, cls: cls, match: match, basis: basis, matter_ref: m.matter_ref || null, extraction_id: extraction.id || null };
    }
    var ev2 = extractEvidence(text);
    var match2 = matchProperty(ix, ev2);
    var basis2 = serviceBasis(invoice, text);
    if (allMapped && idxs.length > 1) {
      // Lines from more than one PDF matter were combined by staff: the dates
      // span all of those matters' entries; identity comes from the line text.
      var ds = [];
      idxs.forEach(function (k) { var b = extraction.matters[k].service_basis || {}; [b.date, b.start, b.end].forEach(function (d) { if (d) ds.push(d); }); });
      ds.sort();
      if (ds.length) basis2 = ds[0] === ds[ds.length - 1] ? { date: ds[0], start: null, end: null, source: 'pdf_entry' } : { date: null, start: ds[0], end: ds[ds.length - 1], source: 'pdf_entry' };
      match2.evidence.unshift({ kind: 'pdf_matter', value: 'these lines come from ' + idxs.length + ' different matters on the invoice PDF' });
    }
    return { text: text, ev: ev2, cls: classifyText(text), match: match2, basis: basis2, matter_ref: null, extraction_id: allMapped ? extraction.id || null : null };
  }

  // ---- whole invoice ---------------------------------------------------------------
  // invoice: { total_cents, invoice_date, service_period_start, service_period_end }
  // lines:   [{ id, description, amount_cents }]
  // ctx.extraction (optional): a validated PDF extraction (see above).
  function suggestReview(invoice, lines, ctx) {
    var ix = buildIndex(ctx || {});
    var extraction = ctx && ctx.extraction && ctx.extraction.line_map ? ctx.extraction : null;
    var groups = []; var byProp = {};
    (lines || []).forEach(function (l) {
      if (!Number(l.amount_cents)) return;
      var mi = extraction ? extraction.line_map[l.id] : null;
      if (mi != null) {
        var mk = 'm:' + mi;
        if (!byProp[mk]) { byProp[mk] = { lines: [], source_line_ids: [], texts: [], amount_cents: 0, pdf: true }; groups.push(byProp[mk]); }
        byProp[mk].lines.push(l); byProp[mk].source_line_ids.push(l.id); byProp[mk].texts.push(norm(l.description)); byProp[mk].amount_cents += Number(l.amount_cents);
        return;
      }
      var ev = extractEvidence(l.description);
      var cls = classifyText(l.description);
      var match = matchProperty(ix, ev);
      var key = match.property_id && !match.conflict ? 'p:' + match.property_id : 'l:' + l.id;
      if (!byProp[key]) {
        byProp[key] = { lines: [], source_line_ids: [], texts: [], amount_cents: 0, ev: ev, cls: cls, match: match };
        groups.push(byProp[key]);
      } else {
        // Merge classification signals across the lines of one matter.
        var g = byProp[key];
        g.cls = { bankruptcy: g.cls.bankruptcy || cls.bankruptcy, category: g.cls.category || cls.category, association: g.cls.association && cls.association, reasons: g.cls.reasons.concat(cls.reasons) };
        if (!g.ev.name && ev.name) g.ev = ev;
      }
      byProp[key].lines.push(l);
      byProp[key].source_line_ids.push(l.id);
      byProp[key].texts.push(norm(l.description));
      byProp[key].amount_cents += Number(l.amount_cents);
    });
    var items = groups.map(function (g, i) {
      var text = g.texts.join(' | ');
      var sig = g.pdf ? itemSignals(ix, invoice, g.lines, extraction) : null;
      var basis = sig ? sig.basis : serviceBasis(invoice, text);
      var alloc = sig ? assess(ix, sig.match, sig.ev, sig.cls, basis, invoice.invoice_date) : assess(ix, g.match, g.ev, g.cls, basis, invoice.invoice_date);
      alloc.amount_cents = g.amount_cents;
      alloc.suggested = true;
      return {
        sort_order: i, source_line_ids: g.source_line_ids, source_text: text.slice(0, 2000),
        matter_ref: sig ? sig.matter_ref : null, extraction_id: sig ? sig.extraction_id : null, amount_cents: g.amount_cents, service_date: basis.date, service_period_start: basis.start,
        service_period_end: basis.end, service_date_source: basis.source, service_basis: describeBasis(basis),
        allocations: [alloc],
      };
    });
    return { items: items, reconciliation: reconcile(invoice.total_cents, items) };
  }

  // ---- exception-based approval (Ed, 2026-09-29) ------------------------------------
  // Trusted does the review; a person sees only what needs a decision. An item
  // is ACCEPTED only when every guardrail passes; otherwise it is an EXCEPTION
  // with its reasons. Two kinds of reasons:
  //   hard  a decision is missing or unsafe: the split doesn't add up, it still
  //         "needs review", bankruptcy stop, the owner at the time of the work
  //         isn't confirmed, a homeowner charge with no property or category.
  //         Only changing the item clears these.
  //   soft  the evidence is thinner than "high and supported": a medium / low
  //         owner match, a work type that is the model's label only or that
  //         the printed text contradicts. A person's recorded confirmation
  //         (evidence kind 'staff_confirmed') clears these; nothing else does.
  // Works on suggestions and on saved drafts alike (stored fields only).
  function hasEvidence(a, kind, re) { return (a.evidence || []).some(function (e) { return e && e.kind === kind && (!re || re.test(String(e.value || ''))); }); }
  // What clears a SOFT exception (Ed 2026-10-12): a person's confirmation, or an agent's
  // recorded determination (Emma, Amanda, Kat) that states its basis with high confidence
  // (evidence kind 'agent_determination' { agent, basis, confidence }). A bare "confirmed"
  // stamped by an AI account, with no basis, is not a determination. Hard exceptions
  // (bankruptcy, owner period, missing property or category) are never cleared this way.
  var AI_ACTOR = /(claude|ai-review|-ai@|(^|[^a-z0-9._-])(kat|emma|amanda|annie|claire|paige|tessa|miranda|reese)@)/i;
  function humanConfirmed(a) { return (a.evidence || []).some(function (e) {
    if (!e) return false;
    if (e.kind === 'staff_confirmed') return !AI_ACTOR.test(String(e.value || ''));
    return e.kind === 'agent_determination' && e.confidence === 'high' && String(e.basis || e.value || '').trim().length >= 20;
  }); }
  // Identity established on stored evidence (same rule as assess): the soft "medium
  // confidence" reason does not apply to a draft saved before the rule existed.
  function identityEstablished(a) {
    var ev = a.evidence || [];
    var place = ev.some(function (e) { return e && (e.kind === 'address' || e.kind === 'account') && e.matched !== 0; });
    return place && a.tenure_match === 'current' && ev.some(function (e) { return e && e.kind === 'pdf_matter'; })
      && ev.some(function (e) { return e && e.kind === 'name_check' && /surname matches|name matches/.test(String(e.value || '')); });
  }
  // Dismissed bankruptcy (Ed 2026-12-04): "a dismissed bankruptcy should not automatically prevent billing. Have Kat
  // evaluate the actual circumstances and applicable restrictions." Kat's recorded evaluation on the allocation
  // (evidence kind 'kat_bankruptcy_evaluation' { agent, status: 'dismissed', conclusion: 'permitted', basis,
  // restrictions }) lets that one owner charge post. An ACTIVE bankruptcy (automatic stay) is never cleared this way:
  // a bankruptcy open on file for the property, or a case Amanda found active, stays a hold.
  function bankruptcyActive(a) {
    return hasEvidence(a, 'bankruptcy', /on file for this property/) || /active bankruptcy/i.test(String((a && a.note) || ''));
  }
  function katBankruptcyEvaluation(a) {
    return (a.evidence || []).filter(function (e) { return e && e.kind === 'kat_bankruptcy_evaluation'; }).pop() || null;
  }
  function bankruptcyCleared(a) {
    var e = katBankruptcyEvaluation(a);
    return !!e && e.status === 'dismissed' && e.conclusion === 'permitted' && String(e.basis || '').trim().length >= 20 && !bankruptcyActive(a);
  }
  function triageItem(it) {
    var hard = [], soft = [];
    var allocs = (it && it.allocations) || [];
    var sum = allocs.reduce(function (s, a) { return s + Number(a.amount_cents || 0); }, 0);
    if (!allocs.length) hard.push('no decision recorded');
    else if (sum !== Number(it.amount_cents)) hard.push('the split does not add up to the item amount');
    allocs.forEach(function (a) {
      var mine = [];
      if (a.classification === 'needs_review') {
        var am = amandaOutcome(a);
        var why = (a.review_reasons || []).filter(function (r) { return !/^bankruptcy/.test(r); });
        hard.push(am ? am.reason : why.length ? why[0] : 'needs a decision: homeowner or association');
      }
      // Bankruptcy stops any charge to the owner. Leaving the cost with the
      // association (Ed 2026-10-11: bankruptcy work stays association expense
      // unless authority permits recovery) is allowed once a person confirms it.
      if (a.bankruptcy_stop) {
        if (a.classification === 'association_legal_expense') mine.push('bankruptcy matter: confirm it stays association expense');
        else if (bankruptcyActive(a)) hard.push('active bankruptcy: automatic stay, no owner charge');
        else if (!bankruptcyCleared(a)) hard.push('bankruptcy: needs Kat’s recorded evaluation of the case status and any restrictions');
      }
      // Bedrock pays only on documented evidence, never as a default.
      if (a.classification === 'bedrock_corporate' && !(a.note && String(a.note).trim().length >= 10)) {
        hard.push('Bedrock responsibility needs the evidence written in the note');
      }
      if (a.classification === 'homeowner_recoverable') {
        if (!a.property_id) hard.push('a homeowner charge with no property');
        if (a.tenure_match !== 'current') hard.push('the owner at the time of the work is not confirmed');
        if (!a.charge_category) hard.push('no charge category');
        if (a.suggested !== false && a.confidence !== 'high' && !identityEstablished(a)) mine.push('owner match is ' + (a.confidence || 'none') + ' confidence');
      }
      if (hasEvidence(a, 'work_type', /model’s label only/)) mine.push('the work type is the model’s label only');
      if (hasEvidence(a, 'work_type', /contradicted/)) mine.push('the work type conflicts with the heading or entries');
      // An association expense is accepted only on printed support (heading,
      // title, entries or line text), never merely because no property is named.
      // The attorney's own matter title ("General Matters") is printed support too (Ed 2026-10-12).
      if (a.classification === 'association_legal_expense' && !hasEvidence(a, 'work_type', /supported by/) && !hasEvidence(a, 'pdf_matter', /general matters?/i)) {
        mine.push('association treatment has no printed support (the model’s label only)');
      }
      if (!humanConfirmed(a)) soft = soft.concat(mine);
    });
    var uniq = function (xs) { return xs.filter(function (x, i) { return xs.indexOf(x) === i; }); };
    hard = uniq(hard); soft = uniq(soft);
    return { status: hard.length || soft.length ? 'exception' : 'accepted', hard: hard, soft: soft, reasons: hard.concat(soft), confirmable: !hard.length && soft.length > 0 };
  }
  // Amanda's outcome on an allocation, from her note ("Amanda (AI): NEEDS
  // DECISION - <reason>. ..."), or null when she has not written one.
  var OUTCOME_RE = /^Amanda \(AI\): (READY FOR APPROVAL|NEEDS INFORMATION|NEEDS DECISION) - (.+?)\.(?= Work type:| Limitation:| Decision:| Missing:| Verified:|$)/;
  function amandaOutcome(a) {
    var m = OUTCOME_RE.exec(String((a && a.note) || ''));
    if (!m) return null;
    return { state: m[1] === 'READY FOR APPROVAL' ? 'ready' : m[1] === 'NEEDS INFORMATION' ? 'needs_information' : 'needs_decision', reason: m[2],
      limitation: (/ Limitation: (.+?)(?: Decision:| Missing:| Verified:|$)/.exec(a.note) || [])[1] || null };
  }
  // One of three states for an invoice item (Ed 2026-10-11), replacing a bare
  // exception count:
  //   ready             complete and verified; the owner approves it
  //   needs_information specific evidence is missing from accessible records
  //   needs_decision    a genuine legal / accounting / policy judgment
  // Missing records (a work type, a property, a notice) are information; a
  // bankruptcy, an ownership or split question, a Bedrock charge, a possible
  // duplicate or a confirmation of a weaker match are decisions.
  var INFO_RE = /work type|no property|no charge category|not found|not on file|missing|not established|check the invoice PDF/i;
  function decisionOf(it) {
    var t = triageItem(it);
    if (t.status === 'accepted') {
      var lim = (it.allocations || []).map(amandaOutcome).filter(function (o) { return o && o.limitation; }).map(function (o) { return o.limitation; });
      return { state: 'ready', reason: null, limitation: lim[0] || null };
    }
    var outs = (it.allocations || []).map(amandaOutcome).filter(Boolean);
    var dec = outs.filter(function (o) { return o.state === 'needs_decision'; })[0];
    if (dec) return { state: 'needs_decision', reason: dec.reason };
    if (t.hard.some(function (r) { return /bankrupt|owner|split|Bedrock|former|period|conflict|name does not match/i.test(r); })) return { state: 'needs_decision', reason: t.hard[0] };
    var info = outs.filter(function (o) { return o.state === 'needs_information'; })[0];
    if (info) return { state: 'needs_information', reason: info.reason };
    if (t.hard.length && t.hard.every(function (r) { return INFO_RE.test(r); })) return { state: 'needs_information', reason: t.hard[0] };
    if (t.hard.length) return { state: 'needs_decision', reason: t.hard[0] };
    return { state: 'needs_decision', reason: 'confirm: ' + t.soft[0] };
  }

  // What the owner reads on the ledger for a legal bill-back: one charge per
  // invoice and category. attorney_fee = collections work, attorney_fee_other =
  // deed-restriction work (Ed 2026-10-11, PR #126).
  var CHARGE_LABEL = { attorney_fee: 'Legal Fees - Collections', attorney_fee_other: 'Legal Fees - DRV Enforcement' };
  // What the homeowner reads on the ledger, portal and statement (Ed 2026-10-20):
  //   "Legal Fees - Collections: Payment processing (Attorney Inv. 283101)"
  // The service is a phrase from a FIXED catalogue, chosen from the invoice line's
  // text; the line's own words are never copied. Attorney line text carries names,
  // addresses, docket detail and work product ("review of docket & defendant
  // answers"), which never belongs on a homeowner statement. The reference is the
  // invoice's ACTUAL number, cleaned of anything that is not a reference character;
  // with none, no reference is shown (and staff are told elsewhere), never invented.
  var SERVICE_RULES = [
    { re: /court\s+(?:filing\s+)?fee|filing\s+fee|recording\s+fee/i, phrase: 'Court and recording fees', kind: 'cost' },
    { re: /process(?:\s*\/\s*|\s+and\s+)?(?:delivery|server|service)\s*fee|process\s+server|service\s+of\s+(?:process|citation)|citation\s+fee|delivery\s+fee/i, phrase: 'Delivery of legal notices', kind: 'cost' },
    { re: /payment\s+plan/i, phrase: 'Payment plan administration', kind: 'service' },
    { re: /process(?:ed|ing)?\s+payment|payment\s+process|record(?:ed|ing)?\s+payment|apply\s+payment/i, phrase: 'Payment processing', kind: 'service' },
    { re: /demand\s+letter|collection\s+letter|notice\s+letter|209/i, phrase: 'Collection letter', kind: 'service' },
    { re: /\blien\b/i, phrase: 'Lien preparation', kind: 'service' },
    { re: /payoff|estoppel|resale/i, phrase: 'Payoff statement', kind: 'service' },
    { re: /petition|lawsuit|\bsuit\b|docket|answer|affidavit|judgment|judgement|court|e-?fil|hearing|citation|pleading|motion/i, phrase: 'Court filings and documents', kind: 'service' },
  ];
  function servicePhrase(texts) {
    var list = [].concat(texts || []).filter(Boolean).map(String);
    var found = [];
    list.forEach(function (t) { for (var i = 0; i < SERVICE_RULES.length; i++) { var r = SERVICE_RULES[i]; if (r.re.test(t) && found.indexOf(r) < 0) found.push(r); } });
    if (!found.length) return 'Attorney services';
    if (found.length === 1) return found[0].phrase;
    if (found.length === 2) return found[0].phrase + ' and ' + found[1].phrase.charAt(0).toLowerCase() + found[1].phrase.slice(1);
    var costs = found.some(function (r) { return r.kind === 'cost'; }), services = found.some(function (r) { return r.kind === 'service'; });
    return costs && services ? 'Attorney services and court costs' : costs ? 'Court costs' : 'Attorney services';
  }
  // The invoice's own reference, kept only if it looks like one (letters, digits, - / . #).
  function cleanReference(invoiceNumber) {
    var s = String(invoiceNumber == null ? '' : invoiceNumber).trim();
    return /^[A-Za-z0-9][A-Za-z0-9\-\/.#_ ]{0,39}$/.test(s) ? s : null;
  }
  function ownerDescription(category, invoiceNumber, serviceTexts) {
    var ref = cleanReference(invoiceNumber);
    return (CHARGE_LABEL[category] || 'Legal Fees') + ': ' + servicePhrase(serviceTexts) + (ref ? ' (Attorney Inv. ' + ref + ')' : '');
  }

  // The proposed outcome for an invoice, in money. can_accept only when the
  // whole invoice reconciles to the cent AND nothing is an exception.
  function summarize(totalCents, items) {
    var out = { total_cents: Number(totalCents || 0), recoverable: { count: 0, cents: 0 }, association: { count: 0, cents: 0 }, bedrock: { count: 0, cents: 0 },
      exceptions: { count: 0, cents: 0 }, accepted: { count: 0, cents: 0 },
      decisions: { ready: { count: 0, cents: 0 }, needs_information: { count: 0, cents: 0 }, needs_decision: { count: 0, cents: 0 } } };
    (items || []).forEach(function (it) {
      var t = triageItem(it);
      var ds = out.decisions[decisionOf(it).state];
      ds.count += 1; ds.cents += Number(it.amount_cents || 0);
      var bucket = t.status === 'exception' ? out.exceptions : out.accepted;
      bucket.count += 1; bucket.cents += Number(it.amount_cents || 0);
      if (t.status === 'accepted') (it.allocations || []).forEach(function (a) {
        if (a.classification === 'homeowner_recoverable') { out.recoverable.count += 1; out.recoverable.cents += Number(a.amount_cents || 0); }
        else if (a.classification === 'association_legal_expense') { out.association.count += 1; out.association.cents += Number(a.amount_cents || 0); }
        else if (a.classification === 'bedrock_corporate') { out.bedrock.count += 1; out.bedrock.cents += Number(a.amount_cents || 0); }
      });
    });
    var rec = reconcile(totalCents, items);
    out.reconciled = rec.reconciled;
    out.difference_cents = rec.difference_cents;
    out.can_accept = rec.reconciled && out.exceptions.count === 0 && (items || []).length > 0;
    return out;
  }

  // ---- reconciliation (to the cent) ------------------------------------------------
  function reconcile(totalCents, items) {
    var allocated = 0, itemsOk = true, blocking = [];
    (items || []).forEach(function (it, i) {
      var s = (it.allocations || []).reduce(function (a, x) { return a + Number(x.amount_cents || 0); }, 0);
      allocated += s;
      if (s !== Number(it.amount_cents)) { itemsOk = false; blocking.push('item ' + (i + 1) + ' allocations total ' + s + ' of ' + it.amount_cents + ' cents'); }
      (it.allocations || []).forEach(function (a) {
        if (a.classification === 'needs_review') blocking.push('item ' + (i + 1) + ' has an allocation that needs review');
        if (a.bankruptcy_stop) blocking.push('item ' + (i + 1) + ' has a bankruptcy stop');
        if (a.classification === 'homeowner_recoverable' && a.tenure_match !== 'current') blocking.push('item ' + (i + 1) + ' is charged outside the current owner’s period');
        if (a.classification === 'homeowner_recoverable' && !a.charge_category) blocking.push('item ' + (i + 1) + ' has no charge category');
      });
    });
    var total = Number(totalCents || 0);
    if (allocated !== total) blocking.unshift('allocations total ' + allocated + ' of ' + total + ' cents');
    return { invoice_total_cents: total, allocated_cents: allocated, difference_cents: total - allocated, items_balanced: itemsOk,
      reconciled: allocated === total && itemsOk, ready_for_approval: blocking.length === 0, blocking: blocking };
  }

  var api = { triageItem: triageItem, summarize: summarize, extractEvidence: extractEvidence, classifyText: classifyText, buildIndex: buildIndex, resolveTenure: resolveTenure, nameVerdict: nameVerdict, itemSignals: itemSignals, serviceBasis: serviceBasis, describeBasis: describeBasis,
    matchProperty: matchProperty, assess: assess, suggestReview: suggestReview, reconcile: reconcile,
    decisionOf: decisionOf, amandaOutcome: amandaOutcome, ownerDescription: ownerDescription, CHARGE_LABEL: CHARGE_LABEL,
    servicePhrase: servicePhrase, cleanReference: cleanReference, SERVICE_RULES: SERVICE_RULES,
    bankruptcyActive: bankruptcyActive, bankruptcyCleared: bankruptcyCleared, katBankruptcyEvaluation: katBankruptcyEvaluation };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TXLegalSuggest = api;
})(typeof window !== 'undefined' ? window : this);
