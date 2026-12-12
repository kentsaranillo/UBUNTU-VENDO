'use strict';
const {createHash}=require('node:crypto');
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
const KEYS=['manufacturer','model','oui','product_class','hardware_version','software_version'];
const stamp=v=>{const n=v instanceof Date?v.getTime():Date.parse(v);return Number.isFinite(n)?new Date(n).toISOString():null;};
const clean=v=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f]/g,'').slice(0,160):'';
function identity(v={}){return Object.fromEntries(KEYS.map(k=>[k,clean(v[k])]));}
function compatible(a,b){return KEYS.every(k=>a?.[k]&&b?.[k]&&a[k]===b[k]);}
function qualifiedIdentity(a){return KEYS.every(k=>typeof a?.[k]==='string'&&a[k]&&!/[\x00-\x1f\x7f*?]/.test(a[k]));}
function definition(path){
 if(/^(Device|InternetGatewayDevice)\.ManagementServer\.PeriodicInformInterval$/.test(path))return {label:'Inform interval',type:'xsd:unsignedInt',kind:'interval'};
 if(/^(Device|InternetGatewayDevice)\.ManagementServer\.PeriodicInformEnable$/.test(path))return {label:'Periodic informing',type:'xsd:boolean',kind:'enable'};
 if(/^Device\.WiFi\.SSID\.\d+\.SSID$/.test(path)||/^InternetGatewayDevice\.LANDevice\.\d+\.WLANConfiguration\.\d+\.SSID$/.test(path))return {label:'WiFi name',type:'xsd:string',kind:'ssid'};
 if(/^Device\.WiFi\.AccessPoint\.\d+\.Security\.(KeyPassphrase|PreSharedKey)$/.test(path)||/^InternetGatewayDevice\.LANDevice\.\d+\.WLANConfiguration\.\d+\.(KeyPassphrase|PreSharedKey\.\d+\.PreSharedKey)$/.test(path))return {label:'WiFi password',type:'xsd:string',kind:'wifi_key',secret:true};
 if(/^Device\.PPP\.Interface\.\d+\.(Username|Password)$/.test(path)||/^InternetGatewayDevice\.WANDevice\.\d+\.WANConnectionDevice\.\d+\.WANPPPConnection\.\d+\.(Username|Password)$/.test(path))return {label:path.endsWith('.Password')?'PPPoE password':'PPPoE username',type:'xsd:string',kind:path.endsWith('.Password')?'ppp_password':'ppp_username',secret:path.endsWith('.Password')};
 if(/^Device\.Ethernet\.VLANTermination\.\d+\.VLANID$/.test(path)||/^InternetGatewayDevice\.WANDevice\.\d+\.WANConnectionDevice\.\d+\.(WANPPPConnection|WANIPConnection)\.\d+\.(X_[A-Za-z0-9_]+_)?VLANID$/.test(path))return {label:'Subscriber VLAN',type:'xsd:unsignedInt',kind:'vlan'};
 return null;
}
function parameters(raw){const out=[];let count=0;function visit(v,path='',depth=0){if(!v||typeof v!=='object'||depth>12||++count>10000||out.length>=64)return;const d=definition(path);if(d&&Object.hasOwn(v,'_value')){let value=null;if(!d.secret&&['string','number','boolean'].includes(typeof v._value))value=typeof v._value==='string'?v._value.slice(0,256):v._value;out.push({path,...d,secret:!!d.secret,value,writable:v._writable===true,observed_at:stamp(v._timestamp)});return;}for(const [k,w]of Object.entries(v)){if(k.startsWith('_')||!/^\w+$/.test(k))continue;visit(w,path?path+'.'+k:k,depth+1);}}visit(raw);return out;}
function validate(parameter,source,value){const d=definition(parameter.path);if(!d||!parameter.writable)fail('This parameter is not proven writable on the selected ONU');source=source||'literal';if(!['literal','pppoe_username','pppoe_password'].includes(source))fail('Choose a supported parameter source');if(source!=='literal'){if(source==='pppoe_username'&&d.kind!=='ppp_username'||source==='pppoe_password'&&d.kind!=='ppp_password')fail('Credential source does not match this PPPoE parameter');return {...parameter,...d,source,value:null};}
 let valid=false;
 if(d.kind==='interval')valid=Number.isInteger(value)&&value>=30&&value<=86400;
 else if(d.kind==='enable')valid=value===true;
 else if(d.kind==='vlan')valid=Number.isInteger(value)&&value>=1&&value<=4094;
 else if(d.kind==='ssid')valid=typeof value==='string'&&Buffer.byteLength(value)>=1&&Buffer.byteLength(value)<=32&&!/[\x00-\x1f\x7f]/.test(value);
 else if(d.kind==='wifi_key')valid=typeof value==='string'&&(/^[\x20-\x7e]{8,63}$/.test(value)||/^[a-f0-9]{64}$/i.test(value));
 else valid=typeof value==='string'&&value.length>=1&&value.length<=128&&!/[\x00-\x1f\x7f]/.test(value);
 if(!valid)fail('Enter a valid value for '+d.label);return {path:parameter.path,...d,secret:!!d.secret,source,value};
}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function safe(v){return v.map(p=>({...p,value:p.secret?null:p.value,...(p.secret?{password_set:p.source!=='literal'||typeof p.value==='string'&&p.value.length>0}:{})}));}
function observed(job,payload,task){if(!Number.isFinite(Date.parse(payload.last_inform))||Date.parse(payload.last_inform)<=new Date(job.submitted_at).getTime())return false;return task.parameterValues.every(([path,value])=>{const p=payload.parameters?.find(p=>p.path===path);return p&&!p.secret&&p.value===value&&Date.parse(p.observed_at)>new Date(job.submitted_at).getTime();});}
module.exports={KEYS,identity,compatible,qualifiedIdentity,definition,parameters,validate,safe,hash,observed};
