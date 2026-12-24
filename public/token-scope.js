// Edit one manual token's grants in place. Its bearer and client configuration
// stay the same; the change applies only to this token, never to other clients.

// Omitted chatIds means every designated chat, including chats designated later.
const chatText=chatIds=>chatIds?`${chatIds.length} 個指定聊天室`:'所有開放聊天室';
// Omitted sendChatIds follows chatIds; an empty list means no chat may be sent to.
export function scopeText(grant){return `${chatText(grant.chatIds)}${!grant.send?'':grant.sendChatIds?`，傳送限 ${chatText(grant.sendChatIds)}`:grant.read?'，傳送與讀取相同':''}`;}

// Describe each change and whether it gains any permission or chat.
export function scopeChanges(current,next,{accountName=id=>id,chatName=(_accountId,chatId)=>chatId}={}){
  const lines=[];let widens=false;
  for(const id of new Set([...current,...next].map(g=>g.accountId))){
    const before=current.find(g=>g.accountId===id),after=next.find(g=>g.accountId===id),name=accountName(id);
    if(!after){lines.push(`${name}：移除此帳號的所有權限`);continue;}
    if(!before){lines.push(`${name}：新增帳號權限`);widens=true;}
    for(const [key,text] of [['read','讀取'],['send','傳送']])if(!!before?.[key]!==!!after[key]){if(before)lines.push(`${name}：${after[key]?'新增':'移除'}${text}權限`);if(after[key])widens=true;}
    const was=before?before.chatIds:[],now=after.chatIds;
    if(was&&!now){lines.push(`${name}：改為所有開放聊天室，包含日後開放的聊天室`);widens=true;}
    else if(!was&&now)lines.push(`${name}：改為只限 ${now.length} 個指定聊天室；日後開放的聊天室不會自動加入`);
    else if(was&&now){
      const added=now.filter(c=>!was.includes(c)),removed=was.filter(c=>!now.includes(c));
      if(added.length){widens=true;lines.push(`${name}：新增聊天室 ${added.map(c=>chatName(id,c)).join('、')}`);}
      if(removed.length)lines.push(`${name}：移除聊天室 ${removed.map(c=>chatName(id,c)).join('、')}`);
    }
    if(!after.send)continue;
    const list=chatIds=>chatIds.map(c=>chatName(id,c)).join('、'),sent=before?.send?before.sendChatIds:undefined,sends=after.sendChatIds;
    if(!sent&&sends){
      if(before?.send&&before.chatIds&&sends.some(c=>!before.chatIds.includes(c)))widens=true;
      lines.push(`${name}：傳送${before?.send?'改為':''}只限 ${chatText(sends)}：${list(sends)}`);
    }else if(sent&&!sends){
      if(!now||now.some(c=>!sent.includes(c)))widens=true;
      lines.push(`${name}：傳送改為與讀取相同（${chatText(now)}${now?'':'，包含日後開放的聊天室'}）`);
    }else if(sent&&sends){
      const added=sends.filter(c=>!sent.includes(c)),removed=sent.filter(c=>!sends.includes(c));
      if(added.length){widens=true;lines.push(`${name}：新增可傳送聊天室 ${list(added)}`);}
      if(removed.length)lines.push(`${name}：移除可傳送聊天室 ${list(removed)}`);
    }
  }
  return {changed:lines.length>0,widens,lines};
}

// The user confirms the exact change; the server rejects it if the token changed
// since it was displayed. A failed request is never retried here.
export async function saveTokenScope({token,grants,names,request,confirm=message=>globalThis.confirm(message)}){
  const summary=scopeChanges(token.grants,grants,names);
  if(!summary.changed)return {unchanged:true};
  const message=`${summary.widens?'擴大':'變更'}權杖「${token.name}」的授權範圍？\n\n${summary.lines.join('\n')}\n\n只會變更這把權杖，其他權杖與本機 AI 不受影響。使用此權杖的用戶端會立即套用新範圍，不需更換權杖或修改設定。`;
  if(!await confirm(message))return {cancelled:true};
  // The server refuses to drop a stored sendChatIds unless the update says so.
  const follows=grants.filter(g=>g.send&&!g.sendChatIds&&token.grants.some(p=>p.accountId===g.accountId&&p.sendChatIds)).map(g=>g.accountId);
  return {saved:true,token:await request(`/tokens/${encodeURIComponent(token.id)}/grants`,{method:'PUT',body:JSON.stringify({grants,currentGrants:token.grants,...(follows.length?{sendFollowsRead:follows}:{}),confirmed:true})})};
}
