'use strict';
// Share the existing artwork bytes. This does not crop, decode, recompress or
// generate pixels; the original independent SVGs remain available as fallbacks.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const GAME_THEMES=['mythic-arena','strike-zone','block-world','spike-protocol','ancient-clash','counter-ops'];
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
function readArt(directory,theme,kind){
 const filename=theme+'-'+kind+'.svg',svg=fs.readFileSync(path.join(directory,filename),'utf8');
 const root=svg.match(/<svg\b([^>]*)>/),image=svg.match(/<image\b([^>]*)>/);
 if(!root||!image)throw Error('Invalid portal artwork '+filename);
 const attribute=(text,key)=>text.match(new RegExp('(?:^|\\s)'+key+'="([^"]+)"'))?.[1];
 const viewBox=attribute(root[1],'viewBox'),box=String(viewBox||'').trim().split(/\s+/).map(Number);
 const width=Number(attribute(root[1],'width')),height=Number(attribute(root[1],'height'));
 const imageWidth=Number(attribute(image[1],'width')),imageHeight=Number(attribute(image[1],'height'));
 const data=attribute(image[1],'xlink:href')||attribute(image[1],'href'),encoded=data?.match(/^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/)?.[1];
 if(!encoded||box.length!==4||!box.every(Number.isFinite)||box[0]<0||box[1]<0||box[2]<=0||box[3]<=0||width!==box[2]||height!==box[3]||!Number.isSafeInteger(imageWidth)||!Number.isSafeInteger(imageHeight)||box[0]+width>imageWidth||box[1]+height>imageHeight)throw Error('Unsupported portal artwork '+filename);
 const pixels=Buffer.from(encoded,'base64');
 if(pixels.toString('base64')!==encoded||pixels.subarray(0,4).toString()!=='RIFF'||pixels.subarray(8,12).toString()!=='WEBP')throw Error('Invalid embedded WebP '+filename);
 return {theme,kind,id:theme+'-'+kind,filename,viewBox:box.join(' '),width,height,imageWidth,imageHeight,data,pixels,embeddedHash:digest(pixels)};
}
function buildPortalArt({publicDir=path.resolve(__dirname,'../public'),write=true}={}){
 const directory=path.join(publicDir,'portal-games'),groups=new Map(),art=[];
 for(const theme of GAME_THEMES)for(const kind of ['banner','frame']){
  const value=readArt(directory,theme,kind);art.push(value);
  let group=groups.get(value.embeddedHash);
  if(!group){group={data:value.data,pixels:value.pixels,width:value.imageWidth,height:value.imageHeight,views:[]};groups.set(value.embeddedHash,group);}
  if(!group.pixels.equals(value.pixels)||group.width!==value.imageWidth||group.height!==value.imageHeight)throw Error('Inconsistent shared artwork '+value.filename);
  group.views.push(value);
 }
 const games={},sheets=[];
 for(const [embeddedHash,group]of groups){
  const views=group.views.map(view=>'<view id="'+view.id+'" viewBox="'+view.viewBox+'"/>').join('');
  // Omitting intrinsic width/height is intentional: each view selects its own
  // source region. Percentage frame slices preserve the original proportions.
  const svg='<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 '+group.width+' '+group.height+'">'+views+'<image width="'+group.width+'" height="'+group.height+'" xlink:href="'+group.data+'"/></svg>';
  const hash=digest(svg).slice(0,12),filename='shared.'+hash+'.svg',src='/assets/portal-games/'+filename;
  if(write)fs.writeFileSync(path.join(directory,filename),svg);
  sheets.push({filename,src,hash,embeddedHash,embeddedBytes:group.pixels.length,bytes:Buffer.byteLength(svg),views:group.views.map(view=>({id:view.id,viewBox:view.viewBox})),svg});
  for(const view of group.views){
   const game=games[view.theme]||(games[view.theme]={});game[view.kind]=src+'#'+view.id;
   if(view.kind==='frame')game.slice=[22/view.height*100,16/view.width*100,50/view.height*100,16/view.width*100].map(value=>String(value)+'%').join(' ');
  }
 }
 return {games:Object.fromEntries(GAME_THEMES.map(theme=>[theme,games[theme]])),sheets};
}
if(require.main===module){const result=buildPortalArt();console.log(JSON.stringify({games:result.games,sheets:result.sheets.map(({svg,...metadata})=>metadata)},null,2));}
module.exports={buildPortalArt,GAME_THEMES};
