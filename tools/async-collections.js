'use strict';
// Sequential evaluation preserves side-effect order and transaction affinity.
async function asyncMap(values,fn){const out=[];for(let i=0;i<values.length;i++)out.push(await fn(values[i],i,values));return out;}
async function asyncFilter(values,fn){const out=[];for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))out.push(values[i]);return out;}
async function asyncSome(values,fn){for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))return true;return false;}
async function asyncFind(values,fn){for(let i=0;i<values.length;i++)if(await fn(values[i],i,values))return values[i];}
async function asyncForEach(values,fn){for(let i=0;i<values.length;i++)await fn(values[i],i,values);}
module.exports={asyncMap,asyncFilter,asyncSome,asyncFind,asyncForEach};
