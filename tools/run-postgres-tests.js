'use strict';
const {spawnSync}=require('node:child_process');
const path=require('node:path');
if(!process.env.TEST_DATABASE_URL){console.error('Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');process.exit(1);}
const env={...process.env,DATABASE_URL:process.env.TEST_DATABASE_URL};
delete env.TEST_API_ONLY;delete env.TEST_STATIC_ONLY;delete env.TEST_PG_RUNTIME;
const node=env.NODE_BINARY||process.execPath;
// Cover additive ERP schemas and operator workflows against native PostgreSQL.
for(const file of ['isp-erpnext-bridge.test.js','isp-backup-roundtrip.test.js','isp-schema-lock.test.js','isp-ftth-map.test.js','isp-setup-status.test.js','isp-fiber-drums.test.js','isp-company-finance.test.js','isp-work-schedule.test.js','isp-olt-telemetry.test.js','isp-notification-delivery.test.js']){
  const result=spawnSync(node,[path.join(__dirname,'../test',file)],{env,stdio:'inherit'});
  if(result.error||result.status!==0){console.error('PostgreSQL tests failed:',file);process.exit(result.status||1);}
}
// Rehearse the operator journey against the actual HTTP application first.
for (const file of ['isp-payment-recovery-http.test.js','isp-payment-access.test.js','subscriber-payment-access.test.js','isp-routeros-restricted.test.js','isp-company-profile.test.js','isp-company-settings.test.js','isp-radius-settings.test.js','isp-billing-reminders.test.js','isp-branch-payments.test.js','isp-routeros.test.js','isp-subscriber-address.test.js','isp-cpe-controls.test.js','isp-sales-tax.test.js','isp-workforce.test.js','isp-erp-payroll.test.js','isp-payroll-flow.test.js','isp-erp-finance.test.js','isp-erp-purchasing.test.js','isp-erp-staff.test.js','isp-erp-expenses.test.js','isp-business-flow.test.js','isp-device-config.test.js','isp-device-diagnostics.test.js','isp-firmware.test.js','isp-firmware-delivery.test.cjs','isp-onu-flow.test.js','tr069-dynamic.test.js','vlan-recovery.test.js','subscriber-pool.test.js','isp-subscriber-network.test.js','erp-auth.test.js','erp-flow.test.js','tr069-network.test.js','tr069-network-api.test.js','isp-acs-ingress.test.cjs','isp-devices-http.test.js','isp-tr069.test.js','isp-olt.test.js','isp-policy-rollout.test.js','isp-billing-enrollment.test.js','isp-billing-automation.test.js','isp-billing-access.test.js','isp-billing-terms.test.js','isp-billing-modes.test.js','isp-signup-http.test.js','isp-client-workflow.test.js','isp-guided-http.test.js']) {
  const result=spawnSync(node,[path.join(__dirname,'../test',file)],{env,stdio:'inherit'});
  if(result.error||result.status!==0){console.error('PostgreSQL tests failed:',file);process.exit(result.status||1);}
}
for(const file of ['isp-billing-workspace.test.js','isp-imported-ui.test.js','isp-documents.test.js','isp-operating-flow.test.js','isp-operations.test.js','isp-inventory.test.js','isp-http-integration.test.js','isp-checkout.test.js','isp-support.test.js','isp-fiber.test.js','isp-customer-portal.test.js','isp-crm.test.js','isp-work-orders.test.js','isp-reporting.test.js','isp-transport.test.js','isp-connection.test.js','isp-gateway-sync.test.js','isp-activation.test.js','isp-billing.test.js','isp-monitoring.test.js','isp-radius.test.js','isp-platform.test.js','subscriber-accounting.test.js','subscribers.test.js','coin-response.test.js','station-ping.test.js','vlan-clients.test.js','streaming-routing.test.js','policy-routing.test.js','customer-bypass.test.js','network-startup.test.js','network-api.test.js','network-insights.test.js','network-changes.test.js','voucher-print.test.js','portal-assets.test.js','remote-access.test.js','wan-sources.test.js','sticky-wan.test.js','system-updates.test.js','module-navigation.test.js','admin-presentation.test.js','loyalty-api.test.js','interface-telemetry.test.js','installer.test.js','postgres-recovery.test.js','coin-updates.test.js','coin-mobile.test.js','e2e.test.js','staff-portals.test.js','postgres-import.test.js','postgres-network.test.js','postgres-reads.test.js','station-clients.test.js','customer-delete.test.js','postgres-finance.test.js','postgres-finance.test.js']){
  const runtime=file==='postgres-finance.test.js'&&env.FINANCE_ALREADY_TESTED==='1';
  const childEnv={...env,...(runtime?{TEST_PG_RUNTIME:'1'}:{})};
  const result=spawnSync(node,[path.join(__dirname,'../test',file)],{env:childEnv,stdio:'inherit'});
  if(result.error||result.status!==0){console.error('PostgreSQL tests failed:',file);process.exit(result.status||1);}
  if(file==='postgres-finance.test.js')env.FINANCE_ALREADY_TESTED='1';
}
