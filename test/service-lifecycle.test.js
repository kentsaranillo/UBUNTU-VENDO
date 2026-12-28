'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
for(const name of ['vendo-access-sync','vendo-subscriber-worker'])test(name+' survives web maintenance while retaining startup ordering and database dependency',()=>{
 const text=fs.readFileSync(path.join(__dirname,'../deploy/debian/'+name+'.service'),'utf8');
 const values=key=>text.split(/\r?\n/).filter(l=>l.startsWith(key+'=')).flatMap(l=>l.slice(key.length+1).trim().split(/\s+/));
 assert(!values('Requires').includes('debian-vendoos.service'),'Paid access workers must not be restarted by web-service maintenance');
 assert(values('After').includes('debian-vendoos.service'));assert(values('Wants').includes('debian-vendoos.service'));assert(values('Requires').includes('postgresql.service'));
 if(name==='vendo-access-sync')assert(values('Requires').includes('vendo-firewall.service'));
 assert.match(text,/Restart=always/);
});
