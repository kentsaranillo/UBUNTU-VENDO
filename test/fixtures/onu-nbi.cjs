'use strict';
// Opt-in private-schema QA provider. Never points at installed GenieACS or real equipment.
const http=require('node:http'),{randomUUID}=require('node:crypto'),tr=require('../../tools/isp-tr069');
async function start({db,api,token,branch,plan,gateway}){
 const stamp=()=>new Date().toISOString(),v=x=>({_value:x,_timestamp:stamp(),_writable:true});let lastInform=stamp(),ssid='QA Home',posts=0;
 const raw=()=>({_id:'001122-QA-ONU0001',_lastInform:lastInform,Device:{DeviceInfo:{Manufacturer:v('QA vendor'),ManufacturerOUI:v('001122'),ModelName:v('QA virtual ONU'),ProductClass:v('QA-VIRTUAL-ONU'),HardwareVersion:v('QA-H1'),SerialNumber:v('QAONU0001'),SoftwareVersion:v('QA 1.0'),UpTime:v(1000)},ManagementServer:{PeriodicInformInterval:v(60)},WiFi:{SSID:{1:{SSID:v(ssid)}},AccessPoint:{1:{SSIDReference:v('Device.WiFi.SSID.1.'),Security:{KeyPassphrase:v('QA-PRIVATE-KEY')}}}}}});
 const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1'),reply=data=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(data));};if(req.method==='POST'&&u.pathname.endsWith('/tasks')){let body='';req.on('data',b=>{body+=b;if(body.length>8192)req.destroy();});req.on('end',()=>{try{const task=JSON.parse(body);if(task.name==='setParameterValues')for(const [key,value]of task.parameterValues||[])if(key==='Device.WiFi.SSID.1.SSID')ssid=value;lastInform=stamp();setTimeout(()=>{lastInform=stamp();},25);posts++;reply({_id:posts.toString(16).padStart(24,'0')});}catch{res.statusCode=400;reply({error:'Fixture task rejected'});}});}else if(req.method==='GET'&&u.pathname==='/devices/'){const query=JSON.parse(u.searchParams.get('query')||'{}'),r=raw();reply(!query._id||r._id>query._id.$gt?[r]:[]);}else if(req.method==='GET'&&['/tasks/','/faults/'].includes(u.pathname))reply([]);else{res.statusCode=404;reply({error:'Fixture route not found'});}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{const customer=await api('/api/admin/isp/customers?branch='+branch,{name:'QA ONU Customer',phone:'',address:'Isolated QA record',reference:'ONU-QA'},token,201);
 const created=await api('/api/admin/isp/service-from-plan?branch='+branch,{request_id:randomUUID(),customer_id:customer.id,plan_id:plan.id,gateway_id:gateway.id,expected_plan_revision:plan.revision},token);
 const config=await db.get('SELECT revision FROM isp_tr069_config WHERE id=1');await api('/api/admin/isp/tr069-config?branch='+branch,{expected_revision:config.revision,enabled:true,base_url:'http://127.0.0.1:'+server.address().port,username:'',password:'',interval_seconds:30},token);
 const id=randomUUID(),p=tr.sanitize(raw());await db.query('INSERT INTO isp_tr069_devices(id,acs_id,payload) VALUES($1,$2,$3)',[id,p.acs_id,JSON.stringify(p)]);
 return {metadata:{customer_id:customer.id,service_id:created.service.id,device_id:id,simulated_acs:true},close:()=>new Promise(resolve=>server.close(resolve))};
 }catch(error){await new Promise(resolve=>server.close(resolve));throw error;}
}
module.exports={start};
