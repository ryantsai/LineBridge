import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {createServer} from 'node:net';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';

const flex={altText:'Synthetic',acknowledgeTransportSecurity:true,contents:{type:'bubble',body:{type:'box',layout:'vertical',contents:[{type:'text',text:'Synthetic card'}]}}};
async function freePort(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault),gatewayPort=await freePort(),root=resolve('.'),tunnels=new Tunnels(store,vault,root,gatewayPort);
  const server=createApps({hub,tunnels,root,adminPort:await freePort(),gatewayPort}).gateway.listen(gatewayPort,'127.0.0.1');
  t.after(()=>{hub.close();tunnels.close();server.closeAllConnections();server.close();store.close();});
  const account=await hub.addAccount({label:'Synthetic',kind:'demo'});hub.designate(account.id,'demo-group',true);hub.designate(account.id,'demo-openchat',true);
  const driver=hub.driver(account.id),send=driver.send.bind(driver);let dispatches=0;
  driver.send=(...args)=>{dispatches++;return send(...args);};
  driver.sendFlex=async()=>{dispatches++;return {messageId:`synthetic-flex-${dispatches}`,timestamp:new Date().toISOString(),delivery:'accepted_by_line',protection:'line_transport'};};
  const token=grants=>hub.createToken({name:'Synthetic AI',grants:grants??[{accountId:account.id,read:true,send:true}]});
  const writer=token(),actor=hub.authenticate(writer.token);
  return {store,hub,id:account.id,writer,actor,token,base:`http://127.0.0.1:${gatewayPort}`,dispatches:()=>dispatches};
}
const rows=store=>JSON.stringify(store.db.prepare('SELECT * FROM sends ORDER BY actor,key').all());

test('a receipt returns bounded evidence for an accepted send without dispatching or changing the ledger',async t=>{
  const f=await fixture(t),sent=await f.hub.send(f.actor,f.id,'demo-group','Synthetic hello','receipt-accepted-1');
  const before=rows(f.store),audits=f.store.audits(500).length;
  const receipt=f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','receipt-accepted-1');
  assert.deepEqual(receipt,{accountId:f.id,chatId:'demo-group',idempotencyKey:'receipt-accepted-1',state:'accepted',receipt:{messageId:sent.messageId,timestamp:sent.timestamp,delivery:'sandbox_only'},notice:receipt.notice});
  assert.match(receipt.notice,/not delivery to, or reading by/);assert.doesNotMatch(JSON.stringify(receipt),/fingerprint|Synthetic hello/);
  assert.equal(f.dispatches(),1);assert.equal(rows(f.store),before);assert.equal(f.store.audits(500).length,audits);
});

test('a key never sent is not_found and stays unsent; a different payload or option is a conflict',async t=>{
  const f=await fixture(t);
  assert.equal(f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','receipt-missing-1').state,'not_found');
  assert.equal(f.dispatches(),0);assert.equal(f.store.send(f.actor.id,'receipt-missing-1'),undefined);
  await f.hub.send(f.actor,f.id,'demo-group','Synthetic hello','receipt-conflict-1');
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello!','receipt-conflict-1'),{status:409,code:'idempotency_conflict'});
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-openchat','Synthetic hello','receipt-conflict-1'),{status:409,code:'idempotency_conflict'});
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','receipt-conflict-1','text',{acknowledgeOaTransport:true}),{status:409,code:'idempotency_conflict'});
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','short'),{code:'idempotency_required'});
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','','receipt-conflict-1'),{code:'invalid_text'});
});

test('receipts are actor-scoped and follow the current grant and designation',async t=>{
  const f=await fixture(t);await f.hub.send(f.actor,f.id,'demo-group','Synthetic hello','receipt-scope-1');
  const other=f.hub.authenticate(f.token().token),sendOnly=f.hub.authenticate(f.token([{accountId:f.id,read:false,send:true}]).token);
  assert.equal(f.hub.sendReceipt(other,f.id,'demo-group','Synthetic hello','receipt-scope-1').state,'not_found','Another client never sees this key');
  await f.hub.send(sendOnly,f.id,'demo-group','Send-only hello','receipt-scope-2');
  assert.equal(f.hub.sendReceipt(sendOnly,f.id,'demo-group','Send-only hello','receipt-scope-2').state,'accepted','A send-only grant can look up its own sends');
  const narrow=f.hub.authenticate(f.token([{accountId:f.id,read:true,send:true,chatIds:['demo-openchat']}]).token);
  assert.throws(()=>f.hub.sendReceipt(narrow,f.id,'demo-group','Synthetic hello','receipt-scope-1'),{status:403});
  f.hub.designate(f.id,'demo-group',false);
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','receipt-scope-1'),{status:403,code:'chat_not_designated'});
  f.hub.designate(f.id,'demo-group',true);f.store.revoke(f.writer.id);
  assert.throws(()=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello','receipt-scope-1'),{status:401,code:'invalid_token'});
});

test('unknown, legacy, rejected and pending rows are reported honestly and unknown stays blocked from redispatch',async t=>{
  const f=await fixture(t),fingerprint=key=>f.hub.sendFingerprint(f.id,'demo-group','Synthetic hello','text');
  const put=(key,state,result)=>f.store.db.prepare('INSERT INTO sends VALUES(?,?,?,?,?,?)').run(f.actor.id,key,fingerprint(key),state,result,new Date().toISOString());
  put('receipt-unknown-1','unknown',null);
  put('receipt-rejected-1','rejected',JSON.stringify({status:403,code:'send_authorization_revoked',message:'Send permission changed. No message was sent.'}));
  put('receipt-pending-1','pending',null);
  put('receipt-corrupt-1','sent','{not json');
  put('receipt-hostile-1','sent',JSON.stringify({messageId:'../secret',timestamp:'tomorrow',delivery:'Accepted!',protection:'x'.repeat(41),token:'private'}));
  const lookup=key=>f.hub.sendReceipt(f.actor,f.id,'demo-group','Synthetic hello',key);
  const unknown=lookup('receipt-unknown-1');
  assert.equal(unknown.state,'unknown');assert.equal(unknown.evidence,'unavailable');assert.match(unknown.notice,/may or may not have been delivered/);
  await assert.rejects(f.hub.send(f.actor,f.id,'demo-group','Synthetic hello','receipt-unknown-1'),{code:'delivery_unknown'});
  assert.deepEqual(lookup('receipt-rejected-1').error,{code:'send_authorization_revoked',message:'Send permission changed. No message was sent.'});
  assert.equal(lookup('receipt-pending-1').state,'pending');
  assert.deepEqual(lookup('receipt-corrupt-1').receipt,{});
  assert.deepEqual(lookup('receipt-hostile-1').receipt,{});
  assert.equal(f.dispatches(),0);
});

test('HTTP and MCP expose the same read-only lookup for text and Flex sends',async t=>{
  const f=await fixture(t),headers={Authorization:`Bearer ${f.writer.token}`,'Content-Type':'application/json'};
  const post=(path,key,body)=>fetch(`${f.base}/api/v1/accounts/${f.id}/chats/demo-group/${path}`,{method:'POST',headers:{...headers,...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body)});
  const sent=await (await post('messages','http-receipt-001',{text:'Synthetic HTTP'})).json();
  const receipt=await post('messages/receipt','http-receipt-001',{text:'Synthetic HTTP'});
  assert.equal(receipt.status,200);assert.equal(receipt.headers.get('cache-control'),'no-store');
  assert.deepEqual((await receipt.json()).receipt.messageId,sent.messageId);
  assert.equal((await (await post('messages/receipt','http-receipt-002',{text:'Synthetic HTTP'})).json()).state,'not_found');
  assert.equal((await post('messages/receipt','http-receipt-001',{text:'Different'})).status,409);
  assert.equal((await post('messages/receipt',null,{text:'Synthetic HTTP'})).status,400);
  const flexSent=await (await post('flex','http-flex-001',flex)).json();
  assert.equal((await (await post('flex/receipt','http-flex-001',flex)).json()).receipt.messageId,flexSent.messageId);
  assert.equal((await post('flex/receipt','http-receipt-001',flex)).status,409,'A text key never matches a Flex payload');
  const rpc=body=>fetch(`${f.base}/mcp`,{method:'POST',headers:{...headers,Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'},body:JSON.stringify(body)}).then(r=>r.json());
  const call=async args=>(await rpc({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'line_get_send_receipt',arguments:{accountId:f.id,chatId:'demo-group',...args}}})).result;
  assert.equal(JSON.parse((await call({text:'Synthetic HTTP',idempotencyKey:'http-receipt-001'})).content[0].text).state,'accepted');
  assert.equal(JSON.parse((await call({payload:flex,idempotencyKey:'http-flex-001'})).content[0].text).state,'accepted');
  const neither=await call({idempotencyKey:'http-receipt-001'});assert.equal(neither.isError,true);assert.equal(JSON.parse(neither.content[0].text).error,'invalid_input');
  const tools=(await rpc({jsonrpc:'2.0',id:2,method:'tools/list',params:{}})).result.tools,receiptTool=tools.find(t=>t.name==='line_get_send_receipt');
  assert.equal(receiptTool.annotations.readOnlyHint,true);assert.equal(receiptTool.annotations.destructiveHint,false);
  assert.equal(f.dispatches(),2);
});
