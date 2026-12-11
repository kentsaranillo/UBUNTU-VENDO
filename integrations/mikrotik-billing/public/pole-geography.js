/* Point-in-polygon lookup; shared by the field app and the reconciliation script. */
(function(root){
  function ringContains(ring,x,y){let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const a=ring[i],b=ring[j];if((a[1]>y)!==(b[1]>y)&&x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])inside=!inside;}return inside;}
  function contains(poly,x,y){return ringContains(poly[0],x,y)&&!poly.slice(1).some(r=>ringContains(r,x,y));}
  function edgeDistance(poly,x,y){let best=Infinity;const sx=111320*Math.cos(y*Math.PI/180),sy=111320;for(const ring of poly)for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const ax=(ring[j][0]-x)*sx,ay=(ring[j][1]-y)*sy,bx=(ring[i][0]-x)*sx,by=(ring[i][1]-y)*sy,dx=bx-ax,dy=by-ay;
    const t=Math.max(0,Math.min(1,-(ax*dx+ay*dy)/(dx*dx+dy*dy||1)));best=Math.min(best,Math.hypot(ax+t*dx,ay+t*dy));
  }return best;}
  function lookup(data,lat,lng,accuracy){
    if(lat==null||lng==null||!Number.isFinite(+lat)||!Number.isFinite(+lng)||Math.abs(+lat)>90||Math.abs(+lng)>180)return {status:'invalid_gps'};
    const hits=[];for(const f of data.features){const polys=f.geometry.type==='Polygon'?[f.geometry.coordinates]:f.geometry.type==='MultiPolygon'?f.geometry.coordinates:[];for(const poly of polys)if(contains(poly,+lng,+lat)){hits.push({...f.properties,distance_m:edgeDistance(poly,+lng,+lat)});break;}}
    if(hits.length!==1)return {status:hits.length?'overlapping_boundaries':'outside_coverage'};
    const hit=hits[0],margin=Math.max(50,Number(accuracy)||0);
    return {...hit,status:hit.distance_m<=margin?'boundary_review':'verified',margin_m:margin};
  }
  const api={lookup};if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.PoleGeography=api;
})(typeof window!=='undefined'?window:globalThis);
