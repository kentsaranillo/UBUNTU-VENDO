// Bundled locally. Portal source is parsed as text and is never evaluated here.
import {EditorState,Compartment,Transaction} from '@codemirror/state';
import {EditorView,keymap,lineNumbers,highlightActiveLineGutter,highlightSpecialChars,drawSelection,dropCursor,rectangularSelection,highlightActiveLine} from '@codemirror/view';
import {history,historyKeymap,defaultKeymap,indentMore,indentLess,isolateHistory} from '@codemirror/commands';
import {indentOnInput,bracketMatching,foldGutter,foldKeymap,syntaxHighlighting,HighlightStyle,indentUnit} from '@codemirror/language';
import {search,searchKeymap,highlightSelectionMatches,openSearchPanel,gotoLine} from '@codemirror/search';
import {autocompletion,completionKeymap,closeBrackets,closeBracketsKeymap} from '@codemirror/autocomplete';
import {html} from '@codemirror/lang-html';
import {css} from '@codemirror/lang-css';
import {javascript} from '@codemirror/lang-javascript';
import {tags} from '@lezer/highlight';

const languages={html:()=>html({autoCloseTags:true}),css,javascript};
const palette={
 light:{background:'#ffffff',foreground:'#24364b',gutter:'#f3f6fa',edge:'#dce4ee',active:'#eef5ff',selection:'#d7e9ff',cursor:'#1769bb',keyword:'#8142a6',string:'#176d51',number:'#945013',comment:'#60738c',tag:'#135fa8',attribute:'#845010'},
 dark:{background:'#121c2b',foreground:'#e0e8f3',gutter:'#162235',edge:'#293c55',active:'#1d3048',selection:'#304e72',cursor:'#8bc8ff',keyword:'#ceb0ff',string:'#89d7b0',number:'#ffca86',comment:'#9caec4',tag:'#84c5ff',attribute:'#f0c387'}
};
function theme(name){
 const c=palette[name]||palette.light;
 return [EditorView.theme({
  '&':{height:'100%',color:c.foreground,backgroundColor:c.background},
  '.cm-scroller':{overflow:'auto',fontFamily:'ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace',lineHeight:'1.65'},
  '.cm-content':{padding:'10px 0',caretColor:c.cursor},'.cm-line':{padding:'0 10px'},
  '.cm-cursor,.cm-dropCursor':{borderLeftColor:c.cursor},
  '&.cm-focused .cm-selectionBackground,.cm-selectionBackground,::selection':{backgroundColor:c.selection},
  '.cm-gutters':{backgroundColor:c.gutter,color:c.comment,borderRight:'1px solid '+c.edge},
  '.cm-activeLine,.cm-activeLineGutter':{backgroundColor:c.active},
  '.cm-foldPlaceholder':{backgroundColor:c.gutter,color:c.foreground,border:'1px solid '+c.edge},
  '.cm-panels,.cm-tooltip':{backgroundColor:c.gutter,color:c.foreground,borderColor:c.edge},
  '.cm-searchMatch':{backgroundColor:name==='dark'?'#735e24':'#fff0b3'},
  '.cm-searchMatch.cm-searchMatch-selected':{backgroundColor:name==='dark'?'#3a6080':'#cbe6ff'},
  '.cm-matchingBracket':{outline:'1px solid '+c.cursor,backgroundColor:c.active},
  '.cm-tooltip-autocomplete>ul>li[aria-selected]':{backgroundColor:c.selection,color:c.foreground}
 },{dark:name==='dark'}),syntaxHighlighting(HighlightStyle.define([
  {tag:[tags.keyword,tags.modifier,tags.operatorKeyword],color:c.keyword},
  {tag:[tags.string,tags.special(tags.string)],color:c.string},
  {tag:[tags.number,tags.bool,tags.null],color:c.number},
  {tag:[tags.comment,tags.meta],color:c.comment},
  {tag:[tags.tagName,tags.typeName],color:c.tag},
  {tag:[tags.attributeName,tags.propertyName],color:c.attribute}
 ]))];
}
const passToCore=binding=>![binding.key,binding.mac,binding.win,binding.linux].some(key=>typeof key==='string'&&/^(?:mod|ctrl|cmd)-(?:s|enter)$/i.test(key));

export const version=1;
export function create(options){
 if(!options?.parent||typeof options.source!=='string'||!['html','css','js'].includes(options.language))throw Error('Invalid editor document.');
 if(typeof options.nonce!=='string'||!options.nonce||options.nonce.includes('__KINGSOS_'))throw Error('A response style nonce is required.');
 const editable=new Compartment(),wrapping=new Compartment(),colors=new Compartment();
 let config={readOnly:!!options.readOnly,wrap:!!options.wrap,theme:options.theme==='dark'?'dark':'light'},suppress=false,destroyed=false;
 const cursor=view=>{const head=view.state.selection.main.head,line=view.state.doc.lineAt(head);options.onCursor?.({line:line.number,column:head-line.from+1,lines:view.state.doc.lines});};
 const extensions=()=>[
  EditorView.cspNonce.of(options.nonce),lineNumbers(),highlightActiveLineGutter(),highlightSpecialChars(),history(),foldGutter(),drawSelection(),dropCursor(),rectangularSelection(),highlightActiveLine(),
  indentOnInput(),bracketMatching(),closeBrackets(),autocompletion(),highlightSelectionMatches(),search({top:true}),indentUnit.of('  '),EditorState.tabSize.of(2),
  (languages[options.language==='js'?'javascript':options.language])(),
  editable.of([EditorState.readOnly.of(config.readOnly),EditorView.editable.of(!config.readOnly)]),wrapping.of(config.wrap?EditorView.lineWrapping:[]),colors.of(theme(config.theme)),
  EditorView.contentAttributes.of({'aria-label':options.language.toUpperCase()+' source code',spellcheck:'false',autocapitalize:'off',autocomplete:'off',autocorrect:'off'}),
  EditorView.domEventHandlers({beforeinput(event,view){
   // A native highlighted-selection replacement may synthesize inline styles
   // in Chromium. Use CM's public input-handler pipeline before that DOM edit.
   // Composition, uncancellable events and all other input types stay native.
   if(config.readOnly||!event.cancelable||event.isComposing||view.composing||event.inputType!=='insertText'||typeof event.data!=='string')return false;
   event.preventDefault();const state=view.state,range=state.selection.main;let transaction;
   const insert=()=>transaction||(transaction=state.update(state.replaceSelection(event.data),{annotations:Transaction.userEvent.of('input.type'),scrollIntoView:true}));
   if(!state.facet(EditorView.inputHandler).some(handler=>handler(view,range.from,range.to,event.data,insert)))view.dispatch(insert());
   return true;
  }}),
  keymap.of([
   {key:'Tab',run:view=>!config.readOnly&&options.indentEnabled?.()?indentMore(view):false,shift:view=>!config.readOnly&&options.indentEnabled?.()?indentLess(view):false},
   {key:'Escape',run:()=>!!options.onEscape?.()},
   {key:'Mod-h',run:openSearchPanel},{key:'Mod-g',run:gotoLine},{key:'Alt-g',run:gotoLine},
   ...closeBracketsKeymap,...completionKeymap,...historyKeymap,...foldKeymap,...searchKeymap,...defaultKeymap.filter(passToCore)
  ]),
  EditorView.updateListener.of(update=>{if(update.docChanged&&!suppress)options.onChange?.(update.state.doc.toString());if(update.selectionSet||update.docChanged)cursor(update.view);})
 ];
 const makeState=source=>EditorState.create({doc:source,extensions:extensions()});
 const view=new EditorView({state:makeState(options.source),parent:options.parent});cursor(view);
 return {
  getSource:()=>view.state.doc.toString(),
  setSource(source,{reset=false}={}){
   if(destroyed||typeof source!=='string')return;suppress=true;
   try{if(reset)view.setState(makeState(source));else if(source!==view.state.doc.toString())view.dispatch({changes:{from:0,to:view.state.doc.length,insert:source},annotations:Transaction.addToHistory.of(false)});cursor(view);}finally{suppress=false;}
  },
  configure(value){
   if(destroyed)return;const next={...config,...value},effects=[];
   if(next.readOnly!==config.readOnly)effects.push(editable.reconfigure([EditorState.readOnly.of(!!next.readOnly),EditorView.editable.of(!next.readOnly)]));
   if(next.wrap!==config.wrap)effects.push(wrapping.reconfigure(next.wrap?EditorView.lineWrapping:[]));
   if(next.theme!==config.theme)effects.push(colors.reconfigure(theme(next.theme)));
   config=next;if(effects.length)view.dispatch({effects});
  },
  replaceSource(source){if(destroyed||config.readOnly||typeof source!=='string')return false;view.dispatch({changes:{from:0,to:view.state.doc.length,insert:source},annotations:[Transaction.userEvent.of('input.format'),isolateHistory.of('full')]});return true;},
  focus(){if(!destroyed)view.focus();},
  search(){if(!destroyed)openSearchPanel(view);},
  measure(){if(!destroyed)view.requestMeasure();},
  destroy(){if(!destroyed){destroyed=true;view.destroy();}}
 };
}
