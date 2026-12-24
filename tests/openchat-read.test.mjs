import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {LineDriver} from '../server/drivers.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';

const room={id:'synthetic-room',kind:'openchat'};
const event=n=>({type:'RECEIVE_MESSAGE',syncToken:`at-${n}`,payload:{receiveMessage:{senderDisplayName:'Synthetic',squareMessage:{message:{id:`m${n}`,text:`text ${n}`,createdTime:1700000000000+n*1000}}}}});
const mark=n=>({type:'NOTIFIED_MARK_AS_READ',syncToken:`mark-${n}`,payload:{notifiedMarkAsRead:{}}});
// LINE answers a BACKWARD request that has no token with an empty page.
function driver(t,respond){
  const d=new LineDriver({device:'IOSIPAD'},{},{fault:()=>{}}),calls=[];t.after(()=>d.stop());
  d.client.square.fetchSquareChatEvents=async options=>{calls.push(options);return !options.syncToken&&options.direction==='BACKWARD'?{events:[],syncToken:'empty'}:respond(options);};
  return {d,calls};
}

test('an OpenChat read returns the newest messages and pages to older ones without a gap',async t=>{
  const all=[1,2,3,4,5,6].map(event);
  const {d,calls}=driver(t,({syncToken,limit})=>{
    if(!syncToken)return {events:[...all,mark(7)],syncToken:'latest'};
    const end=all.findIndex(e=>e.syncToken===syncToken);return {events:all.slice(Math.max(0,end-limit),end),syncToken:'unused'};
  });
  const ids=[];let cursor;
  for(let page=0;page<3;page++){const result=await d.read(room,2,cursor);ids.push(result.messages.map(m=>m.id));cursor=result.cursor;}
  assert.deepEqual(ids,[['m5','m6'],['m3','m4'],['m1','m2']]);
  assert.equal((await d.read(room,2,cursor)).cursor,null,'an empty older page ends pagination');
  assert.deepEqual(calls.map(c=>c.syncToken),[undefined,'at-5','at-3','at-1']);
});
test('an older page without messages keeps a cursor so paging can continue',async t=>{
  const {d}=driver(t,()=>({events:[mark(1)],syncToken:'older'}));
  assert.deepEqual(await d.read(room,30,'at-9').then(r=>[r.messages,r.cursor]),[[],'older']);
});

test('messages captured while a history page loads never push older messages out of reach of its cursor',async t=>{
  const chat='m'+'1'.repeat(32);
  for(const captured of [1,2,5]){
    const all=[1,2,3,4,5,6].map(event),{d}=driver(t,({syncToken,limit})=>{
      if(!syncToken)return {events:all,syncToken:'latest'};
      const end=all.findIndex(e=>e.syncToken===syncToken);return {events:all.slice(Math.max(0,end-limit),end),syncToken:'unused'};
    });
    const store=new Store(':memory:'),upstream={ready:false,async login(){this.ready=true;},async profile(){return {mid:'u'+'0'.repeat(32),displayName:'Synthetic'};},stop(){this.ready=false;},
      async read(...args){const page=await d.read(...args);if(!args[2])for(let n=7;n<7+captured;n++)hub.capture(id,chat,{id:`m${n}`,text:`text ${n}`,timestamp:new Date(1700000000000+n*1000).toISOString()});return page;}};
    const hub=new Hub(store,new Vault(randomBytes(32),'test'),()=>upstream);t.after(()=>{hub.close();store.close();});
    const {id}=await hub.addAccount({label:'Synthetic account',kind:'line'});await hub.connect(id);hub.addChat(id,{id:chat,name:'Open',kind:'openchat'});hub.designate(id,chat,true);store.setSetting(`monitor:${id}`,true);hub.setOpenchatHistory(id,{enabled:true});
    const ids=[];let cursor;do{const page=await hub.read(adminActor,id,chat,2,cursor);assert.ok(page.messages.length<=2);assert.equal('cursors' in page,false);ids.unshift(...page.messages.map(m=>m.id));cursor=page.cursor;}while(cursor);
    assert.deepEqual(ids,['m1','m2','m3','m4','m5','m6',...(captured===1?['m7']:[])],`${captured} captured`);
  }
});

test('a first history page keeps the newest upstream messages when the archive has a tie or LINE omits a token',async t=>{
  const at=(n,ms)=>({id:`m${n}`,text:`text ${n}`,timestamp:new Date(1700000000000+ms).toISOString()});
  for(const [limit,archived,page,expected] of [
    [2,at(3,1),{messages:[at(4,1),at(5,2)],cursors:{m1:'at-1',m2:'at-2',m3:'at-3',m4:'at-4',m5:'at-5'},cursor:'at-4'},[['m4','m5'],'at-4']],
    [1,at(1,1),{messages:[at(2,2)],cursors:{m1:'at-1'},cursor:'end'},[['m2'],'end']]
  ]){
    const f=await fixture(t);f.driver.read=async()=>page;f.hub.setOpenchatHistory(f.id,{enabled:true});f.hub.store.db.exec('DELETE FROM messages');f.hub.capture(f.id,f.open,archived);
    const result=await f.hub.read(adminActor,f.id,f.open,limit);assert.deepEqual([result.messages.map(m=>m.id),result.cursor],expected);
  }
});

async function fixture(t){
  const store=new Store(':memory:'),reads=[];
  const driver={ready:false,
    async login(){this.ready=true;},async profile(){return {mid:'u'+'0'.repeat(32),displayName:'Synthetic'};},stop(){this.ready=false;},
    async read(chat,limit,cursor){reads.push([chat.kind,cursor]);return {messages:[{id:'history',text:'synthetic history',timestamp:'2026-01-01T00:00:00.000Z',senderName:'Synthetic'}],cursor:'older',coverage:'Synthetic upstream'};}};
  const hub=new Hub(store,new Vault(randomBytes(32),'test'),()=>driver);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic account',kind:'line'});await hub.connect(id);
  const open='m'+'1'.repeat(32),group='c'+'1'.repeat(32);
  hub.addChat(id,{id:open,name:'Open',kind:'openchat'});hub.addChat(id,{id:group,name:'Group',kind:'group'});
  hub.designate(id,open,true);hub.designate(id,group,true);
  store.setSetting(`monitor:${id}`,true);hub.capture(id,open,{id:'captured',text:'synthetic capture',timestamp:'2026-01-02T00:00:00.000Z'});
  return {hub,driver,reads,id,open,group};
}
test('OpenChat history stays off until the user opts in, without contacting LINE or presenting the archive as a refresh',async t=>{
  const {hub,reads,id,open,group}=await fixture(t);
  assert.equal(hub.view(hub.record(id)).openchatHistory,false);
  const off=await hub.read(adminActor,id,open,30);
  assert.deepEqual(off.messages.map(m=>m.id),['captured']);assert.equal(off.cursor,null);assert.match(off.coverage,/history reading is off/);
  await assert.rejects(hub.read(adminActor,id,open,30,undefined,true),{code:'openchat_history_off',status:409});
  await assert.rejects(hub.read(adminActor,id,open,30,'older'),{code:'openchat_history_off'});
  assert.deepEqual(reads,[]);
  assert.equal((await hub.read(adminActor,id,group,30)).messages[0].id,'history','Personal chats are unaffected');
  assert.deepEqual(hub.setOpenchatHistory(id,{enabled:true}),{enabled:true});
  assert.equal(hub.view(hub.record(id)).openchatHistory,true);
  const on=await hub.read(adminActor,id,open,30);
  assert.deepEqual(on.messages.map(m=>m.id),['history','captured']);assert.equal(on.cursor,'older');
  await hub.read(adminActor,id,open,30,'older',true);
  hub.setOpenchatHistory(id,{enabled:false});await assert.rejects(hub.read(adminActor,id,open,30,'older'),{code:'openchat_history_off'});
  assert.deepEqual(reads,[['group',undefined],['openchat',undefined],['openchat','older']]);
  for(const input of [{},{enabled:'true'},{enabled:true,extra:1}])assert.throws(()=>hub.setOpenchatHistory(id,input));
  assert.throws(()=>hub.setOpenchatHistory('missing',{enabled:true}),{code:'account_not_found'});
});

test('a state refresh shows a history setting changed in another tab without overwriting a save in progress',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8'),cut=(from,to)=>{const start=source.indexOf(from),end=source.indexOf(to,start);assert.ok(start>=0&&end>start);return source.slice(start,end);};
  const nodes={'#account-count':{},'#account-list':{},'#account-openchat-history':{checked:false,disabled:false}},toggle=nodes['#account-openchat-history'],account={id:'a',kind:'line',openchatHistory:true},noop=()=>{};
  const context=vm.createContext({state:{accounts:[account]},selectedAccount:'a',accountOptions:'',$:selector=>nodes[selector]??null,document:{querySelectorAll:()=>[]},escape:String,avatar:String,accountName:String,accountStatus:String,presence:String,renderAccountHealth:noop,renderDiscoveryNotice:noop,renderAutoMonitorSetting:noop});
  vm.runInContext(cut('function renderAccounts(){','function renderDiscoveryNotice(')+cut('function renderOpenchatHistorySetting(','function renderAutoMonitorSetting('),context);
  context.renderAccounts();assert.equal(toggle.checked,true);
  account.openchatHistory=false;toggle.disabled=true;context.renderAccounts();assert.equal(toggle.checked,true,'A save in progress keeps the user choice');
  toggle.disabled=false;context.renderAccounts();assert.equal(toggle.checked,false);
  nodes['#account-openchat-history']=null;context.renderAccounts();
});
