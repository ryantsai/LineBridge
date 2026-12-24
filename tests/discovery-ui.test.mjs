import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
function section(start,end){
  const from=source.indexOf(start),to=source.indexOf(end,from);
  assert.ok(from>=0&&to>from,'Dashboard function boundaries exist');
  return source.slice(from,to);
}
// Exercise the actual dashboard handlers without starting a service, browser,
// timers, or LINE session. Only their DOM and HTTP boundaries are simulated.
const handlers=[
  section('function switchTab(tab){',"document.querySelectorAll('[data-tab]')"),
  section('async function refresh(){',"$('#refresh').addEventListener"),
  section('function flushDiscoveredChats(){','function renderChatList(){'),
  section('function renderChatList(){','async function reconnect(){')
].join('\n');

function fixture(){
  const nodes=new Map(),requests=[];
  function node(selector){
    if(!nodes.has(selector)){
      let html='';
      nodes.set(selector,{
        textContent:'',value:'',focused:false,writes:0,listeners:{},attributes:{},
        classList:{add(){},remove(){},toggle(){}},
        get innerHTML(){return html;},set innerHTML(value){html=value;this.writes++;},
        matches(value){return value===':focus'&&this.focused;},
        querySelectorAll(){return [];},
        addEventListener(type,handler){this.listeners[type]=handler;},
        setAttribute(name,value){this.attributes[name]=value;},
        focus(){this.focused=true;}
      });
    }
    return nodes.get(selector);
  }
  const oldChat={id:'synthetic-old',name:'Existing room',kind:'group',enabled:1};
  const next=[oldChat,{id:'synthetic-new',name:'New room',kind:'openchat',enabled:1}];
  const account={id:'synthetic-account',kind:'line',status:'connected',designatedChats:2,
    discovery:{at:'2026-01-01T00:00:00Z'},monitor:{lastSequence:1}};
  const state={accounts:[account],gateway:{enabled:true,authentication:'token',port:3211},
    tunnel:{connected:false,provider:'local'},tokens:[],vault:'synthetic'};
  const context={
    state,selectedAccount:account.id,selectedChat:oldChat.id,chats:[oldChat],
    currentPage:'accounts',chatFilter:'all',chatAiFilter:'monitored',chatSearch:'',refreshRunning:false,reading:false,sending:false,startupChecked:false,
    chatListRefreshPending:false,observedDiscoveries:new Map(),observedSequences:new Map([[account.id,1]]),savingChatMonitoring:new Set(),
    sendAttempt:{key:'synthetic-intent'},$:node,
    document:{body:{dataset:{}},querySelectorAll(){return [];},querySelector(){return null;}},
    api:async(path,options)=>{requests.push({path,options});if(path==='/state')return state;if(path===`/accounts/${account.id}/chats`)return next;throw new Error('Unexpected request: '+path);},
    renderRefreshSettings(){},renderAccounts(){},renderLocalAccess(){},renderTokens(){},
    renderAudit(){},renderTunnel(){},renderMonitoring(){},renderAiInstructions(){},
    dashboard:{render(){}},archive:{render(){}},wizard:{sync(){},render(){}},providerName:value=>value,
    renderAccountPane(){throw new Error('Discovery must preserve the account pane');},
    sessionFetch(){throw new Error('The permission controller boundary is mocked');},
    readMessages(){throw new Error('Discovery must not fetch messages');},
    escape:value=>String(value??'').replace(/[&<>"]/g,value=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[value])),
    nice:value=>({group:'群組',direct:'一對一',openchat:'OpenChat'}[value]??value),
    chatName:chat=>chat.name
  };
  // This DOM harness mocks the permission controller boundary. Its real
  // confirmation, deadlines and HTTP reconciliation are tested in chat-access.
  context.toggleChatAccess=async({accountId,chatId,enabled,onState})=>{
    await context.api(`/accounts/${accountId}/chats/${chatId}`,{method:'PATCH',body:JSON.stringify({enabled})});
    const saved={chat:{enabled}};onState(saved);return {saved:true,state:saved};
  };
  node('#reader').innerHTML='Existing conversation';
  node('#send-form textarea').value='Unsent synthetic draft';
  node('#chat-filter').options=['all','group','direct','openchat'].map(value=>({value,textContent:''}));
  node('#chat-ai-filter').options=['monitored','unmonitored','all'].map(value=>({value,textContent:''}));
  vm.createContext(context);vm.runInContext(handlers,context);
  return {context,node,requests,next,account};
}
function assertReaderUnchanged(f){
  assert.equal(f.node('#reader').innerHTML,'Existing conversation');
  assert.equal(f.node('#reader').writes,1);
  assert.equal(f.node('#send-form textarea').value,'Unsent synthetic draft');
  assert.equal(f.context.selectedChat,'synthetic-old');
  assert.equal(f.context.sendAttempt.key,'synthetic-intent');
  assert.ok(f.requests.every(request=>request.options===undefined),'No permission or message mutations');
}

test('automatic discovery updates chat controls in place without clearing the reader or draft',async()=>{
  const f=fixture();
  await f.context.refresh();
  assert.match(f.node('#chat-list').innerHTML,/New room/);
  assert.deepEqual(f.node('#chat-filter').options.map(option=>option.textContent),['全部 (2)','群組 (1)','一對一 (0)','OpenChat (1)']);
  assert.equal(f.node('.chat-tools .badge').textContent,'AI · 2');
  assert.equal(f.context.chatListRefreshPending,false);
  assertReaderUnchanged(f);
  await f.context.refresh();
  assert.equal(f.node('#chat-list').writes,1,'Unchanged discovery does not rebuild the list');
  assert.equal(f.requests.filter(request=>request.path.endsWith('/chats')).length,1);
});

test('deferred discovery survives consumed timestamps and flushes when requests finish',async()=>{
  for(const blocked of ['reading','sending']){
    const f=fixture();
    f.context[blocked]=true;
    await f.context.refresh();
    assert.equal(f.context.chatListRefreshPending,true,blocked);
    assert.equal(f.node('#chat-list').writes,0,blocked);
    f.context[blocked]=false;
    await f.context.refresh();
    assert.match(f.node('#chat-list').innerHTML,/New room/,blocked);
    assert.equal(f.context.chatListRefreshPending,false,blocked);
    assert.equal(f.requests.filter(request=>request.path.endsWith('/chats')).length,1,blocked);
    assertReaderUnchanged(f);
  }
});

test('discovery updates while typing without replacing the compose field or handling blur',async()=>{
  const f=fixture();f.node('#send-form textarea').focused=true;
  const compose=f.node('#send-form textarea');
  await f.context.refresh();
  assert.match(f.node('#chat-list').innerHTML,/New room/);
  assert.equal(f.node('#send-form textarea'),compose);
  assert.equal(compose.focused,true);
  assert.equal(f.context.chatListRefreshPending,false);
  assert.equal(source.includes("$('#chat-pane').addEventListener('focusout'"),false,'Blur must not replace a sidebar click target');
  assert.equal(f.requests.length,2);
  assertReaderUnchanged(f);
});

test('discovery on another page is applied when returning to the existing account reader',async()=>{
  const f=fixture();f.context.currentPage='dashboard';
  await f.context.refresh();
  assert.equal(f.context.chatListRefreshPending,true);
  assert.equal(f.node('#chat-list').writes,0);
  f.context.switchTab('accounts');
  assert.match(f.node('#chat-list').innerHTML,/New room/);
  assert.equal(f.requests.length,2);
  assertReaderUnchanged(f);
});

test('manual and wizard discovery update the sidebar without clearing the reader, draft or intent',async()=>{
  // Both handlers used to rebuild the whole account pane, replacing an open
  // conversation (and its unsent draft) with a loading skeleton.
  for(const [start,end] of [["$('#discover-chats').addEventListener","$('#chat-filter').addEventListener"],['  discover:async id=>','  enable:async']])assert.doesNotMatch(section(start,end),/renderAccountPane\(\)/,start);
  const f=fixture();
  f.context.showDiscoveredChats(f.account.id,f.next);
  assert.match(f.node('#chat-list').innerHTML,/New room/);
  assert.deepEqual(f.node('#chat-filter').options.map(option=>option.textContent),['全部 (2)','群組 (1)','一對一 (0)','OpenChat (1)']);
  assert.equal(f.context.chatListRefreshPending,false);assertReaderUnchanged(f);
  // A result for an account that is no longer selected changes nothing.
  f.context.showDiscoveredChats('another-account',[]);assert.equal(f.context.chats,f.next);
  // While a read or send is running the update waits, then flushes as before.
  f.context.reading=true;f.context.showDiscoveredChats(f.account.id,[...f.next]);assert.equal(f.context.chatListRefreshPending,true);
  f.context.reading=false;f.context.flushDiscoveredChats();assert.equal(f.context.chatListRefreshPending,false);assertReaderUnchanged(f);
});

test('AI monitoring filter defaults to monitored rooms and combines with type and normalized search',()=>{
  const f=fixture();
  f.context.chats=[...f.next,{id:'excluded',name:'Other room',kind:'group',enabled:0}];
  f.context.renderChatList();
  assert.match(f.node('#chat-list').innerHTML,/Existing room/);
  assert.doesNotMatch(f.node('#chat-list').innerHTML,/Other room/);
  f.context.chatAiFilter='unmonitored';f.context.renderChatList();
  assert.match(f.node('#chat-list').innerHTML,/Other room/);
  assert.doesNotMatch(f.node('#chat-list').innerHTML,/Existing room/);
  f.context.chatAiFilter='all';f.context.chatFilter='group';f.context.chatSearch='ＯＴＨＥＲ';f.context.renderChatList();
  assert.match(f.node('#chat-list').innerHTML,/Other room/);
  assert.doesNotMatch(f.node('#chat-list').innerHTML,/Existing room|New room/);
  assertReaderUnchanged(f);
});

test('clearing filters exposes unchecked chats and discovery refreshes monitoring filter counts',async()=>{
  const f=fixture();f.next.push({id:'excluded',name:'Unchecked room',kind:'direct',enabled:0});
  await f.context.refresh();
  assert.deepEqual(f.node('#chat-ai-filter').options.map(option=>option.textContent),['AI 監控 (2)','非 AI 監控 (1)','所有聊天室 (3)']);
  f.context.chatFilter='direct';f.context.renderChatList();
  assert.match(f.node('#chat-list').innerHTML,/沒有符合/);
  f.node('#clear-chat-search').listeners.click();
  assert.equal(f.context.chatAiFilter,'all');assert.equal(f.context.chatFilter,'all');
  assert.match(f.node('#chat-list').innerHTML,/Unchecked room/);
  assertReaderUnchanged(f);
});

test('chat monitoring saves once, updates controls and filters, and preserves the open conversation',async()=>{
  const f=fixture(),toggle=f.node('#toggle-chat-monitor'),draft=f.node('#send-form textarea');
  let finish;
  f.context.api=(path,options)=>{f.requests.push({path,options});return new Promise(resolve=>{finish=resolve;});};
  f.context.refresh=async()=>{};f.context.toast=()=>{};
  const saving=f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,false);
  assert.equal(toggle.disabled,true);
  assert.match(f.node('#chat-list').innerHTML,/data-designate="synthetic-old"[^>]*disabled/);
  await f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,false);
  assert.equal(f.requests.length,1,'Repeated clicks cannot race an in-flight save');
  assert.equal(f.requests[0].path,`/accounts/${f.account.id}/chats/synthetic-old`);
  assert.equal(f.requests[0].options.method,'PATCH');
  assert.deepEqual(JSON.parse(f.requests[0].options.body),{enabled:false});
  finish({ok:true});await saving;
  assert.equal(toggle.disabled,false);assert.equal(toggle.attributes['aria-checked'],'false');
  assert.equal(f.node('#chat-monitor-status').textContent,'AI未監控');
  assert.doesNotMatch(f.node('#chat-list').innerHTML,/data-chat="synthetic-old"/,'The monitored filter removes the room');
  assert.equal(f.node('.chat-tools .badge').textContent,'AI · 0');
  assert.equal(f.node('#reader').writes,1);assert.equal(f.node('#send-form textarea'),draft);
  assert.equal(draft.value,'Unsent synthetic draft');assert.equal(f.context.sendAttempt.key,'synthetic-intent');
  f.context.chatAiFilter='all';f.context.renderChatList();
  assert.match(f.node('#chat-list').innerHTML,/<span>未監控<\/span>/);
  f.context.api=async()=>({ok:true});
  await f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,true);
  assert.equal(toggle.attributes['aria-checked'],'true');assert.equal(f.node('#chat-monitor-status').textContent,'AI監控中');
  assert.match(f.node('#chat-list').innerHTML,/<span>AI<\/span>/);
  assert.equal(f.node('.chat-tools .badge').textContent,'AI · 1');
});

test('a failed monitoring save restores usable controls and the persisted state',async()=>{
  const f=fixture();f.context.chats[0].enabled=0;f.context.chatAiFilter='all';
  f.context.api=async()=>{throw new Error('Save failed');};
  await assert.rejects(f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,true),/Save failed/);
  assert.equal(f.node('#toggle-chat-monitor').disabled,false);
  assert.equal(f.node('#toggle-chat-monitor').attributes['aria-checked'],'false');
  assert.equal(f.node('#chat-monitor-status').textContent,'AI未監控');
  assert.match(f.node('#chat-list').innerHTML,/<span>未監控<\/span>/);
  assert.doesNotMatch(f.node('#chat-list').innerHTML,/data-designate="synthetic-old"[^>]*disabled/);
  assertReaderUnchanged(f);
});

test('a toggle that needs Local AI setup opens the wizard and leaves the room unchanged',async()=>{
  const f=fixture();f.context.chats[0].enabled=0;f.context.chatAiFilter='all';let opened=0;
  f.node('#setup-dialog').showModal=()=>{opened++;f.node('#setup-dialog').open=true;};f.context.wizard.start=()=>{};
  f.context.toggleChatAccess=async()=>{throw Object.assign(new Error('請先完成「設定精靈」'),{code:'managed_setup_required'});};
  await assert.rejects(f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,true),{code:'managed_setup_required'});
  assert.equal(opened,1);assert.equal(f.node('#toggle-chat-monitor').disabled,false);
  assert.match(f.node('#chat-list').innerHTML,/<span>未監控<\/span>/);assertReaderUnchanged(f);
});

test('an expired or restarted dashboard session is renewed once and the request retried',async()=>{
  const context={fetch:null},calls=[];let renewed=false;
  vm.createContext(context);vm.runInContext(section('async function sessionFetch(','async function api('),context);
  context.fetch=async url=>{calls.push(url);if(url==='/'){renewed=true;return new Response('<!doctype html>');}return renewed?Response.json({ok:true}):Response.json({error:'dashboard_session_required'},{status:401});};
  assert.equal((await context.sessionFetch('/admin/state',{})).status,200);assert.deepEqual(calls,['/admin/state','/','/admin/state']);
  // Other denials are returned as-is, without renewing the session.
  calls.length=0;context.fetch=async url=>{calls.push(url);return Response.json({error:'origin_denied'},{status:403});};
  assert.equal((await context.sessionFetch('/admin/state',{})).status,403);assert.deepEqual(calls,['/admin/state']);
});

test('a monitoring save finishing after an account switch leaves the new account untouched',async()=>{
  const f=fixture();let finish;
  f.context.api=()=>new Promise(resolve=>{finish=resolve;});f.context.refresh=async()=>{};f.context.toast=()=>{};
  const saving=f.context.saveChatMonitoring(f.account.id,f.context.selectedChat,false);
  f.context.selectedAccount='another-account';
  f.context.chats=[{id:f.context.selectedChat,name:'Another account room',enabled:1}];
  f.node('#chat-monitor-status').textContent='Another account status';
  finish({ok:true});await saving;
  assert.equal(f.context.chats[0].enabled,1);assert.equal(f.node('#chat-monitor-status').textContent,'Another account status');
  assert.equal(f.context.savingChatMonitoring.size,0);assert.equal(f.node('#reader').writes,1);
});

test('first successful startup opens setup once for an empty account list; saved accounts land on the dashboard',()=>{
  for(const saved of [false,true]){
    const f=fixture();f.context.currentPage='dashboard';
    if(!saved)f.context.state.accounts=[];
    let opened=0,started=0;
    f.node('#setup-dialog').showModal=()=>{opened++;f.node('#setup-dialog').open=true;};
    f.context.wizard.start=()=>{started++;};
    f.context.initializeStartup();
    assert.equal(opened,saved?0:1);assert.equal(started,opened);
    f.node('#setup-dialog').open=false;f.context.initializeStartup();assert.equal(opened,saved?0:1);
    f.context.switchTab('setup');assert.equal(opened,saved?1:2);
    assert.equal(f.context.currentPage,'dashboard','The wizard overlays the dashboard');
  }
});

test('startup waits for state and leaves another modal alone',()=>{
  const f=fixture(),state=f.context.state;f.context.state=undefined;
  f.context.initializeStartup();assert.equal(f.context.startupChecked,false);
  f.context.state=state;state.accounts=[];f.context.document.querySelector=()=>({open:true});
  f.context.initializeStartup();assert.equal(f.context.startupChecked,false);
});

test('the chat list labels a managed chat the AI may read but not send to, and follows a changed sending scope',async()=>{
  const f=fixture();f.account.localSetup={grantActive:true,chatIds:['synthetic-old','synthetic-new'],sendChatIds:['synthetic-old']};
  await f.context.refresh();const labels=()=>[...f.node('#chat-list').innerHTML.matchAll(/<span>([^<]*)<\/span><\/label>/g)].map(m=>m[1]);
  assert.deepEqual(labels(),['AI','AI 僅讀取']);
  f.context.state=structuredClone(f.context.state);f.account.localSetup.sendChatIds=['synthetic-old','synthetic-new'];
  await f.context.refresh();assert.deepEqual(labels(),['AI','AI']);
});
