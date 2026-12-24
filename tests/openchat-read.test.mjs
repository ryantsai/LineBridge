import test from 'node:test';
import assert from 'node:assert/strict';
import {LineDriver} from '../server/drivers.mjs';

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
