'use strict';
/**
 * Network infrastructure — FTTH planning & assets.
 * Poles (incl. rented electric-coop poles), NAP boxes, splitters, cabinets,
 * handholes. Supports "as-planned" staking (status=planned) vs installed,
 * pole-rent tracking that feeds the recurring-expenses/accounting module, and
 * an AutoCAD DXF export of the whole network (clients + assets).
 */
const express = require('express');
const router  = express.Router();
const db      = require('../db/database');
const { planFtth, metresBetween } = require('../lib/ftth-planner');
const imageStore = require('../lib/imagestore');
const poleGeography = require('../public/pole-geography');
const poleBoundaries = JSON.parse(require('fs').readFileSync(require('path').join(__dirname,'../public/data/pole-barangays.geojson'),'utf8'));
function updatePoleArea(id,lat,lng,accuracy){
  const area=poleGeography.lookup(poleBoundaries,lat,lng,accuracy);
  if(area.status==='verified')db.prepare("UPDATE network_assets SET municipality=?,barangay=? WHERE id=? AND type='pole'").run(area.municipality,area.barangay,id);
}
const { localDateStr, localDateTimeStr } = require('../lib/dates');

/* Demand inside a map radius, from whichever source the operator picks. All three are returned
 * every time so the planner can show them side by side and the operator sees which one it used —
 * a design built on "20 homes" reads very differently if that came from 1 real pin, a barangay
 * guess, or a number someone typed. */
function demandInRadius(lat, lng, radiusM) {
  const out = { manual: null, geocoded: 0, barangay: 0, geocoded_of_total: null, note: null };
  let clients = [];
  try { clients = db.prepare("SELECT id, gps_lat, gps_lng, barangay FROM clients WHERE status='active'").all(); }
  catch (_) { return out; }

  // LIVE: actual geocoded clients that fall inside the circle.
  const withGps = clients.filter(c => c.gps_lat != null && c.gps_lng != null);
  out.geocoded = withGps.filter(c => { const d = metresBetween(lat, lng, c.gps_lat, c.gps_lng); return d != null && d <= radiusM; }).length;
  out.geocoded_of_total = `${withGps.length} of ${clients.length} active clients are geocoded`;

  /* BARANGAY: which barangays the circle touches (via their geocoded members), then everyone in
   * those barangays — so it still estimates demand for the un-geocoded majority. Coarse on
   * purpose, and flagged as an estimate. */
  const hitBarangays = new Set(withGps
    .filter(c => c.barangay && metresBetween(lat, lng, c.gps_lat, c.gps_lng) <= radiusM)
    .map(c => String(c.barangay).toUpperCase()));
  if (hitBarangays.size) {
    out.barangay = clients.filter(c => c.barangay && hitBarangays.has(String(c.barangay).toUpperCase())).length;
    out.note = `barangay estimate covers ${[...hitBarangays].join(', ')}`;
  } else if (out.geocoded === 0) {
    out.note = 'no geocoded clients fall inside this radius yet — enter a target manually';
  }
  return out;
}

/* Barangays that still have un-geocoded clients — for the click-to-place tool. Data-driven, not a
 * hard-coded "the 6": as GPS fills in from anywhere, a barangay drops off this list on its own. */
router.get('/ftth/unmapped-barangays', (req, res) => {
  try {
    const rows = db.prepare(`SELECT barangay, COUNT(*) clients
      FROM clients WHERE gps_lat IS NULL AND barangay IS NOT NULL AND TRIM(barangay) <> ''
      GROUP BY UPPER(TRIM(barangay)) ORDER BY clients DESC`).all();
    const noBarangay = db.prepare("SELECT COUNT(*) c FROM clients WHERE gps_lat IS NULL AND (barangay IS NULL OR TRIM(barangay)='')").get().c;
    res.json({ barangays: rows, no_barangay: noBarangay });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* The nearest SURVEYED field point tagged to a barangay — a technician physically stood there, so
 * it is ground truth for where the barangay is. Used to sanity-check a manual click before it is
 * written: a LOGPOND click landed 4.1 km from two surveyed machines both tagged "LOGPOND P1", and
 * nothing caught it until it was already on the map. A machine is trusted only when it carries a
 * real fix (survey_lat set, or gps_approx cleared), never an approximate one. */
function nearestSurveyed(barangay, lat, lng) {
  const key = String(barangay || '').toUpperCase();
  let best = null;
  try {
    const rows = db.prepare(`SELECT name, location, address, gps_lat, gps_lng
      FROM vendo_machines
      WHERE gps_lat IS NOT NULL AND (survey_lat IS NOT NULL OR COALESCE(gps_approx,0)=0)`).all();
    for (const r of rows) {
      const hay = (String(r.location || '') + ' ' + String(r.address || '') + ' ' + String(r.name || '')).toUpperCase();
      if (!hay.includes(key)) continue;
      const d = metresBetween(lat, lng, r.gps_lat, r.gps_lng);
      if (d != null && (!best || d < best.distance_m)) best = { name: r.name, lat: r.gps_lat, lng: r.gps_lng, distance_m: Math.round(d) };
    }
  } catch (_) {}
  return best;
}

/* Apply a clicked centroid to every un-geocoded client in one barangay. Written flagged
 * APPROXIMATE; never touches a client that already has a position. Two guards, both refusing to
 * WRITE rather than warning after the fact:
 *   1. the point must land in the Philippines (a wild mis-click);
 *   2. if a surveyed machine tagged this barangay sits far from the click, the placement is held
 *      until the operator confirms — the click is very likely in the wrong spot. Pass confirm:true
 *      to override, because sometimes the machine is the thing that is mistagged. */
const PLACE_WARN_M = () => { try { const r = db.prepare("SELECT value FROM settings WHERE key='ftth_place_warn_m'").get(); if (r && r.value) return parseInt(r.value, 10) || 1500; } catch (_) {} return 1500; };
router.post('/ftth/place-barangay', (req, res) => {
  try {
    const b = req.body || {};
    const barangay = String(b.barangay || '').trim();
    const lat = +b.lat, lng = +b.lng;
    if (!barangay) return res.status(400).json({ error: 'barangay is required' });
    if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: 'A map location (lat, lng) is required' });
    if (lat < 4 || lat > 21 || lng < 116 || lng > 127) {
      return res.status(400).json({ error: 'That point is outside the Philippines — re-place the pin.' });
    }
    const ref = nearestSurveyed(barangay, lat, lng);
    const limit = PLACE_WARN_M();
    if (ref && ref.distance_m > limit && !b.confirm) {
      // Do NOT write. Hand back the conflict so the operator can look before committing.
      return res.json({ ok: false, needs_confirm: true, barangay, reference: ref, warn_m: limit,
        message: `A surveyed machine tagged "${barangay}" ("${ref.name}") is ${(ref.distance_m / 1000).toFixed(1)} km from where you clicked. The click is probably in the wrong place — or that machine is mistagged. Place anyway?` });
    }
    const src = 'barangay centroid (manual pin) — ' + barangay.toUpperCase() + (b.confirm && ref ? '; placed despite ' + (ref.distance_m / 1000).toFixed(1) + 'km from surveyed ' + ref.name : '');
    const r = db.prepare(`UPDATE clients SET gps_lat=?, gps_lng=?, gps_source=?
      WHERE gps_lat IS NULL AND UPPER(TRIM(barangay))=UPPER(TRIM(?))`).run(lat, lng, src, barangay);
    res.json({ ok: true, placed: r.changes, barangay, reference: ref || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Geocoded subscriber positions for the planner map — so you place a hub against where people
 * actually are, not a blank grid. Aggregated by point, because barangay-centroid clients all sit
 * on one spot and 18 stacked pins is noise; one dot labelled "18 here" is the signal. Returns
 * counts only, no names — this is a fiber-planning layer, not a client list. */
router.get('/ftth/client-points', (req, res) => {
  try {
    const rows = db.prepare(`SELECT
        ROUND(gps_lat, 5) lat, ROUND(gps_lng, 5) lng,
        COUNT(*) count,
        MAX(CASE WHEN gps_source LIKE '%approx%' OR gps_source LIKE '%centroid%' THEN 1 ELSE 0 END) approx
      FROM clients
      WHERE gps_lat IS NOT NULL AND COALESCE(status,'active')='active'
      GROUP BY ROUND(gps_lat,5), ROUND(gps_lng,5)`).all();
    const total = rows.reduce((t, r) => t + r.count, 0);
    const exact = rows.reduce((t, r) => t + (r.approx ? 0 : r.count), 0);
    res.json({ points: rows, total, exact, approx: total - exact });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /api/network/ftth/plan — design a PON network for a radius on the map.
 * Body: { lat, lng, radius_m, demand_source: 'manual'|'geocoded'|'barangay', homes (manual),
 *         nap_ports, pon_split, drop_max_m, feeder_m, prices } */
router.post('/ftth/plan', (req, res) => {
  try {
    const b = req.body || {};
    const lat = +b.lat, lng = +b.lng, radiusM = Math.max(1, +b.radius_m || 0);
    if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: 'A hub location (lat, lng) is required — drop the pin on the map.' });

    const demand = demandInRadius(lat, lng, radiusM);
    const source = ['manual', 'geocoded', 'barangay'].includes(b.demand_source) ? b.demand_source : 'manual';
    const manual = Math.max(0, Math.floor(+b.homes || 0));
    demand.manual = manual;
    const homes = source === 'geocoded' ? demand.geocoded : source === 'barangay' ? demand.barangay : manual;

    const design = planFtth({
      homes, radius_m: radiusM, nap_ports: b.nap_ports, pon_split: b.pon_split,
      drop_max_m: b.drop_max_m, feeder_m: b.feeder_m, prices: b.prices,
    });

    // Existing hubs nearby, so the operator can see whether an OLT already covers this ground.
    let nearby = [];
    try {
      nearby = db.prepare("SELECT name, type, gps_lat, gps_lng FROM network_devices WHERE type IN ('olt','uplink') AND gps_lat IS NOT NULL").all()
        .map(d => ({ ...d, distance_m: Math.round(metresBetween(lat, lng, d.gps_lat, d.gps_lng)) }))
        .filter(d => d.distance_m != null).sort((a, c) => a.distance_m - c.distance_m).slice(0, 3);
    } catch (_) {}

    res.json({ hub: { lat, lng, radius_m: radiusM }, demand, demand_source: source, design, nearby_hubs: nearby });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Single physical-asset registry (also the OSP "Equipment" list). 'plc'/'jc' added
// so PLC splitters and joint closures live here too — not in a separate table.
const ASSET_TYPES = ['olt', 'pole', 'nap', 'splitter', 'plc', 'fbt', 'closure', 'jc', 'cabinet', 'handhole', 'odf', 'other'];

db.exec(`
  CREATE TABLE IF NOT EXISTS network_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'pole',
    label TEXT,
    gps_lat REAL,
    gps_lng REAL,
    status TEXT DEFAULT 'planned',          -- planned | installed
    owner TEXT,                             -- e.g. electric coop (rented poles)
    monthly_rent REAL DEFAULT 0,
    capacity INTEGER DEFAULT 0,             -- NAP ports / splitter outputs
    used INTEGER DEFAULT 0,
    parent_id INTEGER REFERENCES network_assets(id),
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);
// OSP-equipment fields folded in (retires the duplicate osp_equipment table)
try { db.exec("ALTER TABLE network_assets ADD COLUMN ratio TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN location_name TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN barangay TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN municipality TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN route_group TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN technician TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN installed_date TEXT"); } catch (_) {}
// Field-survey metadata. Kept on the canonical asset row so maps, schematics,
// DXF exports and the pole survey never drift into separate inventories.
try { db.exec("ALTER TABLE network_assets ADD COLUMN gps_accuracy_m REAL"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN gps_source TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN condition TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN pole_material TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN pole_height_m REAL"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN surveyed_at TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN surveyed_by TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN photo_url TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN survey_client_key TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN surveyed_by_employee_id INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN power_line_present INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN power_wire_type TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN power_wire_count INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN power_height_m REAL"); } catch (_) {}
// Electric-cooperative pole-attachment application fields. These record field
// facts and review state; they never represent engineering or coop approval by themselves.
try { db.exec("ALTER TABLE network_assets ADD COLUMN coop_pole_no TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN voltage_class TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN transformer_present INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN guy_wire_present INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN other_attachers TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN road_crossing INTEGER"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN make_ready_action TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN engineering_status TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE network_assets ADD COLUMN coop_review_status TEXT"); } catch (_) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_network_assets_survey_key ON network_assets(survey_client_key) WHERE survey_client_key IS NOT NULL"); } catch (_) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS pole_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pole_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE CASCADE,
    cable_code TEXT,
    cable_type TEXT DEFAULT 'ADSS',
    core_count INTEGER DEFAULT 0,
    attachment_height_m REAL,
    ground_clearance_m REAL,
    side TEXT,
    bearing_deg REAL,
    status TEXT DEFAULT 'installed',
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_pole_attachments_pole ON pole_attachments(pole_id);
  CREATE INDEX IF NOT EXISTS idx_pole_attachments_cable ON pole_attachments(cable_code);
  CREATE TABLE IF NOT EXISTS network_asset_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE CASCADE,
    kind TEXT DEFAULT 'site',
    caption TEXT,
    url TEXT NOT NULL,
    gps_lat REAL,
    gps_lng REAL,
    captured_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_network_asset_photos_asset ON network_asset_photos(asset_id);
  CREATE TABLE IF NOT EXISTS pole_position_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pole_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE CASCADE,
    old_lat REAL NOT NULL,
    old_lng REAL NOT NULL,
    new_lat REAL NOT NULL,
    new_lng REAL NOT NULL,
    old_accuracy_m REAL,
    new_accuracy_m REAL,
    old_source TEXT,
    new_source TEXT,
    changed_by INTEGER REFERENCES users(id),
    changed_at TEXT DEFAULT (datetime('now','localtime')),
    undone_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pole_position_history_pole ON pole_position_history(pole_id, id DESC);
`);
try { db.exec("ALTER TABLE pole_attachments ADD COLUMN nap_code TEXT"); } catch (_) {}
try { const cols = db.prepare("PRAGMA table_info(network_asset_photos)").all().map(c => c.name);
  if (!cols.includes('gps_accuracy_m')) db.exec("ALTER TABLE network_asset_photos ADD COLUMN gps_accuracy_m REAL");
  if (!cols.includes('gps_source')) db.exec("ALTER TABLE network_asset_photos ADD COLUMN gps_source TEXT");
  if (!cols.includes('location_label')) db.exec("ALTER TABLE network_asset_photos ADD COLUMN location_label TEXT");
  if (!cols.includes('watermarked')) db.exec("ALTER TABLE network_asset_photos ADD COLUMN watermarked INTEGER DEFAULT 0");
} catch (_) {}

const finiteOrNull = v => (v == null || v === '' || !Number.isFinite(+v)) ? null : +v;
function validPoleGps(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
function nearbyPole(id, lat, lng, metres = 5) {
  return db.prepare("SELECT id,label,gps_lat,gps_lng FROM network_assets WHERE type='pole' AND id<>? AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL")
    .all(+id || 0).map(p => ({ ...p, distance_m: Math.round(metresBetween(lat, lng, p.gps_lat, p.gps_lng) * 10) / 10 }))
    .filter(p => p.distance_m <= metres).sort((a, b) => a.distance_m - b.distance_m)[0] || null;
}
function polePhotoOffset(id, lat, lng) {
  const p = db.prepare('SELECT gps_lat,gps_lng,gps_accuracy_m FROM network_asset_photos WHERE asset_id=? AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL ORDER BY id DESC LIMIT 1').get(id);
  if (!p) return null;
  return { distance_m: Math.round(metresBetween(lat, lng, p.gps_lat, p.gps_lng)), allowed_m: Math.max(30, Math.ceil((+p.gps_accuracy_m || 0) * 3)) };
}
function poleWithSurvey(id) {
  const pole = db.prepare(`SELECT a.*,
    (SELECT COUNT(*) FROM pole_attachments x WHERE x.pole_id=a.id) attachment_count,
    (SELECT COUNT(*) FROM network_asset_photos p WHERE p.asset_id=a.id) photo_count,
    (SELECT label FROM network_assets up WHERE up.id=a.parent_id) upstream_label
    FROM network_assets a WHERE a.id=? AND a.type='pole'`).get(id);
  if (!pole) return null;
  pole.attachments = db.prepare('SELECT * FROM pole_attachments WHERE pole_id=? ORDER BY id').all(id);
  pole.photos = db.prepare('SELECT * FROM network_asset_photos WHERE asset_id=? ORDER BY id DESC').all(id);
  return pole;
}

// ── Mobile pole survey / cable attachment as-built ──────────────────────────
router.get('/pole-surveys', (req, res) => {
  try {
    const rows = db.prepare(`SELECT a.*,
      (SELECT COUNT(*) FROM pole_attachments x WHERE x.pole_id=a.id) attachment_count,
      (SELECT COUNT(*) FROM network_asset_photos p WHERE p.asset_id=a.id) photo_count,
      (SELECT label FROM network_assets up WHERE up.id=a.parent_id) upstream_label,
      (SELECT cable_code FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) cable_code,
      (SELECT cable_type FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) survey_cable_type,
      (SELECT core_count FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_core_count,
      (SELECT status FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_status,
      (SELECT attachment_height_m FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) attachment_height_m,
      (SELECT ground_clearance_m FROM pole_attachments x WHERE x.pole_id=a.id ORDER BY x.id LIMIT 1) ground_clearance_m
      ,(SELECT gps_lat FROM network_asset_photos p WHERE p.asset_id=a.id AND p.gps_lat IS NOT NULL ORDER BY p.id DESC LIMIT 1) photo_gps_lat
      ,(SELECT gps_lng FROM network_asset_photos p WHERE p.asset_id=a.id AND p.gps_lng IS NOT NULL ORDER BY p.id DESC LIMIT 1) photo_gps_lng
      ,(SELECT gps_accuracy_m FROM network_asset_photos p WHERE p.asset_id=a.id AND p.gps_lat IS NOT NULL ORDER BY p.id DESC LIMIT 1) photo_gps_accuracy_m
      FROM network_assets a WHERE a.type='pole' ORDER BY a.label COLLATE NOCASE, a.id`).all();
    res.json({ poles: rows, summary: {
      count: rows.length,
      mapped: rows.filter(x => x.gps_lat != null && x.gps_lng != null).length,
      photographed: rows.filter(x => x.photo_count > 0 || x.photo_url).length,
      installed: rows.filter(x => x.status === 'installed').length,
    }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pole-surveys/:id(\\d+)', (req, res) => {
  try { const pole = poleWithSurvey(req.params.id); if (!pole) return res.status(404).json({ error: 'Pole not found' }); res.json(pole); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Map corrections update coordinates only. Keeping this separate from the full
// survey PUT prevents a drag operation from blanking inventory or COOP fields.
router.patch('/pole-surveys/:id(\\d+)/position', (req, res) => {
  try {
    const pole = poleWithSurvey(req.params.id);
    if (!pole) return res.status(404).json({ error: 'Pole not found' });
    const lat = finiteOrNull(req.body && req.body.gps_lat), lng = finiteOrNull(req.body && req.body.gps_lng);
    if (!validPoleGps(lat, lng)) return res.status(400).json({ error: 'A valid GPS latitude and longitude are required' });
    const accuracy = finiteOrNull(req.body && req.body.gps_accuracy_m);
    const source = String((req.body && req.body.gps_source) || 'map correction').trim().slice(0, 40) || 'map correction';
    const warnings = [], nearby = nearbyPole(req.params.id, lat, lng), photo = polePhotoOffset(req.params.id, lat, lng);
    if (nearby) warnings.push({ code: 'nearby-pole', message: `${nearby.label || 'Another pole'} is only ${nearby.distance_m} m away`, pole: nearby });
    if (photo && photo.distance_m > photo.allowed_m) warnings.push({ code: 'photo-offset', message: `The new pin is ${photo.distance_m} m from the latest survey photo GPS`, distance_m: photo.distance_m, allowed_m: photo.allowed_m });
    if (warnings.length && !(req.body && req.body.confirm_warnings)) return res.status(409).json({ error: 'Confirm the map-position warning before saving', warnings });
    db.transaction(() => {
      db.prepare(`INSERT INTO pole_position_history
        (pole_id,old_lat,old_lng,new_lat,new_lng,old_accuracy_m,new_accuracy_m,old_source,new_source,changed_by)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(pole.id,pole.gps_lat,pole.gps_lng,lat,lng,pole.gps_accuracy_m,accuracy,pole.gps_source,source,req.user && req.user.id);
      db.prepare("UPDATE network_assets SET gps_lat=?,gps_lng=?,gps_accuracy_m=?,gps_source=? WHERE id=? AND type='pole'")
        .run(lat, lng, accuracy, source, req.params.id);
      updatePoleArea(pole.id,lat,lng,accuracy);
    })();
    res.json({ ok: true, pole: poleWithSurvey(req.params.id) });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.get('/pole-surveys/:id(\\d+)/position-history', (req, res) => {
  try {
    if (!poleWithSurvey(req.params.id)) return res.status(404).json({ error: 'Pole not found' });
    const rows = db.prepare(`SELECT h.*,u.username changed_by_name FROM pole_position_history h
      LEFT JOIN users u ON u.id=h.changed_by WHERE h.pole_id=? ORDER BY h.id DESC LIMIT 30`).all(req.params.id);
    res.json({ history: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/pole-surveys/:id(\\d+)/position/undo', (req, res) => {
  try {
    const pole = poleWithSurvey(req.params.id);
    if (!pole) return res.status(404).json({ error: 'Pole not found' });
    const move = db.prepare('SELECT * FROM pole_position_history WHERE pole_id=? AND undone_at IS NULL ORDER BY id DESC LIMIT 1').get(req.params.id);
    if (!move) return res.status(409).json({ error: 'No saved position change to undo' });
    db.transaction(() => {
      db.prepare("UPDATE network_assets SET gps_lat=?,gps_lng=?,gps_accuracy_m=?,gps_source=? WHERE id=? AND type='pole'")
        .run(move.old_lat,move.old_lng,move.old_accuracy_m,move.old_source || 'survey GPS',req.params.id);
      updatePoleArea(pole.id,move.old_lat,move.old_lng,move.old_accuracy_m);
      db.prepare("UPDATE pole_position_history SET undone_at=datetime('now','localtime') WHERE id=?").run(move.id);
    })();
    res.json({ ok: true, undone: move.id, pole: poleWithSurvey(req.params.id) });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.patch('/pole-surveys/:id(\\d+)/upstream', (req, res) => {
  try {
    const id = +req.params.id, parentId = req.body && req.body.parent_id ? +req.body.parent_id : null;
    if (!poleWithSurvey(id)) return res.status(404).json({ error: 'Pole not found' });
    if (parentId === id) return res.status(400).json({ error: 'A pole cannot feed itself' });
    if (parentId && !poleWithSurvey(parentId)) return res.status(400).json({ error: 'Previous pole not found' });
    let cursor = parentId, guard = 0;
    while (cursor && guard++ < 10000) {
      if (cursor === id) return res.status(409).json({ error: 'This connection would create a route loop' });
      const row = db.prepare("SELECT parent_id FROM network_assets WHERE id=? AND type='pole'").get(cursor);
      cursor = row && row.parent_id;
    }
    db.prepare("UPDATE network_assets SET parent_id=? WHERE id=? AND type='pole'").run(parentId,id);
    res.json({ ok: true, pole: poleWithSurvey(id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function poleValues(body, previous) {
  const b = {...(body || {})}, lat = finiteOrNull(b.gps_lat), lng = finiteOrNull(b.gps_lng);
  const area=poleGeography.lookup(poleBoundaries,lat,lng,b.gps_accuracy_m);
  if(area.status==='verified'){b.municipality=area.municipality;b.barangay=area.barangay;}
  if (!String(b.label || '').trim()) { const e = new Error('Pole code / label is required'); e.statusCode = 400; throw e; }
  if (!validPoleGps(lat, lng)) { const e = new Error('A valid GPS latitude and longitude are required'); e.statusCode = 400; throw e; }
  return {
    label: String(b.label).trim(), gps_lat: lat, gps_lng: lng,
    gps_accuracy_m: finiteOrNull(b.gps_accuracy_m), gps_source: String(b.gps_source || 'manual').slice(0, 40),
    status: b.status === 'planned' ? 'planned' : 'installed', owner: b.owner || null,
    parent_id: b.parent_id ? +b.parent_id : null,
    municipality: String(b.municipality != null ? b.municipality : ((previous && previous.municipality) || '')).trim().slice(0, 120) || null,
    route_group: String(b.route_group != null ? b.route_group : ((previous && previous.route_group) || '')).trim().slice(0, 120) || null,
    barangay: String(b.barangay != null ? b.barangay : ((previous && previous.barangay) || '')).trim().slice(0, 120) || null,
    location_name: String(b.location_name || '').trim().slice(0, 180) || null,
    technician: b.technician || null, installed_date: b.installed_date || (previous && previous.installed_date) || localDateStr(),
    condition: ['good', 'fair', 'needs-repair', 'unsafe'].includes(b.condition) ? b.condition : 'good',
    pole_material: b.pole_material || null, pole_height_m: finiteOrNull(b.pole_height_m),
    power_line_present: b.power_line_present === false || b.power_line_present === 0 ? 0 : (b.power_line_present === true || b.power_line_present === 1 ? 1 : null),
    power_wire_type: b.power_wire_type || null, power_wire_count: Math.max(0, Math.floor(+b.power_wire_count || 0)) || null,
    power_height_m: finiteOrNull(b.power_height_m),
    surveyed_at: b.surveyed_at || (previous && previous.surveyed_at) || localDateTimeStr(), surveyed_by: b.surveyed_by || null,
    notes: b.notes || null, owner_prev: previous && previous.owner,
  };
}

function savePoleCoopFields(id, body) {
  const b = body || {};
  const engineering = ['pending','for-review','pass','fail'].includes(b.engineering_status) ? b.engineering_status : 'pending';
  const review = ['not-submitted','submitted','correction-required','approved','rejected'].includes(b.coop_review_status) ? b.coop_review_status : 'not-submitted';
  db.prepare(`UPDATE network_assets SET coop_pole_no=?,voltage_class=?,transformer_present=?,guy_wire_present=?,
    other_attachers=?,road_crossing=?,make_ready_action=?,engineering_status=?,coop_review_status=? WHERE id=? AND type='pole'`).run(
    String(b.coop_pole_no || '').trim().slice(0,80) || null,
    String(b.voltage_class || '').trim().slice(0,60) || null,
    b.transformer_present === true ? 1 : (b.transformer_present === false ? 0 : null),
    b.guy_wire_present === true ? 1 : (b.guy_wire_present === false ? 0 : null),
    String(b.other_attachers || '').trim().slice(0,300) || null,
    b.road_crossing === true ? 1 : (b.road_crossing === false ? 0 : null),
    String(b.make_ready_action || '').trim().slice(0,600) || null,
    engineering, review, id);
}

function addPoleAttachment(poleId, b) {
  if (!b || !String(b.cable_code || '').trim()) return null;
  return db.prepare(`INSERT INTO pole_attachments
    (pole_id,cable_code,cable_type,core_count,attachment_height_m,ground_clearance_m,side,bearing_deg,status,notes,nap_code)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      poleId, String(b.cable_code).trim(), b.cable_type || 'ADSS', Math.max(0, +b.core_count || 0),
      finiteOrNull(b.attachment_height_m), finiteOrNull(b.ground_clearance_m), b.side || null,
      finiteOrNull(b.bearing_deg), b.status === 'planned' ? 'planned' : 'installed', b.notes || null,
      String(b.nap_code || '').trim().slice(0, 100) || null).lastInsertRowid;
}

router.post('/pole-surveys', (req, res) => {
  let savedPhoto = null;
  try {
    const b = { ...(req.body || {}) };
    const clientKey = String(b.client_key || '').trim().slice(0, 120) || null;
    if (clientKey && !/^[A-Za-z0-9._:-]{8,120}$/.test(clientKey)) {
      return res.status(400).json({ error: 'Invalid survey submission key' });
    }
    // A response can be lost after the database commits. Replaying the same
    // offline record returns its original pole instead of creating a duplicate.
    if (clientKey) {
      const duplicate = db.prepare("SELECT id FROM network_assets WHERE survey_client_key=? AND type='pole'").get(clientKey);
      if (duplicate) return res.json({ ok: true, duplicate: true, pole: poleWithSurvey(duplicate.id) });
    }
    if (clientKey && (!String(b.municipality || '').trim() || !String(b.barangay || '').trim())) {
      return res.status(400).json({ error: 'Municipality / city and barangay are required' });
    }
    const parentClientKey = String(b.parent_client_key || '').trim().slice(0, 120) || null;
    if (!b.parent_id && parentClientKey) {
      const upstream = db.prepare("SELECT id FROM network_assets WHERE survey_client_key=? AND type='pole'").get(parentClientKey);
      if (!upstream) return res.status(409).json({ error: 'The previous offline pole must sync first' });
      b.parent_id = upstream.id;
    }
    if (!String(b.route_group || '').trim() && b.parent_id) {
      const upstream = db.prepare("SELECT route_group FROM network_assets WHERE id=? AND type='pole'").get(b.parent_id);
      if (upstream && upstream.route_group) b.route_group = upstream.route_group;
    }
    const v = poleValues(b);
    const near = nearbyPole(0, v.gps_lat, v.gps_lng);
    if (near && !b.confirm_warnings) return res.status(409).json({
      error: 'Confirm the nearby pole before saving',
      warnings: [{ code:'nearby-pole', message:`${near.label || 'Another pole'} is only ${near.distance_m} m away`, pole:near }]
    });
    if (v.parent_id) {
      const upstream = db.prepare("SELECT id FROM network_assets WHERE id=? AND type='pole'").get(v.parent_id);
      if (!upstream) return res.status(400).json({ error: 'Upstream pole does not exist' });
    }
    if (b.photo_data) savedPhoto = imageStore.save(b.photo_data, 'osp', { allowed: imageStore.IMAGE_MIMES, maxBytes: 8 * 1024 * 1024 });
    const create = db.transaction(() => {
      const r = db.prepare(`INSERT INTO network_assets
        (type,label,gps_lat,gps_lng,gps_accuracy_m,gps_source,status,owner,parent_id,municipality,route_group,barangay,location_name,technician,installed_date,
         condition,pole_material,pole_height_m,power_line_present,power_wire_type,power_wire_count,power_height_m,surveyed_at,surveyed_by,notes,photo_url,survey_client_key)
        VALUES ('pole',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          v.label,v.gps_lat,v.gps_lng,v.gps_accuracy_m,v.gps_source,v.status,v.owner,v.parent_id,v.municipality,v.route_group,v.barangay,v.location_name,v.technician,v.installed_date,
          v.condition,v.pole_material,v.pole_height_m,v.power_line_present,v.power_wire_type,v.power_wire_count,v.power_height_m,v.surveyed_at,v.surveyed_by,v.notes,savedPhoto,clientKey);
      const id = Number(r.lastInsertRowid);
      savePoleCoopFields(id, b);
      if (savedPhoto) db.prepare(`INSERT INTO network_asset_photos (asset_id,kind,caption,url,gps_lat,gps_lng,captured_at,gps_accuracy_m,gps_source,location_label,watermarked)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'survey', b.photo_caption || 'Pole survey', savedPhoto, v.gps_lat, v.gps_lng, v.surveyed_at,
          v.gps_accuracy_m, v.gps_source, v.location_name, b.watermarked === false ? 0 : 1);
      addPoleAttachment(id, b.attachment);
      return id;
    });
    const id = create();
    res.json({ ok: true, pole: poleWithSurvey(id) });
  } catch (e) {
    if (savedPhoto) imageStore.remove(savedPhoto);
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.put('/pole-surveys/:id(\\d+)', (req, res) => {
  try {
    const old = poleWithSurvey(req.params.id); if (!old) return res.status(404).json({ error: 'Pole not found' });
    const b = req.body || {}, v = poleValues(b, old);
    if (v.parent_id === +req.params.id) return res.status(400).json({ error: 'A pole cannot feed itself' });
    const moved = +old.gps_lat !== v.gps_lat || +old.gps_lng !== v.gps_lng, near = moved && nearbyPole(req.params.id, v.gps_lat, v.gps_lng);
    if (near && !b.confirm_warnings) return res.status(409).json({
      error: 'Confirm the nearby pole before saving',
      warnings: [{ code:'nearby-pole', message:`${near.label || 'Another pole'} is only ${near.distance_m} m away`, pole:near }]
    });
    db.prepare(`UPDATE network_assets SET label=?,gps_lat=?,gps_lng=?,gps_accuracy_m=?,gps_source=?,status=?,owner=?,parent_id=?,municipality=?,route_group=?,barangay=?,location_name=?,technician=?,installed_date=?,
      condition=?,pole_material=?,pole_height_m=?,power_line_present=?,power_wire_type=?,power_wire_count=?,power_height_m=?,surveyed_at=?,surveyed_by=?,notes=? WHERE id=? AND type='pole'`).run(
      v.label,v.gps_lat,v.gps_lng,v.gps_accuracy_m,v.gps_source,v.status,v.owner,v.parent_id,v.municipality,v.route_group,v.barangay,v.location_name,v.technician,v.installed_date,
      v.condition,v.pole_material,v.pole_height_m,v.power_line_present,v.power_wire_type,v.power_wire_count,v.power_height_m,v.surveyed_at,v.surveyed_by,v.notes,req.params.id);
    savePoleCoopFields(+req.params.id, b);
    res.json({ ok: true, pole: poleWithSurvey(req.params.id) });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

// Pole-survey deletion owns the complete evidence lifecycle.  The generic asset
// delete route cannot remove uploaded files and gives no useful explanation when
// a surveyed downstream pole still points at this pole.
router.delete('/pole-surveys/:id(\\d+)', (req, res) => {
  try {
    const pole = poleWithSurvey(req.params.id);
    if (!pole) return res.status(404).json({ error: 'Pole survey not found' });
    const children = db.prepare("SELECT id,type,label FROM network_assets WHERE parent_id=? ORDER BY type,label").all(req.params.id);
    if (children.length) return res.status(409).json({
      error: `Reassign the downstream asset${children.length === 1 ? '' : 's'} before deleting ${pole.label || 'this pole'}`,
      downstream: children.map(x => ({ id: x.id, type: x.type, label: x.label || `${x.type || 'Asset'} ${x.id}` })),
    });
    const files = [...new Set((pole.photos || []).map(x => x.url).concat(pole.photo_url || []).filter(Boolean))];
    db.transaction(() => {
      const result = db.prepare("DELETE FROM network_assets WHERE id=? AND type='pole'").run(req.params.id);
      if (!result.changes) throw Object.assign(new Error('Pole survey not found'), { statusCode: 404 });
    })();
    files.forEach(imageStore.remove);
    res.json({ ok: true, deleted: { id: +req.params.id, label: pole.label || null, photos: files.length } });
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.post('/pole-surveys/:id(\\d+)/attachments', (req, res) => {
  try { if (!poleWithSurvey(req.params.id)) return res.status(404).json({ error: 'Pole not found' }); const id = addPoleAttachment(+req.params.id, req.body || {}); if (!id) return res.status(400).json({ error: 'Cable code is required' }); res.json({ ok: true, id }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/pole-surveys/:id(\\d+)/attachments/:attachmentId(\\d+)', (req, res) => {
  try { db.prepare('DELETE FROM pole_attachments WHERE id=? AND pole_id=?').run(req.params.attachmentId, req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/pole-surveys/:id(\\d+)/photos', (req, res) => {
  let stored = null;
  try {
    if (!poleWithSurvey(req.params.id)) return res.status(404).json({ error: 'Pole not found' });
    const body = req.body || {}, lat = finiteOrNull(body.gps_lat), lng = finiteOrNull(body.gps_lng);
    if (!validPoleGps(lat, lng)) return res.status(400).json({ error: 'A valid GPS fix is required for every pole photo' });
    stored = imageStore.save(body.photo_data, 'osp', { allowed: imageStore.IMAGE_MIMES, maxBytes: 8 * 1024 * 1024 });
    const r = db.prepare(`INSERT INTO network_asset_photos (asset_id,kind,caption,url,gps_lat,gps_lng,captured_at,gps_accuracy_m,gps_source,location_label,watermarked) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      req.params.id, 'survey', body.caption || 'Pole survey', stored, lat, lng, body.captured_at || localDateTimeStr(),
      finiteOrNull(body.gps_accuracy_m), body.gps_source || null, body.location_label || null, body.watermarked ? 1 : 0);
    db.prepare('UPDATE network_assets SET photo_url=COALESCE(photo_url,?) WHERE id=?').run(stored, req.params.id);
    res.json({ ok: true, id: r.lastInsertRowid, url: stored });
  } catch (e) { if (stored) imageStore.remove(stored); res.status(e.statusCode || 500).json({ error: e.message }); }
});

router.get('/pole-surveys-as-built', (req, res) => {
  try {
    const poles = db.prepare(`SELECT a.*, (SELECT label FROM network_assets u WHERE u.id=a.parent_id) upstream_label
      FROM network_assets a WHERE a.type='pole' AND a.gps_lat IS NOT NULL AND a.gps_lng IS NOT NULL ORDER BY a.id`).all();
    const byId = new Map(poles.map(p => [p.id, p]));
    const spans = poles.filter(p => p.parent_id && byId.has(p.parent_id)).map(p => {
      const up = byId.get(p.parent_id);
      const attachment = db.prepare('SELECT * FROM pole_attachments WHERE pole_id=? ORDER BY id LIMIT 1').get(p.id) || {};
      return { from: up, to: p, cable: attachment, length_m: Math.round(metresBetween(up.gps_lat, up.gps_lng, p.gps_lat, p.gps_lng) || 0) };
    });
    res.json({ generated_at: localDateTimeStr(), poles, spans, totals: {
      poles: poles.length, spans: spans.length, length_m: spans.reduce((s, x) => s + x.length_m, 0),
      photographed: poles.filter(p => p.photo_url).length,
    }});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Assets CRUD ───────────────────────────────────────────────────────────────
router.get('/assets', (req, res) => {
  try {
    const { type, status } = req.query;
    const conds = [], p = [];
    if (type)   { conds.push('type=?'); p.push(type); }
    if (status) { conds.push('status=?'); p.push(status); }
    let q = 'SELECT * FROM network_assets';
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    q += ' ORDER BY type, label';
    res.json(db.prepare(q).all(...p));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/assets', (req, res) => {
  try {
    const { type, label, gps_lat, gps_lng, status, owner, monthly_rent, capacity, used, parent_id, notes, ratio, location_name, technician, installed_date } = req.body || {};
    if (!ASSET_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid type. One of: ' + ASSET_TYPES.join(', ') });
    const r = db.prepare(`INSERT INTO network_assets
      (type,label,gps_lat,gps_lng,status,owner,monthly_rent,capacity,used,parent_id,notes,ratio,location_name,technician,installed_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      type, label || null,
      gps_lat != null && gps_lat !== '' ? +gps_lat : null,
      gps_lng != null && gps_lng !== '' ? +gps_lng : null,
      status === 'installed' ? 'installed' : 'planned',
      owner || null, +monthly_rent || 0, +capacity || 0, +used || 0,
      parent_id || null, notes || null, ratio || null, location_name || null, technician || null, installed_date || null);
    res.json({ id: r.lastInsertRowid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/assets/:id', (req, res) => {
  try {
    const { type, label, gps_lat, gps_lng, status, owner, monthly_rent, capacity, used, parent_id, notes, ratio, location_name, technician, installed_date } = req.body || {};
    db.prepare(`UPDATE network_assets SET
      type=?,label=?,gps_lat=?,gps_lng=?,status=?,owner=?,monthly_rent=?,capacity=?,used=?,parent_id=?,notes=?,ratio=?,location_name=?,technician=?,installed_date=? WHERE id=?`).run(
      type, label || null,
      gps_lat != null && gps_lat !== '' ? +gps_lat : null,
      gps_lng != null && gps_lng !== '' ? +gps_lng : null,
      status === 'installed' ? 'installed' : 'planned',
      owner || null, +monthly_rent || 0, +capacity || 0, +used || 0,
      parent_id || null, notes || null, ratio || null, location_name || null, technician || null, installed_date || null, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Move an asset (quick GPS update from the map)
router.put('/assets/:id/location', (req, res) => {
  try {
    const { gps_lat, gps_lng } = req.body || {};
    db.prepare('UPDATE network_assets SET gps_lat=?, gps_lng=? WHERE id=?').run(
      gps_lat != null ? +gps_lat : null, gps_lng != null ? +gps_lng : null, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/assets/:id', (req, res) => {
  try { db.prepare('DELETE FROM network_assets WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Summary ───────────────────────────────────────────────────────────────────
router.get('/summary', (req, res) => {
  try {
    const byType = db.prepare(`SELECT type, COUNT(*) count,
      SUM(CASE WHEN status='installed' THEN 1 ELSE 0 END) installed,
      SUM(CASE WHEN status='planned' THEN 1 ELSE 0 END) planned FROM network_assets GROUP BY type`).all();
    const poleRent = db.prepare("SELECT COUNT(*) poles, COALESCE(SUM(monthly_rent),0) monthly FROM network_assets WHERE type='pole' AND monthly_rent > 0").get();
    const nap = db.prepare("SELECT COALESCE(SUM(capacity),0) capacity, COALESCE(SUM(used),0) used FROM network_assets WHERE type='nap'").get();
    res.json({ by_type: byType, rented_poles: poleRent.poles, total_monthly_rent: poleRent.monthly,
      nap_capacity: nap.capacity, nap_used: nap.used, nap_free: nap.capacity - nap.used });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Pole rent → recurring expenses (feeds accounting) ─────────────────────────
router.post('/pole-rent/sync', (req, res) => {
  try {
    const poles = db.prepare("SELECT * FROM network_assets WHERE type='pole' AND monthly_rent > 0").all();
    let created = 0;
    const ins = db.prepare('INSERT INTO recurring_expenses (category,description,amount,day_of_month,active,notes) VALUES (?,?,?,?,1,?)');
    db.transaction(() => {
      for (const p of poles) {
        const ref = 'Pole rent: ' + (p.label || ('#' + p.id));
        const exists = db.prepare("SELECT id FROM recurring_expenses WHERE category='Pole Rent' AND description=?").get(ref);
        if (exists) {
          db.prepare('UPDATE recurring_expenses SET amount=?, active=1 WHERE id=?').run(p.monthly_rent, exists.id);
        } else {
          ins.run('Pole Rent', ref, p.monthly_rent, 1, p.owner ? 'Owner: ' + p.owner : null);
          created++;
        }
      }
    })();
    res.json({ ok: true, poles: poles.length, created, total_monthly: poles.reduce((s, p) => s + p.monthly_rent, 0) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AutoCAD DXF export (clients + network assets as points + labels) ──────────
// Minimal AutoCAD R12 ASCII DXF. Coordinates: X = longitude, Y = latitude
// (degrees). Engineers can georeference/scale in CAD. Layers per entity type.
router.get('/export.dxf', (req, res) => {
  try {
    const clients = db.prepare("SELECT name, gps_lat, gps_lng FROM clients WHERE gps_lat IS NOT NULL AND gps_lng IS NOT NULL").all();
    const assets  = db.prepare("SELECT type, label, gps_lat, gps_lng FROM network_assets WHERE gps_lat IS NOT NULL AND gps_lng IS NOT NULL").all();

    const ent = [];
    const point = (layer, x, y) => `0\nPOINT\n8\n${layer}\n10\n${x}\n20\n${y}\n30\n0\n`;
    const text  = (layer, x, y, s) => `0\nTEXT\n8\n${layer}\n10\n${x}\n20\n${y}\n30\n0\n40\n0.00005\n1\n${String(s).replace(/\n/g, ' ')}\n`;
    for (const c of clients) { ent.push(point('CLIENTS', c.gps_lng, c.gps_lat)); ent.push(text('CLIENTS', c.gps_lng, c.gps_lat, c.name || '')); }
    for (const a of assets) {
      const layer = 'NET_' + (a.type || 'other').toUpperCase();
      ent.push(point(layer, a.gps_lng, a.gps_lat));
      ent.push(text(layer, a.gps_lng, a.gps_lat, (a.type || '') + ' ' + (a.label || '')));
    }
    const dxf = `0\nSECTION\n2\nENTITIES\n${ent.join('')}0\nENDSEC\n0\nEOF\n`;
    res.setHeader('Content-Type', 'application/dxf');
    res.setHeader('Content-Disposition', 'attachment; filename="network-export.dxf"');
    res.send(dxf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
