'use strict';
// Only the explicitly enabled, random-schema Linux QA fixture may invoke this.
// Creates fictional directory records and a temporary owner login, never money.
const {randomUUID,randomBytes}=require('node:crypto');
async function start({api,token,branch,schema,serverBase}){
 if(process.env.VENDO_QA_BUSINESS!=='1'||!/^erp_browser_[a-f0-9]{16}$/.test(schema)||process.env.PG_SCHEMA!==schema||serverBase!=='http://127.0.0.1:3089'||typeof api!=='function')throw Error('ISOLATED_BUSINESS_FIXTURE_REQUIRED');
 if(!/^[a-f0-9-]{36}$/i.test(branch))throw Error('BUSINESS_FIXTURE_BRANCH_REQUIRED');
 const suffix=randomBytes(6).toString('hex'),username='qa-business-owner-'+suffix,password='QA-Business-'+randomBytes(24).toString('base64url');
 const user=await api('/api/admin/users',{username,password,role:'owner'},token,201),ownerToken=(await api('/api/admin/login',{username,password})).token;
 const call=(route,body)=>api('/api/admin/isp/'+route+'?branch='+encodeURIComponent(branch),body,ownerToken);
 const supplier=(await call('erp-supplier-save',{request_id:randomUUID(),expected_revision:0,code:'QA-SUP-'+suffix.toUpperCase(),name:'QA FICTIONAL Supplier '+suffix,contact:'Isolated QA only',phone:'',email:'',address:'Fictional record in disposable database',tax_id:'',enabled:true})).supplier;
 const item=(await call('inventory-item',{expected_revision:0,sku:'QA-CABLE-'+suffix.toUpperCase(),name:'QA FICTIONAL Cable '+suffix,unit:'m',serialized:false,enabled:true,reorder_level:1})).item;
 const person=(await call('erp-staff-save',{request_id:randomUUID(),expected_revision:0,staff_code:'QA-STAFF-'+suffix.toUpperCase(),full_name:'QA FICTIONAL Staff '+suffix,user_id:null,department:'Disposable QA',position:'Fictional field role',active:true})).staff;
 return {metadata:{simulated_business:true,business_schema:schema,business_token:ownerToken,business_owner_id:user.id,business_owner_username:username,business_supplier_id:supplier.id,business_item_id:item.id,business_staff_id:person.id}};
}
module.exports={start};
