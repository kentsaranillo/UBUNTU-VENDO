'use strict';

// Reject missing/malformed stamps and clock jumps instead of treating NaN or a
// negative age as a fresh recovery monitor or healthy WAN observation.
function fresh(value,limit=45000,now=Date.now()){
 if(value===null||value===undefined||value==='')return false;
 const stamp=value instanceof Date?value.getTime():Date.parse(value),age=now-stamp;
 return Number.isFinite(age)&&age>=-5000&&age<=limit;
}

module.exports={fresh};
