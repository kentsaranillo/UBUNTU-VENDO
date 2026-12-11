'use strict';
/* ─────────────────────────────────────────────────────────────────────────────
 * FTTH PON design from a map radius.
 *
 * Given a hub point, a coverage radius, and how many homes to serve, it sizes a two-stage GPON
 * distribution: distribution splitters at the hub, access splitters (NAPs) in the field, the OLT
 * PON ports consumed, an estimated cable schedule, and a costed bill of materials.
 *
 * Two things are kept strictly apart, because conflating them is how these plans go wrong:
 *
 *   CAPACITY  — exact. Ports, splitters and PON ports follow arithmetically from the split
 *               ratios. There is no guesswork here and none is introduced.
 *   COVERAGE  — geometric. Every home must sit within one drop-cable length of a NAP, so a large
 *               thinly-populated radius can need MORE boxes for reach than for ports. Both counts
 *               are computed and the larger wins — you cannot serve a home you cannot reach, nor
 *               one you have no port for.
 *
 * Cable LENGTHS are the only estimated numbers, and they are labelled as estimates throughout.
 * They come from the radius and the drop distance, not from surveyed routes, so the assumptions
 * (drop distance, feeder length) are inputs the planner controls rather than hidden constants.
 * A plan is a starting point for a survey, not a substitute for one — the output says so.
 * ────────────────────────────────────────────────────────────────────────────── */

const R_EARTH = 6371000;
const rad = d => d * Math.PI / 180;

/* Great-circle metres between two points. */
function metresBetween(lat1, lng1, lat2, lng2) {
  const ok = v => typeof v === 'number' && isFinite(v);
  if (![lat1, lng1, lat2, lng2].every(ok)) return null;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Round a core count up to a cable size actually sold.
const STD_CORES = [2, 4, 6, 12, 24, 48, 96, 144, 288];
const stdCore = n => STD_CORES.find(c => c >= n) || Math.ceil(n / 288) * 288;

const money = v => Math.round((v + Number.EPSILON) * 100) / 100;

/* Default unit prices (PHP). Deliberately overridable — a planner that hides its prices produces
 * a cost nobody can check. Callers pass `prices` to override any of these; the UI seeds them from
 * the inventory where a matching item exists. */
const DEFAULT_PRICES = {
  nap_box_8: 850,          // 1x8 NAP / distribution box, loaded
  nap_box_16: 1500,
  splitter_1x8: 450,       // bare PLC splitter modules
  splitter_1x16: 800,
  splitter_1x4: 300,
  splitter_1x2: 220,
  feeder_per_m: 28,        // armoured feeder, per metre (blended core-agnostic default)
  distribution_per_m: 18,  // ADSS distribution, per metre
  drop_per_m: 6,           // drop cable, per metre
  pon_port: 0,             // an OLT PON port already exists; consuming one costs nothing to lay
};

/* The core design. Pure — no database, no I/O — so it is trivially testable and the same numbers
 * appear on screen, in the saved plan, and in a unit test. */
function planFtth(opts = {}) {
  const homes       = Math.max(0, Math.floor(+opts.homes || 0));
  const radiusM     = Math.max(1, +opts.radius_m || 0);
  const napPorts    = [8, 16].includes(+opts.nap_ports) ? +opts.nap_ports : 8;      // access split
  const ponSplit    = [32, 64, 128].includes(+opts.pon_split) ? +opts.pon_split : 64; // homes per PON port
  const dropMaxM    = Math.max(30, +opts.drop_max_m || 150);   // furthest a drop can reach
  const feederM     = opts.feeder_m != null ? Math.max(0, +opts.feeder_m) : Math.round(radiusM * 0.4);
  const prices      = Object.assign({}, DEFAULT_PRICES, opts.prices || {});

  const warnings = [];
  if (homes <= 0) warnings.push('No homes specified — set a demand figure to size the network.');
  // A PON tree splits in two stages: distribution (at the hub) then access (at the NAP). The
  // distribution ratio is whatever gets a PON port from its total budget down to a NAP.
  if (ponSplit % napPorts !== 0) {
    warnings.push(`PON split 1:${ponSplit} is not a whole multiple of the ${napPorts}-port NAP; distribution ratio rounded up, so some PON capacity is unused.`);
  }
  const distRatio = Math.max(1, Math.ceil(ponSplit / napPorts));   // e.g. 64/8 = 1:8 at the hub

  // ── CAPACITY (exact) ────────────────────────────────────────────────────────
  const napsForPorts = homes > 0 ? Math.ceil(homes / napPorts) : 0;
  const ponPorts     = homes > 0 ? Math.ceil(homes / ponSplit) : 0;
  const distSplitters = ponPorts;                       // one 1:distRatio per PON port
  const napSplitters  = napsForPorts;                   // one 1:napPorts per NAP

  // ── COVERAGE (geometric) ────────────────────────────────────────────────────
  // Each NAP reaches homes within dropMax. To keep every home in the radius within reach, the
  // area must be tiled by drop-radius circles: ~ (R/drop)^2, with a packing allowance.
  // Coverage only matters when there are homes to cover — an empty radius builds nothing.
  const napsForReach = homes > 0 ? Math.ceil((radiusM / dropMaxM) ** 2 * 0.9) : 0;
  const naps = Math.max(napsForPorts, napsForReach);
  const reachDriven = napsForReach > napsForPorts;
  if (reachDriven && homes > 0) {
    warnings.push(`Reach, not ports, sets the box count: ${naps} NAPs are needed to keep every home within a ${dropMaxM} m drop, though only ${napsForPorts} are needed for the ${homes} ports. Expect under-filled boxes — normal for a spread-out area.`);
  }
  // If coverage forced more NAPs, they still need feeding, which can raise PON ports and splitters.
  const napsFinal = naps;
  const distSplittersFinal = Math.max(distSplitters, Math.ceil(napsFinal / distRatio));
  const ponPortsFinal = Math.max(ponPorts, distSplittersFinal);

  // ── CABLE (estimated — labelled everywhere) ─────────────────────────────────
  // Distribution reaches each NAP; NAPs tile the area ~2 drop-radii apart, so a spanning estimate
  // is naps × 2·drop. Drops average half the max reach. Feeder is hub → area, an input.
  // Nothing to feed if there are no NAPs — no feeder, no distribution, no drops.
  const feederRun     = napsFinal > 0 ? feederM : 0;
  const distributionM = Math.round(napsFinal * 2 * dropMaxM);
  const dropM         = Math.round(homes * dropMaxM * 0.5);
  const feederCores   = stdCore(Math.max(2, ponPortsFinal));
  const distCores     = stdCore(Math.max(2, distSplittersFinal));

  // ── BILL OF MATERIALS ───────────────────────────────────────────────────────
  const napBoxKey  = napPorts === 16 ? 'nap_box_16' : 'nap_box_8';
  const napSplKey  = napPorts === 16 ? 'splitter_1x16' : 'splitter_1x8';
  const distSplKey = distRatio >= 16 ? 'splitter_1x16' : distRatio >= 8 ? 'splitter_1x8'
                   : distRatio >= 4 ? 'splitter_1x4' : 'splitter_1x2';
  const bom = [
    { item: `NAP box (1:${napPorts})`, qty: napsFinal, unit: 'ea', unit_cost: prices[napBoxKey], est: false },
    { item: `Access splitter 1:${napPorts}`, qty: napSplitters, unit: 'ea', unit_cost: prices[napSplKey], est: false },
    { item: `Distribution splitter 1:${distRatio}`, qty: distSplittersFinal, unit: 'ea', unit_cost: prices[distSplKey], est: false },
    { item: `Feeder cable (${feederCores}-core)`, qty: feederRun, unit: 'm', unit_cost: prices.feeder_per_m, est: true },
    { item: `Distribution cable (${distCores}-core)`, qty: distributionM, unit: 'm', unit_cost: prices.distribution_per_m, est: true },
    { item: 'Drop cable', qty: dropM, unit: 'm', unit_cost: prices.drop_per_m, est: true },
  ].map(r => ({ ...r, subtotal: money(r.qty * r.unit_cost) }));

  const total = money(bom.reduce((t, r) => t + r.subtotal, 0));
  const perHome = homes > 0 ? money(total / homes) : 0;

  return {
    inputs: { homes, radius_m: radiusM, nap_ports: napPorts, pon_split: ponSplit, drop_max_m: dropMaxM, feeder_m: feederM, dist_ratio: distRatio },
    capacity: {
      naps: napsFinal,
      naps_for_ports: napsForPorts, naps_for_reach: napsForReach, reach_driven: reachDriven,
      access_splitters: napSplitters, distribution_splitters: distSplittersFinal,
      olt_pon_ports: ponPortsFinal,
      total_split: `1:${napPorts} × 1:${distRatio} = 1:${napPorts * distRatio}`,
      ports_available: napsFinal * napPorts, ports_used: homes,
      spare_ports: napsFinal * napPorts - homes,
    },
    cable_estimate: {
      feeder_m: feederM, feeder_cores: feederCores,
      distribution_m: distributionM, distribution_cores: distCores,
      drop_m: dropM, note: 'Cable lengths are planning estimates from the radius and drop distance, not surveyed routes.',
    },
    bom, total_cost: total, cost_per_home: perHome,
    warnings,
  };
}

module.exports = { planFtth, metresBetween, DEFAULT_PRICES, stdCore };
