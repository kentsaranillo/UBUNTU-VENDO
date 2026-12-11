'use strict';
/**
 * Admin integrations/settings API. Shows every engine (payment gateways, SMS,
 * bank, company) with masked secrets + configured status, and saves changes.
 * Saving live-applies to process.env so engines pick up keys without a restart.
 */
const express  = require('express');
const router   = express.Router();
const settings = require('../lib/settings');

const KEYSET = new Set(settings.ALL_KEYS);

// GET — grouped catalog with masked secrets + configured flags
router.get('/', (req, res) => {
  try { res.json({ groups: settings.publicView() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT — save provided keys. Blank secret = leave unchanged; blank non-secret = clear.
router.put('/', (req, res) => {
  try {
    const body = req.body || {};
    let saved = 0;
    for (const [key, value] of Object.entries(body)) {
      if (!KEYSET.has(key)) continue;                          // ignore unknown keys
      if (settings.SECRET_KEYS.has(key) && (value == null || value === '')) continue; // don't wipe secrets on blank
      settings.set(key, value);
      saved++;
    }
    res.json({ ok: true, saved, groups: settings.publicView() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
