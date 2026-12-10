// Received FLEX and RICH cards (often Official Account notices) carry their content in
// contentMetadata, not in text. Only display text is extracted: alt text, Flex text and
// span nodes and button labels. URLs, actions, images and layout are never exposed or
// fetched, and LINE has used two key spellings for each field.
const KINDS=new Map([['FLEX','flex'],['22','flex'],['RICH','rich'],['17','rich']]);
const TEXT_MAX=5000,LINE_MAX=2000,JSON_MAX=100000,DEPTH_MAX=32,NODES_MAX=2000;
export const cardKind=contentType=>KINDS.get(String(contentType));
const clean=value=>typeof value==='string'?value.trim():'';
function collect(node,lines,state,depth=0){
  if(!node||typeof node!=='object'||depth>DEPTH_MAX||++state.nodes>NODES_MAX)return;
  if(Array.isArray(node)){for(const item of node)collect(item,lines,state,depth+1);return;}
  if(node.type==='text'){
    const spans=Array.isArray(node.contents)?node.contents.filter(s=>s?.type==='span').map(s=>typeof s.text==='string'?s.text:'').join(''):'';
    const text=clean(spans||node.text);if(text)lines.push(text.slice(0,LINE_MAX));return;
  }
  if(node.type==='button'){const label=clean(node.action?.label);if(label)lines.push(label.slice(0,LINE_MAX));return;}
  // Bubble sections in display order; boxes, carousels and wrappers through contents.
  if(node.type==='bubble'){for(const part of ['header','hero','body','footer'])collect(node[part],lines,state,depth+1);return;}
  collect(node.contents,lines,state,depth+1);
}
export function cardContent(raw){
  const kind=cardKind(raw?.contentType);if(!kind)return undefined;
  const m=raw.contentMetadata&&typeof raw.contentMetadata==='object'?raw.contentMetadata:{};
  const altText=clean([m.ALT_TEXT,m.ALTTEXT].find(v=>clean(v))).slice(0,LINE_MAX),lines=[];
  const source=[m.FLEX_JSON,m.FLEXCONTAINER].find(v=>typeof v==='string'&&v.length<=JSON_MAX);
  if(source){try{collect(JSON.parse(source),lines,{nodes:0});}catch{}}
  // Text LINE already put on the message wins; the card fields only fill an empty one.
  if(String(raw.text??'').trim())return {text:String(raw.text),card:{kind,...(altText?{altText}:{}),textSource:'message'}};
  let text=[...new Set([altText,...lines].filter(Boolean))].join('\n');const truncated=text.length>TEXT_MAX;if(truncated)text=text.slice(0,TEXT_MAX);
  const card={kind,...(altText?{altText}:{}),textSource:lines.length?'card':altText?'alt_text':'none',...(truncated?{truncated:true}:{})};
  if(!text)card.unavailableReason='LINE did not include readable card text. The card image, layout and links were not fetched.';
  return {text,card};
}
