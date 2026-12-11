'use strict';
/* ─────────────────────────────────────────────────────────────────────────────
 * One canonical spelling for a barangay.
 *
 * The same place is written many ways across the system, because the strings come from
 * different humans at different times:
 *
 *   device areas   : "SIMBOL P2", "TIGBANGAGAN P4.KAB.ZSP", "CONCEPTIONP4", "DIPALA P3-KAB",
 *                    "GA BUSAN P1" vs "GACBUSAN P1", "LOGPOND P1-KAB ZSP"
 *   client barangay: "SIMBOL", "TIGBANGAGAN", "CONCEPCION", "DIPALA", "LOGPOND"
 *
 * Matching those raw strings splits one barangay into several and quietly under-reports who
 * an outage affects — which is worse than reporting nothing, because the number looks precise.
 * Everything that compares areas should go through canonicalArea() so device data and client
 * data can never drift apart on spelling alone.
 *
 * A purok is a subdivision WITHIN a barangay, so "PALINTA P5" and "PALINTA P3" are both PALINTA.
 * Purok detail is preserved separately by splitArea() for anyone who needs it.
 * ────────────────────────────────────────────────────────────────────────────── */

// Municipality/province tails that ride along on area strings and never name a barangay.
const TAIL = /[\s.,-]*(KAB(ASALAN)?|ZSP|Z\.?S\.?P\.?|KZS|ZAMBOANGA\s+SIBUGAY|ZAMBOANGA|SIBUGAY)\b/g;
// Spelling variants seen in the live data, folded to one form. Left side is post-cleanup.
const CANON = {
  'CONCEPTION': 'CONCEPCION',
  'CONCEPCION': 'CONCEPCION',
  'GA BUSAN': 'GACBUSAN',
  'GABUSAN': 'GACBUSAN',
  'GACBUSAN': 'GACBUSAN',
  'STA CRUZ PANTALAN': 'STA CRUZ',   // Pantalan is a sitio within Sta. Cruz
  'STA CRUZ': 'STA CRUZ',
  // Device areas abbreviate what the client records spell out. Without these the two sides
  // never meet and the affected-subscriber count silently reads zero for a real barangay.
  'T DANDA': 'TIMUAY DANDA',
  'TIMUAY DANDA': 'TIMUAY DANDA',
  'GOODYEAR': 'GOOD YEAR',
  'GOOD YEAR': 'GOOD YEAR',
};

/* Split an area string into its barangay and purok parts.
 * Returns { area, purok } — `area` is null when nothing usable is left (e.g. a vendo group
 * name like "KLOUDNET", which is not a place at all and must NOT be treated as one). */
function splitArea(raw) {
  if (raw == null) return { area: null, purok: null };
  let s = String(raw).toUpperCase().replace(/[./\\]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(TAIL, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[\s,.-]+|[\s,.-]+$/g, '');

  /* Purok markers, in every shape the live data actually uses:
   *   "PALINTA P5"  "PALINTA P-1"  "CAINGLET P-A"  "PUROK 4"
   *   "CONCEPTIONP4" / "BUAYANP-3"  — glued straight onto the barangay name
   *   "T DANDA P"   — a bare trailing P
   *   "T DANDA P-SAM" — purok named rather than numbered
   * Each is stripped so every purok of a barangay folds into that one barangay. */
  let purok = null;
  const takes = [
    /(?:\s|^)(?:PUROK|PRK)[\s.-]*([0-9]+|[A-Z]+)\s*$/,   // spelled out
    /(?:\s|^)P[\s.-]*([0-9]+|[A-Z])\s*$/,                // " P5", " P-1", " P A", " P-C"
    /(?:\s|^)P-([A-Z]{2,})\s*$/,                         // " P-SAM" (named purok)
    /(?<=[A-Z]{3})P[\s.-]*([0-9]+)\s*$/,                 // glued: CONCEPTIONP4, BUAYANP-3
    /(?:\s|^)(P)\s*$/,                                   // bare trailing "P"
  ];
  for (const re of takes) {
    const m = s.match(re);
    if (m) { purok = m[1] === 'P' ? null : m[1]; s = s.slice(0, m.index).trim(); break; }
  }
  s = s.replace(/\s+/g, ' ').replace(/^[\s,.-]+|[\s,.-]+$/g, '');

  if (!s || s.length < 2) return { area: null, purok };
  return { area: CANON[s] || s, purok };
}

/* Vendo GROUP names are not places, but they end up in device `area` fields during sync — 37
 * devices currently carry "EDRES" or "KLOUDNET" there. Left alone they masquerade as barangays
 * with zero subscribers, which reads like an unserved village rather than an unrecorded area.
 *
 * The list is read from the data rather than hardcoded, so a new reseller group is handled
 * without a code change. A group whose name IS a real barangay is deliberately kept — the
 * client records are the authority on what is a place, and nulling a genuine area would be a
 * worse error than tolerating an ambiguous one. */
/* Labels that are known not to be places but are not vendo groups either — brand and network
 * names that operators typed into `area`. "KLOUDNET" sits on 13 devices including three OLTs
 * and appears nowhere else in the database, so nothing could infer it; the operator confirmed
 * it is a network/brand name. Extend via the `area_non_places` setting (comma separated)
 * rather than editing this list. */
const DEFAULT_NON_PLACES = ['KLOUDNET'];

let _notPlaces = null;
function nonPlaceNames() {
  if (_notPlaces) return _notPlaces;
  _notPlaces = new Set(DEFAULT_NON_PLACES);
  try {
    const db = require('../db/database');
    try {
      const s = db.prepare("SELECT value FROM settings WHERE key='area_non_places'").get();
      if (s && s.value) String(s.value).split(/[,\n]/).map(x => splitArea(x).area).filter(Boolean).forEach(x => _notPlaces.add(x));
    } catch (_) {}
    const real = new Set(db.prepare("SELECT DISTINCT barangay b FROM clients WHERE barangay IS NOT NULL AND TRIM(barangay)<>''")
      .all().map(r => splitArea(r.b).area).filter(Boolean));
    for (const r of db.prepare("SELECT DISTINCT group_name g FROM vendo_machines WHERE group_name IS NOT NULL AND TRIM(group_name)<>''").all()) {
      const g = splitArea(r.g).area;
      if (g && !real.has(g)) _notPlaces.add(g);
    }
  } catch (_) { /* no DB (unit test) — treat everything as a possible place */ }
  return _notPlaces;
}
// Call after editing groups or client barangays so the next lookup re-reads them.
function resetAreaCache() { _notPlaces = null; }

/* The canonical barangay name, or null if the string does not name one. */
function canonicalArea(raw) {
  const a = splitArea(raw).area;
  if (!a) return null;
  return nonPlaceNames().has(a) ? null : a;
}

/* True when two area strings refer to the same barangay. Null areas never match — an unknown
 * area must not silently equal another unknown one. */
function sameArea(a, b) {
  const x = canonicalArea(a), y = canonicalArea(b);
  return !!x && !!y && x === y;
}

module.exports = { canonicalArea, splitArea, sameArea, resetAreaCache };
