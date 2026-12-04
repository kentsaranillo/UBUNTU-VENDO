'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function preview(styled=true){
 const sender={postMessage(data,origin){this.ready={data,origin};}},listeners={};
 const nodes={printSheet:{disabled:true,addEventListener(){}},printStatus:{hidden:false},printTemplate:{addEventListener(){}},printStyles:{sheet:styled?{}:null},printTickets:{innerHTML:'',querySelectorAll:()=>[]}};
 const context={location:{origin:'http://vendo.test'},document:{getElementById:id=>nodes[id],body:{dataset:{}}},window:{opener:sender,addEventListener:(name,fn)=>listeners[name]=fn,removeEventListener:name=>delete listeners[name]}};
 vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/voucher-print.js'),'utf8'),context);
 return {sender,nodes,listeners,context};
}
test('print page accepts content only from its same-origin opener',()=>{
 const p=preview(),receive=p.listeners.message;assert.equal(p.sender.ready.data.type,'vendo.print.ready');
 receive({origin:'http://evil.test',source:p.sender,data:{type:'vendo.print.content',tickets:'bad'}});assert.equal(p.nodes.printTickets.innerHTML,'');
 receive({origin:'http://vendo.test',source:{},data:{type:'vendo.print.content',tickets:'bad'}});assert.equal(p.nodes.printTickets.innerHTML,'');
 receive({origin:'http://vendo.test',source:p.sender,data:{type:'vendo.print.content',tickets:'<article>original-code</article>'}});assert.match(p.nodes.printTickets.innerHTML,/original-code/);assert.equal(p.nodes.printSheet.disabled,false);assert.equal(p.context.window.opener,null);assert.equal(p.listeners.message,undefined);
});
test('missing print styles keep physical printing disabled',()=>{
 const p=preview(false);p.listeners.message({origin:'http://vendo.test',source:p.sender,data:{type:'vendo.print.content',tickets:'<article>code</article>'}});assert.equal(p.nodes.printSheet.disabled,true);assert.match(p.nodes.printStatus.textContent,/styles could not load/);
});
test('standalone preview explains how to open it without exposing stored vouchers',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../public/voucher-print.html'),'utf8');assert.match(source,/voucher-print\.css/);assert.match(source,/<button id="printSheet" disabled>/);assert.match(source,/voucher-print\.js/);assert.doesNotMatch(source,/code_value|localStorage|Bearer/);
});
