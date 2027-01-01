'use strict';
const {spawnSync}=require('node:child_process');
const path=require('node:path');
if(!process.env.TEST_DATABASE_URL){console.error('Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');process.exit(1);}
const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL};
delete env.TEST_API_ONLY;delete env.TEST_STATIC_ONLY;delete env.TEST_PG_RUNTIME;
const node=env.NODE_BINARY||process.execPath;
// Sequential core gateway coverage; never use the live application database.
const files=[
  "admin-presentation.test.js",
  "admin-page.test.js",
  "backup-delete.test.js",
  "coin-mobile.test.js",
  "coin-response.test.js",
  "coin-updates.test.js",
  "core-network-compat.test.js",
  "customer-bypass.test.js",
  "customer-delete.test.js",
  "e2e.test.js",
  "installer.test.js",
  "integration-api.test.js",
  "ipoe-activation.test.js",
  "interface-telemetry.test.js",
  "hardware-telemetry.test.js",
  "live-flow.test.js",
  "live-topology.test.js",
  "loyalty-api.test.js",
  "module-navigation.test.js",
  "network-api.test.js",
  "network-changes.test.js",
  "network-insights.test.js",
  "network-startup.test.js",
  "policy-routing.test.js",
  "policy-routes.test.js",
  "portal-assets.test.js",
  "static-asset-cache.test.js",
  "public-portal-source.test.js",
  "portal-game-themes.test.js",
  "portal-designs.test.js",
  "portal-templates.test.js",
  "postgres-finance.test.js",
  "postgres-import.test.js",
  "postgres-network.test.js",
  "postgres-reads.test.js",
  "postgres-recovery.test.js",
  "remote-access.test.js",
  "service-lifecycle.test.js",
  "server-shutdown.test.js",
  "server-startup-preservation.test.js",
  "retired-isp.test.js",
  "staff-portals.test.js",
  "station-clients.test.js",
  "station-ping.test.js",
  "station-tools.test.js",
  "sticky-wan.test.js",
  "streaming-routing.test.js",
  "subscriber-accounting.test.js",
  "subscriber-delete.test.js",
  "subscriber-payment-access.test.js",
  "subscriber-pool.test.js",
  "subscribers.test.js",
  "subscriber-wakeup.test.js",
  "system-updates.test.js",
  "system-operations.test.js",
  "paid-access-observation.test.js",
  "system-incidents.test.js",
  "credit-reconciliation.test.js",
  "credit-reviews.test.js",
  "credit-recoveries.test.js",
  "tr069-network-api.test.js",
  "tr069-network.test.js",
  "vlan-clients.test.js",
  "vlan-recovery.test.js",
  "voucher-print.test.js",
  "wan-sources.test.js",
  "wan-health.test.js"
];
for(const file of files){
 const result=spawnSync(node,[path.join(__dirname,'../test',file)],{env,stdio:'inherit'});
 if(result.error||result.status!==0){console.error('PostgreSQL tests failed:',file);process.exit(result.status||1);}
}

// Exercise the runtime transaction adapter as well as the direct finance store.
const finance=spawnSync(node,[path.join(__dirname,'../test/postgres-finance.test.js')],{env:{...env,TEST_PG_RUNTIME:'1'},stdio:'inherit'});
if(finance.error||finance.status!==0)process.exit(finance.status||1);
