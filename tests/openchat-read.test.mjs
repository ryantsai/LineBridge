import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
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
  return {hub,reads,id,open,group};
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
