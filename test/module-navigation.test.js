'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function fixture(){
 let doc;
 class Element{
  constructor(owner){this.owner=owner;this.children=[];this.dataset={};this.attrs={};this.hidden=false;this.disabled=false;this.classes=new Set();this.classList={contains:c=>this.classes.has(c),remove:c=>this.classes.delete(c),toggle:(c,on)=>{on=on===undefined?!this.classes.has(c):on;if(on)this.classes.add(c);else this.classes.delete(c);return on;}};}
  set className(s){this.classes=new Set(s.split(/\s+/).filter(Boolean));}get className(){return [...this.classes].join(' ');}
  setAttribute(k,v){this.attrs[k]=String(v);}removeAttribute(k){delete this.attrs[k];}
  append(e){e.parent=this;this.children.push(e);}prepend(e){e.parent=this;this.children.unshift(e);}remove(){if(this.parent)this.parent.children=this.parent.children.filter(e=>e!==this);}
  querySelector(){return this.children.find(e=>e.classList.contains('module-subnav'));}closest(){return this.owner;}focus(){doc.activeElement=this;}
 }
 const panel=new Element(),other=new Element();doc={createElement:()=>new Element(panel),activeElement:null};
 const source=fs.readFileSync(path.join(__dirname,'../public/admin.js'),'utf8'),definition=source.slice(source.indexOf('function createModuleSubmenu('),source.indexOf('function setupModuleSubmenus('));
 const context={document:doc,$:()=>panel};vm.createContext(context);vm.runInContext(definition,context);
 const nodes=[0,1,2].map(()=>new Element(panel));
 const groups=nodes.map((element,i)=>({key:String(i),label:'Section '+i,elements:[element]}));
 const build=descriptors=>context.createModuleSubmenu('systemTab',descriptors||groups);
 return {panel,other,Element,nodes,groups,build,doc};
}
test('rebuilding module navigation retains one menu and the selected section',()=>{
 const {panel,build}=fixture();build();panel.children[0].children[1].onclick();build();build();assert.equal(panel.children.length,1);assert.equal(panel.children[0].children.length,3);assert.equal(panel.dataset.subsection,'1');assert.equal(panel.children[0].children[1].attrs['aria-selected'],'true');
});
test('panels have one group owner and cannot be controlled from another module',()=>{
 const {panel,other,Element,nodes,build}=fixture(),foreign=new Element(other);build([{key:'a',label:'A',elements:[nodes[0],nodes[0]]},{key:'b',label:'B',elements:[nodes[0],nodes[1]]},{key:'bad',label:'Foreign',elements:[foreign]}]);assert.equal(panel.children[0].children.length,2);assert.equal(nodes[0].dataset.moduleGroup,'a');assert.equal(nodes[1].dataset.moduleGroup,'b');assert.equal(foreign.dataset.moduleGroup,undefined);assert.equal(foreign.classList.contains('module-section-hidden'),false);
});
test('role-hidden tabs are skipped when selecting and using arrow keys',()=>{
 const {panel,build}=fixture();build();const buttons=panel.children[0].children;buttons[0].classList.toggle('rbac-hidden',true);panel._ensureModuleSelection();assert.equal(panel.dataset.subsection,'1');const key=key=>({key,preventDefault(){}});buttons[1].onkeydown(key('ArrowRight'));assert.equal(panel.dataset.subsection,'2');buttons[2].onkeydown(key('ArrowRight'));assert.equal(panel.dataset.subsection,'1');buttons[1].onkeydown(key('Home'));assert.equal(panel.dataset.subsection,'1');buttons[1].onkeydown(key('End'));assert.equal(panel.dataset.subsection,'2');
});
test('removing a redundant submenu restores its content visibility',()=>{
 const {panel,nodes,groups,build}=fixture();build();assert.equal(nodes[1].classList.contains('module-section-hidden'),true);build([groups[1]]);assert.equal(panel.children.length,0);assert.equal(nodes[1].classList.contains('module-section-hidden'),false);assert.equal(nodes[1].attrs['aria-hidden'],undefined);
});
