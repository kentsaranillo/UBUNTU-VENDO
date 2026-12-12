'use strict';
const fs=require('node:fs'),path=require('node:path');
const ROOT=path.join(__dirname,'../integrations/mikrotik-billing/public');
function headers(nonce){if(!/^[a-zA-Z0-9+/_-]{16,80}={0,2}$/.test(nonce))throw Error('Invalid billing page nonce');return {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-"+nonce+"'; script-src-attr 'unsafe-inline'; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'"};}
function html(nonce){
 let s=fs.readFileSync(path.join(ROOT,'index.html'),'utf8');
 s=s.replace(/<head>/i,'<head><link rel="stylesheet" href="/assets/print-documents.css?v=1"><script src="/assets/print-documents.js?v=1"></script><script src="/assets/isp-billing-bridge.js?v=1"></script>');
 s=s.replace(/(src|href)="\/(?!\/)/g,'$1="/isp-billing/assets/');
 // The inserted VendoOS files use the current shared public asset boundary.
 s=s.replaceAll('/isp-billing/assets/assets/','/assets/');
 s=s.replace("async function api(path, method = 'GET', body = null) {","async function api(path, method = 'GET', body = null) {if(window.VendoOsBridge)return window.VendoOsBridge.request(path,method,body);");
 s=s.replace("try { const su = await (await fetch('/api/setup/status'))","try { if(!window.VendoOsBridge){ const su = await (await fetch('/api/setup/status'))").replace("location.href = '/setup.html'; return; } } catch (_) {}","location.href = '/setup.html'; return; } }} catch (_) {}");
 s=s.replace("const requested = FIBER_PORTAL_MODE ? 'fiber' : (_START_PARAMS.get('page') || 'dashboard');","const requested = window.VendoOsBridge?'invoices':FIBER_PORTAL_MODE ? 'fiber' : (_START_PARAMS.get('page') || 'dashboard');");
 s=s.replace("if (!FIBER_PORTAL_MODE) {","if (!FIBER_PORTAL_MODE && !window.VendoOsBridge) {");
 s=s.replace(/<script[^>]+src="https:[^"]*Chart[.]js[^"]*"[^>]*><[/]script>/g,'');
 s=s.replace('Create charges, collect open bills, and review every receipt in one place.','Review invoices and print documents. Use Manage billing for payments and changes.');
 s=s.replace("<h5 class=\"fw-bold\">${p.name}</h5>","<h5 class=\"fw-bold\">${esc(p.name)}</h5>").replace("${p.description||''}","${esc(p.description||'')}");
 s=s.replaceAll('Print Temporary Receipt','Print invoice');
 s=s.replace('<td><strong>#${i.id}</strong></td>','<td><strong>${esc(i.invoice_no||String(i.id))}</strong></td>');
 s=s.replace(/@import url\('https:\/\/fonts\.googleapis\.com[^']*'\);/g,'');
 s=s.replace("if ('serviceWorker' in navigator) {","if (!window.VendoOsBridge && 'serviceWorker' in navigator) {");
 s=s.replace('function fiberOfflineBootstrap() {','function fiberOfflineBootstrap() {if(window.VendoOsBridge)return;');
 if(nonce){headers(nonce);s=s.replace(/<script\b([^>]*)>([\s\S]*?)<[/]script>/gi,(all,attrs,body)=>/\bsrc\s*=/.test(attrs)?all:'<script nonce="'+nonce+'"'+attrs+'>'+body+'</script>');}
 return s;
}
function asset(name){if(name.includes('..')||!/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:js|css|svg|png|webmanifest|woff2?|ttf|eot)$/.test(name))return null;const p=path.resolve(ROOT,name);return p.startsWith(ROOT+path.sep)&&fs.existsSync(p)&&fs.statSync(p).isFile()?p:null;}
module.exports={html,asset,headers};
