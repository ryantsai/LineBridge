import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {monitorStatus} from '../server/inbox.mjs';

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'A',kind:'demo'});for(const chat of ['demo-group','demo-openchat'])hub.designate(id,chat,true);await hub.monitor(id,true);
  return {store,hub,id};
}
const lost=(id,text='')=>({id,senderId:'p',text,timestamp:new Date().toISOString(),unavailableReason:'E2EE decryption failed; this message was not exposed.'});

test('decryption-failure placeholders are counted once, per scope, and only when really inserted',async t=>{
  const {store,hub,id}=await fixture(t);
  hub.capture(id,'demo-group',lost('u1'));hub.capture(id,'demo-group',lost('u1'));hub.capture(id,'demo-openchat',lost('u2'));
  hub.capture(id,'demo-group',{id:'ok',senderId:'p',text:'E2EE decryption failed; this message was not exposed.'});
  hub.capture(id,'demo-group',{id:'card',senderId:'p',text:'',card:{unavailableReason:'x'}});
  hub.capture(id,'demo-group',{id:'imitate',senderId:'p',text:'unavailableReason',unavailableReason:undefined});
  const m=monitorStatus(store,id);assert.equal(m.unreadableMessages,2);assert.equal(m.storedMessages,5);
  assert.equal(monitorStatus(store,id,{},'connected',['demo-group']).unreadableMessages,1);
  assert.equal(monitorStatus(store,id,{},'connected',[]).unreadableMessages,0);
  assert.throws(()=>hub.capture(id,'demo-group',{...lost('big'),text:'x'.repeat(100001)}));
  store.db.exec("CREATE TRIGGER fail_index BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  assert.throws(()=>hub.capture(id,'demo-group',lost('rolled-back')));store.db.exec('DROP TRIGGER fail_index');
  assert.equal(monitorStatus(store,id).unreadableMessages,2);
});

test('the count is withheld with the other archive counts and dropped with the account',async t=>{
  const {store,hub,id}=await fixture(t);
  hub.capture(id,'demo-group',lost('u1'));
  assert.equal(hub.accounts(adminActor)[0].monitor.unreadableMessages,1);
  const sender=hub.authenticate(hub.createToken({name:'s',grants:[{accountId:id,read:false,send:true,chatIds:['demo-group']}]}).token);
  assert.equal(hub.accounts(sender)[0].monitor.unreadableMessages,undefined);
  hub.remove(id);assert.equal(store.db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'unreadable:%'").get().n,0);
});
