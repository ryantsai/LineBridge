import test from 'node:test';
import assert from 'node:assert/strict';
import {RoomMonitor as LiveMonitor} from './room-monitor-fixture.mjs';
import {nextTalkCursor,talkChatId,transientDecryptError} from '../protocol/monitor.mjs';
import {LineDriver} from '../server/drivers.mjs';
test('talk routing handles incoming direct chats and group/outgoing messages',()=>{
  assert.equal(talkChatId({from:'friend',to:'self'},'self'),'friend');
  assert.equal(talkChatId({from:'friend',to:'group'},'self'),'group');
  assert.equal(talkChatId({from:'self',to:'friend'},'self'),'friend');
});
test('OpenChat baseline is discarded before new events are captured with an encrypted checkpoint',async()=>{
  const saved=[],captured=[],resolved=[];let monitor,index=0,finish;const done=new Promise(resolve=>{finish=resolve;});
  const envelope=(id,text)=>({payload:{receiveMessage:{squareMessage:{message:{id,from:'person',text}}}}});
  const driver={storage:{get:async()=>undefined,set:async(key,value)=>{saved.push(value);if(value.syncToken==='live'){monitor.stop();finish();}}},client:{square:{fetchSquareChatEvents:async request=>{assert.equal(request.direction,'FORWARD');const pages=[{events:[envelope('old','history')],syncToken:'baseline'},{events:[],syncToken:'ready'},{events:[envelope('new','incoming')],syncToken:'live'}];return pages[index++];}}}};
  driver.resolveMessageNames=async(chat,messages)=>{resolved.push(...messages.map(m=>m.id));return messages.map(m=>({...m,senderName:'OpenChat nickname'}));};
  monitor=new LiveMonitor(driver,()=>{},async(id,message)=>captured.push([id,message]),{refreshIntervalMs:500});monitor.update([{id:'room',kind:'openchat'}]);
  const timer=setTimeout(finish,5000);try{await done;assert.equal(index,3);assert.equal(captured.length,1);assert.deepEqual(resolved,['new']);assert.equal(captured[0][1].senderName,'OpenChat nickname');assert.equal(captured[0][1].text,'incoming');assert.deepEqual(saved[0],{syncToken:'baseline',ready:false});assert.deepEqual(saved[1],{syncToken:'ready',ready:true});}finally{clearTimeout(timer);monitor.stop();}
});
test('sync cursor preserves bigint revisions and global/individual checkpoints',()=>{
  assert.deepEqual(nextTalkCursor({revision:1n,globalRev:2,individualRev:3},{operationResponse:{operations:[{revision:9007199254740999n}],globalEvents:{lastRevision:8},individualEvents:{lastRevision:9}}}),{revision:9007199254740999n,globalRev:8,individualRev:9});
});

test('empty successful polls establish liveness; a later failure preserves the last success',async()=>{
  const states=[];let monitor,polls=0,finish;
  const done=new Promise(resolve=>{finish=resolve;});
  const driver={storage:{get:async()=>({revision:1}),set:async()=>{}},client:{talk:{sync:async()=>{
    if(++polls===1)return {operationResponse:{operations:[]}};
    throw new Error('synthetic network outage');
  }}}};
  monitor=new LiveMonitor(driver,(_event,state)=>{states.push(state);if(state.status==='retrying'){monitor.stop();finish();}},()=>{throw new Error('No messages should be captured');},{refreshIntervalMs:500});
  monitor.update([{id:'chosen',kind:'group'}]);
  const timer=setTimeout(finish,4000);
  try{
    await done;
    const first=states.find(s=>s.status==='polling'),success=states.find(s=>s.status==='running'),failure=states.at(-1);
    assert.equal(first.lastSuccessAt,null);assert.ok(first.lastAttemptAt);
    assert.ok(success.lastSuccessAt);assert.equal(success.ready,true);
    assert.equal(failure.status,'retrying');assert.equal(failure.lastSuccessAt,success.lastSuccessAt);
    assert.ok(Date.parse(failure.lastAttemptAt)>Date.parse(success.lastSuccessAt));
  }finally{clearTimeout(timer);monitor.stop();}
});

test('a failed durable checkpoint never reports a successful poll',async()=>{
  const states=[];let monitor,finish;
  const done=new Promise(resolve=>{finish=resolve;});
  const driver={storage:{get:async()=>({revision:1}),set:async()=>{throw new Error('synthetic storage failure');}},client:{talk:{sync:async()=>({operationResponse:{operations:[]}})}}};
  monitor=new LiveMonitor(driver,(_event,state)=>{states.push(state);if(state.status==='retrying'){monitor.stop();finish();}},()=>{});
  monitor.update([{id:'chosen',kind:'group'}]);
  const timer=setTimeout(finish,4000);
  try{await done;assert.equal(states.at(-1).status,'retrying');assert.ok(states.every(s=>s.lastSuccessAt===null));}
  finally{clearTimeout(timer);monitor.stop();}
});
test('listener discards undesignated messages before decryption and waits for storage ACK',async()=>{
  const decrypted=[],saved=[],captured=[],resolved=[];let monitor;
  const driver={storage:{get:async()=>({revision:1,globalRev:0,individualRev:0}),set:async(k,v)=>{saved.push([k,v]);monitor.stop();}},client:{profile:{mid:'self'},talk:{sync:async()=>({operationResponse:{operations:[{type:'RECEIVE_MESSAGE',revision:2,message:{id:'private',from:'person',to:'excluded',text:'private'}},{type:26,revision:3,message:{id:'allowed',from:'person',to:'chosen',text:'visible'}}]}})},e2ee:{decryptE2EEMessage:async raw=>{decrypted.push(raw.id);return raw;}}}};
  let acknowledge;const ack=new Promise(resolve=>{acknowledge=resolve;});
  driver.resolveMessageNames=async(chat,messages)=>{resolved.push(chat.id);return messages.map(m=>({...m,senderName:'Contact alias'}));};
  monitor=new LiveMonitor(driver,()=>{},async(id,message)=>{captured.push([id,message]);await ack;});monitor.update([{id:'chosen',kind:'group'}]);
  try{await new Promise(resolve=>setTimeout(resolve,1100));assert.deepEqual(decrypted,['allowed']);assert.deepEqual(resolved,['chosen']);assert.equal(captured[0][1].senderName,'Contact alias');assert.equal(captured[0][0],'chosen');assert.equal(saved.length,0);acknowledge();await new Promise(resolve=>setTimeout(resolve,50));assert.equal(saved[0][1].revision,3);}
  finally{acknowledge();monitor.stop();}
});

const tick=async(t,ms)=>{t.mock.timers.tick(ms);for(let i=0;i<6;i++)await new Promise(resolve=>setImmediate(resolve));};
function sealedTalk(t,decryptMessage){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-10-07T00:00:00Z')});
  const saved=[],captured=[],states=[],raw={id:'sealed-1',from:'friend',to:'group',toType:2,contentType:0,chunks:['sealed'],text:''};
  // The durable cursor stays at revision 1 until a checkpoint, so a retried batch replays the same message.
  const driver={decryptMessage,storage:{get:async()=>({revision:1,globalRev:0,individualRev:0}),set:async(_key,value)=>{saved.push(value.revision);}},
    client:{profile:{mid:'self'},talk:{sync:async({revision})=>({operationResponse:{operations:revision<2?[{type:26,revision:2,message:{...raw}}]:[]}})}}};
  const monitor=new LiveMonitor(driver,(_event,state)=>states.push(state),async(chat,message)=>captured.push([chat,message]));
  monitor.update([{id:'group',kind:'group'}]);t.after(async()=>{monitor.stop();await monitor.done();});
  return {saved,captured,states};
}
test('a transient decrypt failure retries the batch from the saved cursor instead of archiving a placeholder',async t=>{
  let attempts=0;
  const f=sealedTalk(t,async raw=>{if(++attempts===1)throw Object.assign(new Error('SYNTHETIC_PRIVATE_TIMEOUT'),{name:'TimeoutError'});return {...raw,text:'decrypted'};});
  await tick(t,1000);
  assert.equal(attempts,1);assert.deepEqual(f.captured,[]);assert.deepEqual(f.saved,[],'the cursor stays before the unread message');
  assert.equal(f.states.at(-1).status,'retrying');assert.equal(f.states.at(-1).lastFailure.stage,'decrypt');assert.equal(f.states.at(-1).lastFailure.kind,'timeout');
  await tick(t,2000);
  assert.equal(attempts,2);assert.deepEqual(f.captured.map(([chat,m])=>[chat,m.text,m.unavailableReason]),[['group','decrypted',undefined]]);assert.equal(f.saved[0],2);
  assert.ok(!JSON.stringify(f.states).includes('SYNTHETIC_PRIVATE'));
});
test('three consecutive transient decrypt failures fall back to the placeholder so reception cannot stall',async t=>{
  let attempts=0;
  const f=sealedTalk(t,async()=>{attempts++;throw new TypeError('SYNTHETIC_PRIVATE_FETCH',{cause:Object.assign(new Error('socket'),{code:'ECONNRESET'})});});
  await tick(t,1000);await tick(t,2000);assert.equal(attempts,2);assert.deepEqual(f.captured,[]);assert.deepEqual(f.saved,[]);
  await tick(t,4000);assert.equal(attempts,3);
  assert.equal(f.captured.length,1);assert.equal(f.captured[0][1].text,'');assert.ok(f.captured[0][1].unavailableReason);assert.equal(f.saved[0],2);
  assert.ok(!JSON.stringify(f.states).includes('SYNTHETIC_PRIVATE'));
});
test('a permanent decrypt error archives the placeholder without retrying',async t=>{
  let attempts=0;const f=sealedTalk(t,async()=>{attempts++;throw Object.assign(new Error('synthetic'),{name:'NoE2EEKey'});});
  await tick(t,1000);assert.equal(attempts,1);assert.equal(f.captured.length,1);assert.equal(f.captured[0][1].text,'');assert.ok(f.captured[0][1].unavailableReason);assert.equal(f.saved[0],2);
});
test('decrypt failures retry only transient transport, throttling, auth-refresh and storage errors',async t=>{
  const named=(name,extra={})=>Object.assign(new Error('synthetic'),{name,...extra});
  for(const error of [named('NoE2EEKey'),named('No E2EEKey'),named('Not support E2EE'),new TypeError('synthetic SDK defect'),new Error('invalid tag'),named('RequestError',{data:{code:'NOT_FOUND'}}),undefined])assert.equal(transientDecryptError(error),false,String(error?.name));
  for(const error of [named('TimeoutError'),named('AbortError'),new TypeError('fetch failed',{cause:new Error('socket')}),Object.assign(new Error('synthetic'),{code:'ECONNRESET'}),new Error('vault_write_failed'),named('RequestError',{data:{code:'EXCESSIVE_ACCESS'}}),named('RequestError',{data:{code:'AUTHENTICATION_FAILED'}})])assert.equal(transientDecryptError(error),true,String(error.name));
  const driver=new LineDriver({device:'IOSIPAD'},{get:async()=>undefined},{fault:()=>{}},{fetch:async()=>new Response(null,{status:503})});t.after(()=>driver.stop());
  assert.equal(transientDecryptError(await driver.client.request.request([],'getE2EEPublicKeys',4,false,'/S4').catch(error=>error)),true,'an upstream 5xx is transient');
});
