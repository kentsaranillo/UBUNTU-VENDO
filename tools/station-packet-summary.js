'use strict';
// Reads tcpdump's text metadata, never packet payloads or authorization headers.
const fs=require('node:fs');
const input=fs.readFileSync(process.argv[2],'utf8');
const ip=process.argv[3]||'10.200.0.233',flows=new Map();let retransmissions=0,packets=0;
for(const line of input.split('\n')){
 const m=line.match(/^(\d+\.\d+) IP (\S+) > (\S+): Flags \[([^\]]+)\].*length (\d+)$/);if(!m)continue;
 const inbound=m[2].startsWith(ip+'.');if(!inbound&&!m[3].startsWith(ip+'.'))continue;
 const port=(inbound?m[2]:m[3]).split('.').at(-1),ts=Number(m[1])*1000,len=Number(m[5]);packets++;
 if(!flows.has(port))flows.set(port,{syns:0,synacks:0,seen:new Set()});const f=flows.get(port);
 if(m[4]==='S')f.syns++;
 if(m[4]==='S.'){f.synacks++;if(f.synacks>1)retransmissions++;}
 if(!len)continue;
 const seq=line.match(/seq (\d+):(\d+)/)?.[0],key=(inbound?'in:':'out:')+seq+':'+len;
 if(seq&&f.seen.has(key))retransmissions++;if(seq)f.seen.add(key);
 if(inbound){f.first??=ts;f.last=ts;}
 else if(!f.replied&&f.first){f.replied=true;f.first_to_reply_ms=ts-f.first;f.last_to_reply_ms=ts-f.last;}
}
const completed=[...flows.values()].filter(f=>f.replied),delays=completed.map(f=>f.last_to_reply_ms).sort((a,b)=>a-b);
const q=p=>delays.length?+delays[Math.min(delays.length-1,Math.floor(delays.length*p))].toFixed(3):null;
console.log(JSON.stringify({scope:'TCP metadata only; response status and content were not captured',packets,connections:flows.size,connections_with_request_data:[...flows.values()].filter(f=>f.first).length,connections_with_server_payload:completed.length,observed_tcp_retransmissions:retransmissions,last_inbound_payload_to_first_server_payload_ms:{p50:q(.5),p95:q(.95),max:q(1)}},null,2));
