/* Planning checks only: no device polling or network configuration changes. */
(function(root){
  'use strict';
  function ipKey(value){
    const address=String(value||'').trim().split('/')[0];
    if(/^\d{1,3}(\.\d{1,3}){3}$/.test(address)){
      const parts=address.split('.').map(Number);return parts.every(n=>n<=255)?parts.join('.'):'';
    }
    if(address.includes(':'))try{return new URL('http://['+address+']/').hostname.toLowerCase();}catch(_){}
    return '';
  }
  function inspect(nodes,edges){
    const issues=[],byId=new Map(nodes.map(n=>[n.id,n])),connected=new Set(),ips=new Map(),pairs=new Map();
    for(const n of nodes){const key=ipKey(n.ip);if(key){if(!ips.has(key))ips.set(key,[]);ips.get(key).push(n);}}
    for(const [ip,group] of ips)if(group.length>1)issues.push({kind:'duplicate-ip',title:'Duplicate IP: '+ip,detail:'Check whether these devices intentionally share an address or use separate networks.',ids:group.map(n=>n.id)});
    for(const edge of edges){
      if(!byId.has(edge.source)||!byId.has(edge.target)){issues.push({kind:'missing-endpoint',title:'Connection has a missing device',detail:'Review this connection.',ids:[edge.id]});continue;}
      connected.add(edge.source);connected.add(edge.target);
      const key=JSON.stringify([edge.source,edge.target].sort());if(!pairs.has(key))pairs.set(key,[]);pairs.get(key).push(edge);
    }
    for(const group of pairs.values())if(group.length>1)issues.push({kind:'parallel-links',title:'Multiple connections between the same devices',detail:'These may be intentional redundant links. Check their ports and cable details.',ids:group.map(e=>e.id)});
    for(const n of nodes)if(!['note','rack','device'].includes(n.type)&&!connected.has(n.id))issues.push({kind:'unconnected',title:'Unconnected: '+n.label,detail:'No connection is drawn for this device.',ids:[n.id]});
    return issues;
  }
  const api={inspect,ipKey};if(typeof module==='object'&&module.exports)module.exports=api;else root.NetworkTopologyChecks=api;
})(typeof window!=='undefined'?window:globalThis);
