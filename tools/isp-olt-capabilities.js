'use strict';
const VENDORS=['HSGQ','VSOL','QUEENSLINK','HUAWEI','ZTE','FIBERHOME','CUSTOM'];
const NEEDS=['Exact running firmware and identity','Manufacturer MIB with units, invalid values and index semantics','Bounded read-only sample compared with the device UI','No device writes until a separate qualified adapter exists'];
const sources={
 HUAWEI:{title:'Huawei SmartAX MA5800',url:'https://carrier.huawei.com/en/products/fixed-network/access/olt/smart-ng-olt-ma5800'},
 ZTE:{title:'ZTE access documentation map',url:'https://support.zte.com.cn/support/docmap/00000455/en/index.html'},
 FIBERHOME:{title:'FiberHome AN6000-2',url:'https://en.fiberhome.com/AN6000Series/20240118/46015.html'},
 HSGQ:{title:'HSGQ G04L product specification',url:'https://www.hsgq.com/4_pon_ports/4Port_GPON_OLT_45.html'},
 VSOL:{title:'VSOL V1600G1-R specification',url:'https://www.vsolcn.com/product/8port-gpon-olt-v1600g1-r'}
};
const models={HUAWEI:['MA5800-X2','MA5800-X7','MA5800-X15','MA5800-X17'],ZTE:['ZXA10 C600','ZXA10 C650','ZXA10 C620'],FIBERHOME:['AN6000-2'],HSGQ:['HSGQ-G04L'],VSOL:['V1600G1-R']};
function catalogue(){return Object.entries(models).flatMap(([vendor,list])=>list.map(model=>({id:vendor.toLowerCase()+'-'+model.toLowerCase().replace(/[^a-z0-9]+/g,'-'),vendor,model,firmware:null,registration:'documented_model',qualification:'unqualified',hardware_qualified:false,read_qualified:false,write_qualified:false,read_only:true,profile_required:true,qualified_fields:[],sources:[sources[vendor]],requirements:NEEDS}))).concat([{id:'queenslink-qlt-e04i-3.4.3-read-only',vendor:'QUEENSLINK',model:'QLT-E04I',firmware:'QLT-E04I_I_V3.4.3_Rel',registration:'prior_read_only_observation',qualification:'limited_read_only',hardware_qualified:false,read_qualified:true,write_qualified:false,read_only:true,profile_required:true,qualified_fields:['serial','status','pon'],sources:[{title:'Previously recorded exact-model read-only comparison',url:null}],requirements:NEEDS}]);}
function forDevice(asset,inventory){const p=asset.profile||{},matches=catalogue().filter(c=>c.vendor===asset.vendor&&c.model===asset.model),exact=matches.find(c=>c.firmware&&c.firmware===p.firmware),observed=Boolean(['ok','partial'].includes(inventory?.state)&&inventory?.identity);
 return {vendor_supported:VENDORS.includes(asset.vendor),catalogue_model:matches.length>0,catalogue_id:(exact||matches[0])?.id||null,configured_profile:!!p.enabled,observation_state:observed?'observed':inventory?.state||'unknown',profile_status:p.enabled?(observed?'observed_operator_profile':'configured_operator_profile'):'unconfigured',hardware_qualified:false,write_qualified:false,standard_interfaces:'read_only_if_supported',catalogue_read_qualified_fields:exact?.qualified_fields||[],telemetry_status:'Operator configuration is not manufacturer or hardware qualification',requirements:NEEDS};}
module.exports={VENDORS,catalogue,forDevice};
