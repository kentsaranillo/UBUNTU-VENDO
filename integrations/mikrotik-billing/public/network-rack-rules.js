/* Rack placement rules shared by browser and tests. Unit 1 is the bottom slot. */
(function(root){
  'use strict';
  const heights=[6,12,24,42];
  const rackHeight=r=>r.rackHeight==null?42:Number(r.rackHeight);
  const mountable=n=>!['rack','note','internet'].includes(n.type);
  function placement(nodes,rack,device,unit,size){
    unit=Number(unit);size=Number(size);
    if(!rack||rack.type!=='rack'||!heights.includes(rackHeight(rack)))return 'Choose a valid rack.';
    if(!device||!mountable(device))return 'Choose rack equipment.';
    if(!Number.isInteger(unit)||!Number.isInteger(size)||unit<1||size<1||unit+size-1>rackHeight(rack))return 'Equipment must fit entirely inside the rack.';
    if(nodes.some(n=>n.id!==device.id&&n.rackId===rack.id&&unit<Number(n.rackUnit)+Number(n.rackSize||1)&&unit+size>Number(n.rackUnit)))return 'These rack units are occupied. Choose empty slots.';
    return '';
  }
  function validate(nodes){
    for(const rack of nodes.filter(n=>n.type==='rack'))if(!heights.includes(rackHeight(rack)))return 'Rack height must be 6U, 12U, 24U or 42U.';
    for(const n of nodes.filter(n=>n.rackId)){
      const rack=nodes.find(r=>r.id===n.rackId);const error=placement(nodes,rack,n,n.rackUnit,n.rackSize||1);if(error)return n.label+': '+error;
    }
    return '';
  }
  const api={heights,rackHeight,mountable,placement,validate};
  if(typeof module==='object'&&module.exports)module.exports=api;else root.NetworkRackRules=api;
})(typeof window!=='undefined'?window:globalThis);
