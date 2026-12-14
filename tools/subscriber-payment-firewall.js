'use strict';
const payment=require('./subscriber-payment-access'),dns=require('./subscriber-payment-dns');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process');
const MAX_NFT_BYTES=16*1024*1024;
function runNftBatch(input,{directory=os.tmpdir(),args=['-f','-'],execute=execFileSync,timeout=15000}={}){
 const bytes=typeof input==='string'?Buffer.from(input):Buffer.isBuffer(input)?input:null;
 if(!bytes||bytes.length>MAX_NFT_BYTES)throw Error('Subscriber nft batch exceeds its bounded input size');
 if(!Array.isArray(args)||!(args.length===2&&args[0]==='-f'&&args[1]==='-'||args.length===3&&args[0]==='-c'&&args[1]==='-f'&&args[2]==='-'))throw Error('Unsupported subscriber nft batch operation');
 const temporary=fs.mkdtempSync(path.join(directory,'subscriber-nft-')),file=path.join(temporary,'rules.nft');let failure;
 try{
  fs.chmodSync(temporary,0o700);fs.writeFileSync(file,bytes,{mode:0o600,flag:'wx'});
  return execute('/usr/sbin/nft',[...args.slice(0,-1),file],{encoding:'utf8',maxBuffer:8*1024*1024,timeout,stdio:['ignore','pipe','pipe']});
 }catch(error){failure=error;throw error;}
 finally{
  let cleanup;
  try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')cleanup=error;}
  try{fs.rmdirSync(temporary);}catch(error){if(error.code!=='ENOENT')cleanup||=error;}
  if(cleanup){if(failure)failure.cleanup_error=cleanup.message;else throw cleanup;}
 }
}
const definitions=` set payment_ppp { type ifname . ipv4_addr; flags timeout; timeout 10s; }
 set payment_pairs { type ether_addr . ipv4_addr; flags timeout; timeout 10s; }
 set payment_ips { type ipv4_addr; flags timeout; timeout 10s; }
 set payment_portals { type ipv4_addr . ipv4_addr . inet_service; flags timeout; timeout 10s; }
 set payment_destinations { type ipv4_addr . ipv4_addr . inet_service; flags timeout; timeout 60s; size 131072; }
`;
const identity=(intf,side='in',restricted=true)=>side==='in'?(intf?`iifname "${intf}" ether saddr . ip saddr @${restricted?'payment_pairs':'ipoe_pairs'}`:`iifname "vppp*" meta iifname . ip saddr @${restricted?'payment_ppp':'authorized'}`):(intf?`oifname "${intf}" ip daddr @${restricted?'payment_ips':'ipoe_ips'}`:`oifname "vppp*" meta oifname . ip daddr @${restricted?'payment_ppp':'authorized'}`);
function inputRules(intf){return [intf,null].filter((v,i)=>v||i===1).map(i=>`${identity(i)} meta l4proto { tcp, udp } ct status dnat ct original proto-dst 53 th dport 5355 accept
 ${identity(i)} meta l4proto tcp ip saddr . ip daddr . tcp dport @payment_portals accept
 ${identity(i,'in',false)} meta l4proto tcp ip saddr . ip daddr . tcp dport @payment_portals accept`).join('\n ')+'\n';}
function forwardRules(intf,{portal=false}={}){
 const destination=portal?'payment_portals':'payment_destinations';return [intf,null].filter((v,i)=>v||i===1).map(i=>`${identity(i)} meta l4proto tcp ip saddr . ip daddr . tcp dport @${destination} ip saddr @accounting_upload return
 ${identity(i,'out')} meta l4proto tcp ip daddr . ip saddr . tcp sport @${destination} ct state established ip daddr @accounting_download return`+(portal?`\n ${identity(i,'in',false)} meta l4proto tcp ip saddr . ip daddr . tcp dport @payment_portals ip saddr @accounting_upload return
 ${identity(i,'out',false)} meta l4proto tcp ip daddr . ip saddr . tcp sport @payment_portals ct state established ip daddr @accounting_download return`:'' )).join('\n ')+'\n';
}
function natRules(intf){return ` chain payment_dns_redirect { type nat hook prerouting priority dstnat - 20; policy accept;
 ${intf?identity(intf)+' meta l4proto { tcp, udp } th dport 53 redirect to :5355\n ':''}${identity(null)} meta l4proto { tcp, udp } th dport 53 redirect to :5355
 }
`;}
const ttl=(date,now,max=10)=>date?Math.max(1,Math.min(max,Math.ceil((Date.parse(date)-now)/1000))):max;
function batch(c,sessions,accounts,{ready=false,pins=[],now=Date.now()}={}){
 const full=sessions.filter(a=>a.access_mode===undefined||a.access_mode==='full'),restricted=ready?sessions.filter(a=>a.access_mode==='restricted'):[],ipoe=c.enabled&&c.ipoe?accounts.filter(a=>a.kind==='ipoe'&&payment.mode(a,now)==='full'):[],limited=ready&&c.enabled&&c.ipoe?accounts.filter(a=>a.kind==='ipoe'&&payment.mode(a,now)==='restricted'):[];
 const rows=[['authorized',full.map(r=>`"${r.interface}" . ${r.ip} timeout ${ttl(r.authorization_until,now)}s`)],['ipoe_pairs',ipoe.map(a=>`${a.mac} . ${a.ip_address} timeout ${ttl(a.expires_at,now)}s`)],['ipoe_ips',ipoe.map(a=>`${a.ip_address} timeout ${ttl(a.expires_at,now)}s`)],['payment_ppp',restricted.map(r=>`"${r.interface}" . ${r.ip} timeout ${ttl(r.payment_access?.valid_until,now)}s`)],['payment_pairs',limited.map(a=>`${a.mac} . ${a.ip_address} timeout ${ttl(payment.grant(a,now)?.valid_until,now)}s`)],['payment_ips',limited.map(a=>`${a.ip_address} timeout ${ttl(payment.grant(a,now)?.valid_until,now)}s`)],['payment_portals',ready?accounts.flatMap(a=>{const grant=payment.grant(a,now);return grant&&payment.mode(a,now)!=='blocked'?[`${a.ip_address} . ${grant.portal_ipv4} . ${grant.portal_port} timeout ${ttl(grant.valid_until,now)}s`]:[];}):[]]];
 return rows.map(([name,values])=>`flush set inet vendo_subscribers ${name}\n`+(values.length?`add element inet vendo_subscribers ${name} { ${values.join(', ')} }\n`:'')).join('')+dns.pinBatch(ready?pins:[],now);
}
module.exports={definitions,inputRules,forwardRules,natRules,batch,runNftBatch,MAX_NFT_BYTES};
