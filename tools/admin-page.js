'use strict';
const {randomBytes}=require('node:crypto');
const PLACEHOLDER='__KINGSOS_EDITOR_NONCE__';
function createAdminPage(html,nonce=randomBytes(18).toString('base64')){
 if(typeof nonce!=='string'||!/^[A-Za-z0-9+/]{24}$/.test(nonce))throw Error('Invalid administrator style nonce.');
 if(typeof html!=='string'||!html.includes(PLACEHOLDER))throw Error('Administrator editor nonce placeholder is missing.');
 return {nonce,html:html.replaceAll(PLACEHOLDER,nonce),policy:"default-src 'self'; img-src 'self' data:; style-src 'self' 'nonce-"+nonce+"'; script-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'"};
}
module.exports={createAdminPage,PLACEHOLDER};
