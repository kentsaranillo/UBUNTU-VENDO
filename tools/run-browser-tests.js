'use strict';
const {spawnSync}=require('node:child_process'),path=require('node:path');
// Each suite serves its own fixtures. No live gateway URL or credentials.
const files=['admin-audit','backup-delete','compact-tables','customer-batch','hardware-info','kingsos-layout','live-flow','live-topology','loyalty-admin','loyalty','management-theme','mobile-row-actions','network-control-center','network-uplink','network-vlan-navigation','rate-selection','rates-unified','staff-theme','station-clients','station-tools-layout','station-tools','system-operations','portal-game-themes','portal-art-performance','ad-showcase-refined','portal-code-editor','portal-code-pro','portal-live-preview','portal-template-copies','portal-custom-runtime','portal-runtime-performance','subscriber-pool','subscribers','table-viewport','topology-clock','wan-overview-clock'];
let failed=false;
for(const name of files){const start=Date.now(),r=spawnSync(process.execPath,[path.resolve(__dirname,'../test/'+name+'.browser.cjs')],{env:process.env,stdio:'inherit',timeout:180000});console.log(JSON.stringify({suite:name,pass:r.status===0&&!r.error,ms:Date.now()-start}));if(r.error||r.status!==0)failed=true;}
if(failed)process.exitCode=1;
