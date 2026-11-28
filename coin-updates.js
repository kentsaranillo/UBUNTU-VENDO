'use strict';
function createCoinUpdates({streams,read,view}){
  const pending=new Map();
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
          try{res.write(message);}catch{listeners.delete(res);}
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
    id=Number(id);
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store, no-transform',connection:'keep-alive','x-accel-buffering':'no'});
    res.socket?.setNoDelay(true);res.flushHeaders?.();
    const listeners=streams.get(id)||new Set();listeners.add(res);streams.set(id,listeners);
    const keepAlive=setInterval(()=>{try{if(!res.destroyed&&!res.writableEnded)res.write(': keepalive\n\n');}catch{}},10000);keepAlive.unref();
    res.once('close',()=>{clearInterval(keepAlive);listeners.delete(res);if(!listeners.size&&streams.get(id)===listeners)streams.delete(id);});
    // Subscribe before taking a fresh snapshot. Never reuse the earlier auth
    // read, which may predate a coin committed while the stream was opening.
    await publish(id);
  }
  return {publish,subscribe};
}
module.exports={createCoinUpdates};
