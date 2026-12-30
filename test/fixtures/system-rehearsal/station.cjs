'use strict';
// Independent event loop, like firmware: HTTP clients may block the flow driver.
const fs = require('node:fs');
const spec = JSON.parse(fs.readFileSync(process.env.KINGSOS_REHEARSAL_SPEC, 'utf8'));
require('./guard.cjs').guard(spec);
const device = JSON.parse(process.env.KINGSOS_REHEARSAL_DEVICE);
let stopped = false, session = Number(device.session_id), samples = 0;
const shutdown = new AbortController();
process.on('SIGTERM', () => { stopped = true; shutdown.abort(); });
async function main() {
  while (!stopped) {
    try {
      const started = performance.now(), sent = session;
      const response = await fetch('http://127.0.0.1:3080/api/device/heartbeat', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-vendo-device': device.hardware,
          authorization: 'Bearer ' + device.token },
        body: JSON.stringify({ coin_slot: session ? 'enabled' : 'disabled', active_session_id: session || null,
          uptime_seconds: 100, free_heap: 24000, rssi: -50 }),
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(8000)])
      });
      if (!response.ok) throw Error('Private station heartbeat HTTP ' + response.status);
      const body = await response.json();
      session = Number(body.active_session_id) || 0;
      if (samples++ < 8) console.log(JSON.stringify({ heartbeat_ms: Math.round(performance.now() - started),
        session_sent: sent, session_returned: session, slot_enabled_requested: body.coin_slot_enabled }));
    } catch (error) {
      if (!stopped) console.error(error.message.startsWith('Private station') ? error.message : 'Private station heartbeat retry');
    }
    if (!stopped) await new Promise(resolve => setTimeout(resolve, 500));
  }
}
main().catch(() => { console.error('Private station simulator failed'); process.exitCode = 1; });
