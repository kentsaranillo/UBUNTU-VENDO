'use strict';
const zlib=require('node:zlib');
const {acceptedEncoding}=require('./portal-assets');

// Only published public presentation source uses this response. Access, coin,
// identity, payment and administrator responses keep their existing handlers.
function sendPublicPortalSource(req,res,payload){
 const raw=Buffer.from(JSON.stringify(payload));
 const encoding=raw.length>=1024?acceptedEncoding(req.headers['accept-encoding']):'';
 const body=encoding==='br'?zlib.brotliCompressSync(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:4}}):encoding==='gzip'?zlib.gzipSync(raw,{level:6}):raw;
 res.writeHead(200,{'content-type':'application/json; charset=utf-8','content-length':body.length,'cache-control':'no-store',vary:'Accept-Encoding',...(encoding?{'content-encoding':encoding}:{})});
 res.end(body);
}
module.exports={sendPublicPortalSource};
