// A static self-hosted worker. Formatting parses text; it never runs portal JS.
import * as prettier from 'prettier/standalone';
import * as htmlPlugin from 'prettier/plugins/html';
import * as postcssPlugin from 'prettier/plugins/postcss';
import * as babelPlugin from 'prettier/plugins/babel';
import * as estreePlugin from 'prettier/plugins/estree';

const parsers={html:'html',css:'css',js:'babel'},limits={html:128*1024,css:256*1024,js:64*1024};
const plugins=[htmlPlugin,postcssPlugin,babelPlugin,estreePlugin];
self.addEventListener('message',async event=>{
 const data=event.data;if(!data||!Number.isSafeInteger(data.id)||data.id<1||!Object.hasOwn(parsers,data.language)||typeof data.source!=='string')return;
 try{
  if(new TextEncoder().encode(data.source).length>limits[data.language])throw Error('Source exceeds the editor limit.');
  const source=await prettier.format(data.source,{parser:parsers[data.language],plugins,printWidth:88,tabWidth:2,useTabs:false,endOfLine:'lf',semi:true,singleQuote:true,trailingComma:'all',htmlWhitespaceSensitivity:'css'});
  if(new TextEncoder().encode(source).length>limits[data.language])throw Error('Formatted source exceeds the editor limit.');
  self.postMessage({id:data.id,language:data.language,ok:true,source});
 }catch(error){
  const loc=error?.loc?.start||error?.loc,line=Number.isSafeInteger(loc?.line)?loc.line:null,column=Number.isSafeInteger(loc?.column)?loc.column:null;
  self.postMessage({id:data.id,language:data.language,ok:false,error:{message:String(error?.message||'Formatting failed.').slice(0,500),line,column}});
 }
});
