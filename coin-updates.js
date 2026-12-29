'use strict';
function createCoinUpdates({streams,read,view}){
  const pending=new Map();let closing=false;
  function publish(id){
    id=Number(id);
    const previous=pending.get(id)||Promise.resolve();
    const task=previous.catch(()=>{}).then(async()=>{
      const row=await read(id);if(!row)return null;
      const snapshot=await view(row),listeners=streams.get(id);
      if(listeners){
        const message=`data: ${JSON.stringify(snapshot)}\n\n`;
        for(const res of [...listeners]){
          if(res.destroyed||res.writableEnded){listeners.delete(res);continue;}
          try{if(res.write(message)===false){listeners.delete(res);res.destroy?.();}}catch{listeners.delete(res);res.destroy?.();}
        }
        if(row.status!=='open'){
          for(const res of [...listeners]){try{res.end();}catch{}}
          if(streams.get(id)===listeners)streams.delete(id);
        }
      }
      return snapshot;
    });
    pending.set(id,task);
    const clear=()=>{if(pending.get(id)===task)pending.delete(id);};
    task.then(clear,clear);
    return task;
  }
  async function subscribe(req,res,id){
    if(closing)throw Object.assign(new Error('Coin updates are restarting'),{status:503});
    id=Number(id);
    if((streams.get(id)?.size||0)>=8||[...streams.values()].reduce((n,set)=>n+set.size,0)>=4096)throw Object.assign(new Error('Too many coin update connections'),{status:429});
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store, no-transform',connection:'keep-alive','x-accel-buffering':'no'});
    res.socket?.setNoDelay(true);res.flushHeaders?.();
    const listeners=streams.get(id)||new Set();listeners.add(res);streams.set(id,listeners);
    const keepAlive=setInterval(()=>{try{if(!res.destroyed&&!res.writableEnded)res.write(': keepalive\n\n');}catch{}},10000);keepAlive.unref();
    res.once('close',()=>{clearInterval(keepAlive);listeners.delete(res);if(!listeners.size&&streams.get(id)===listeners)streams.delete(id);});
    // Subscribe before taking a fresh snapshot. Never reuse the earlier auth
    // read, which may predate a coin committed while the stream was opening.
    try{await publish(id);}catch(error){res.destroy?.();throw error;}
  }
  function close(){
    closing=true;
    // Ending transport connections leaves the session and all credited money
    // untouched. EventSource reconnects and reads a fresh snapshot after reload.
    for(const listeners of [...streams.values()])for(const res of [...listeners]){try{res.end();}catch{res.destroy?.();}}
    streams.clear();
    return Promise.allSettled([...pending.values()]);
  }
  return {publish,subscribe,close};
}
module.exports={createCoinUpdates};
