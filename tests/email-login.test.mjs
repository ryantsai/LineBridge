import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {InternalError} from '@evex/linejs/base';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {Hub,loginMode} from '../server/hub.mjs';
import {LineDriver} from '../server/drivers.mjs';
import {ProtocolWorker} from '../server/worker.mjs';
import {emailLogin,readPassword} from '../client/email-login.mjs';
import {startSource} from './worker-test-utils.mjs';

const password='Synthetic-pass1',email='someone@example.com',self='u'+'1'.repeat(32);
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};

test('login input selects QR by default and validates email login without echoing the submitted values',()=>{
  assert.equal(loginMode({}),true);assert.equal(loginMode({method:'qr'}),true);
  assert.deepEqual(loginMode({method:'email',email:` ${email} `,password}),{email,password});
  const cases=[[{method:'email',email:'not-an-address',password},'email'],[{method:'email',email,password:'short'},'password'],[{method:'email',email,password:'has a space'},'password'],
    [{method:'email',email,password:'x'.repeat(129)},'password'],[{method:'email',email,password:12345678},'password']];
  for(const [input,field] of cases)assert.throws(()=>loginMode(input),error=>error.code==='invalid_input'&&error.field===field&&!error.message.includes(String(input[field]).slice(0,8)));
  assert.throws(()=>loginMode({method:'email',email,password,remember:true}),{code:'invalid_input'});
  assert.throws(()=>loginMode({method:'sms'}),{code:'invalid_input'});assert.throws(()=>loginMode({method:'qr',email}),{code:'invalid_input'});
  assert.throws(()=>loginMode([]),{code:'invalid_json'});
});

function hubFixture(t,login){
  const seen=[],store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_account,_storage,events)=>({ready:false,
    async login(mode){seen.push(mode);await login(mode,events);this.ready=true;return {displayName:'Synthetic',mid:self};},async check(){return {displayName:'Synthetic',mid:self};},stop(){this.ready=false;}}));
  t.after(()=>{hub.close();store.close();});return {hub,store,seen,account:store.addAccount('Synthetic phone','line','IOSIPAD')};
}

test('email login reaches the driver once, shows the phone PIN and leaves the password nowhere in account state',async t=>{
  let release;const approved=new Promise(resolve=>{release=resolve;});
  const f=hubFixture(t,async(mode,events)=>{events.pin('204816');await approved;});
  assert.deepEqual(f.hub.beginLogin(f.account.id,{method:'email',email,password}),{status:'awaiting_login',method:'email'});await settle();
  assert.deepEqual(f.seen,[{email,password}]);assert.deepEqual(f.hub.loginState(f.account.id),{status:'awaiting_login',qr:null,pin:'204816',error:null});
  assert.throws(()=>f.hub.beginLogin(f.account.id,{method:'email',email,password}),{code:'login_in_progress'});
  release();await settle();assert.equal(f.hub.loginState(f.account.id).status,'connected');
  const visible=JSON.stringify([f.hub.loginState(f.account.id),f.hub.accounts({id:'local-admin',admin:true}),f.store.audits(),f.store.secrets(f.account.id)]);
  assert.ok(!visible.includes(password),'The password is never kept in runtime, audit or vault state');
  assert.ok(!JSON.stringify([...f.hub.runtime.values()].map(({driver,...rest})=>rest)).includes(password));
});

test('a rejected email login reports email_login_rejected, keeps the saved connection and is never retried',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=hubFixture(t,async()=>{throw Object.assign(new Error('synthetic'),{code:'email_login_rejected'});});
  f.store.connect(f.account.id,true);f.hub.beginLogin(f.account.id,{method:'email',email,password});await settle();
  assert.deepEqual(f.hub.loginState(f.account.id),{status:'error',qr:null,pin:null,error:'email_login_rejected'});assert.equal(f.store.account(f.account.id).connected,1);
  t.mock.timers.tick(3600000);await settle();assert.equal(f.seen.length,1,'An interactive email attempt is never retried');
  assert.throws(()=>f.hub.beginLogin(f.account.id,{method:'email',email:'bad',password}),{code:'invalid_input'});assert.equal(f.seen.length,1);
  const demo=f.store.addAccount('Sandbox','demo','IOSIPAD');assert.throws(()=>f.hub.beginLogin(demo.id,{method:'email',email,password}),{code:'invalid_account'});
});

function driverFixture(t,device='IOSIPAD'){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic','line',device),storage=new VaultStorage(store,vault,account.id),pins=[];
  const driver=new LineDriver(account,storage,{fault:()=>{},pin:pin=>pins.push(pin)},{fetch:async()=>assert.fail('No live transport permitted')});
  driver.client.e2ee.verifyLoginKey=async()=>{};driver.client.talk.getProfile=async()=>({mid:self,displayName:'Synthetic'});
  t.after(()=>{driver.stop();store.close();});return {store,storage,driver,pins,account};
}

test('real LineJS email login uses a fresh PIN and stores its certificate under a hashed key',async t=>{
  for(const [device,method] of [['IOSIPAD','requestEmailLogin'],['DESKTOPWIN','requestEmailLoginV2']]){
    const f=driverFixture(t,device),login=f.driver.client.loginProcess,pins=[];
    login[method]=async function(address,secret,pincode){
      assert.equal(address,email);assert.equal(secret,password);pins.push(pincode);
      assert.equal(await this.getCert(address),pins.length>1?'synthetic-cert':undefined);
      this.client.emit('pincall',pincode);await this.registerCert('synthetic-cert',address);return 'synthetic-access';
    };
    assert.deepEqual(await f.driver.login({email,password}),{displayName:'Synthetic',mid:self});
    f.driver.ready=false;await f.driver.login({email,password});
    assert.equal(pins.length,2);for(const pin of pins){assert.match(pin,/^\d{6}$/);assert.notEqual(pin,'114514');}
    assert.deepEqual(f.pins,pins,'The PIN to type on the phone is the one used to wrap the E2EE key');
    const keys=f.store.secrets(f.account.id).map(row=>row.key);
    assert.ok(keys.some(key=>/^cert:[0-9a-f]{64}$/.test(key)));assert.ok(!keys.some(key=>key.includes(email)),'Vault key names never contain the address');
    assert.equal(await f.storage.get('bridge.authToken'),'synthetic-access');
  }
});

test('real LineJS email login failures surface only a sanitized rejection',async t=>{
  const f=driverFixture(t);
  f.driver.client.loginProcess.requestEmailLogin=async()=>{throw new InternalError('RequestError','loginZ -> {"raw":"synthetic-upstream-detail"}',{code:'INVALID_IDENTITY_CREDENTIAL'});};
  await assert.rejects(f.driver.login({email,password}),error=>error.code==='email_login_rejected'&&!error.message.includes('synthetic-upstream'));
  await assert.rejects(f.driver.login({email,password:'has a space'}),{code:'email_login_rejected'});
  f.driver.client.loginProcess.requestEmailLogin=async()=>{throw Object.assign(new Error('synthetic'),{name:'TimeoutError'});};
  await assert.rejects(f.driver.login({email,password}),{name:'TimeoutError'},'Transport failures keep their meaning for the hub');
});

test('the worker pipe forwards email credentials only to the driver login',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(mode){return {mid:'synthetic',mode:mode&&typeof mode==='object'?{email:mode.email,length:mode.password.length}:mode};};
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),account=store.addAccount('Synthetic','line','IOSIPAD'),worker=new ProtocolWorker(store,new Vault(randomBytes(32),'synthetic'),null);
  startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  assert.deepEqual((await worker.driver(account,{}).login({email,password})).mode,{email,length:password.length});
  assert.equal((await worker.driver(account,{}).login(true)).mode,true);assert.equal((await worker.driver(account,{}).login(false)).mode,false);
});

test('linebridge login posts once, prints the PIN once to stderr and returns one JSON value',async()=>{
  const posts=[],lines=[],stderr={write:line=>lines.push(line)},states=[{status:'awaiting_login',pin:null},{status:'awaiting_login',pin:'204816'},{status:'awaiting_login',pin:'204816'},{status:'connected',pin:null}];
  const result=await emailLogin({post:async(path,body)=>{posts.push([path,body]);return {ok:true,body:{status:'awaiting_login'}};},get:async()=>({ok:true,body:states.shift()}),account:'a1',email,password,stderr,sleep:async()=>{}});
  assert.deepEqual(result,{status:'connected',accountId:'a1'});assert.deepEqual(posts,[['/admin/accounts/a1/login',{method:'email',email,password}]]);
  assert.equal(lines.length,1);assert.match(lines[0],/PIN 204816/);
  const rejected=await emailLogin({post:async()=>({ok:true}),get:async()=>({ok:true,body:{status:'error',error:'email_login_rejected'}}),account:'a1',email,password,stderr,sleep:async()=>{}});
  assert.deepEqual(rejected,{status:'error',error:'email_login_rejected',accountId:'a1'});
  const invalid=await emailLogin({post:async()=>({ok:false,body:{error:'invalid_input',message:'Invalid email: synthetic'}}),get:()=>assert.fail('No poll after a refused start'),account:'a1',email,password,stderr});
  assert.equal(invalid.error,'invalid_input');
  const cancelled=[],timedOut=await emailLogin({post:async path=>{cancelled.push(path);return {ok:true};},get:async()=>({ok:true,body:{status:'awaiting_login'}}),account:'a1',email,password,stderr,timeoutMs:0});
  assert.equal(timedOut.error,'login_timeout');assert.deepEqual(cancelled,['/admin/accounts/a1/login','/admin/accounts/a1/disconnect']);
});

test('the password comes from stdin or a hidden terminal prompt, never a visible one',async()=>{
  assert.equal(await readPassword({fromStdin:true,stdin:Readable.from([`${password}\n`])}),password);
  await assert.rejects(readPassword({fromStdin:true,stdin:Readable.from(['x'.repeat(200)])}),/too long/);
  await assert.rejects(readPassword({stdin:Readable.from([]),stderr:{write(){}}}),/--password-stdin/);
  const written=[],modes=[],tty=Object.assign(Readable.from([`${password.slice(0,4)}x\u007f`,`${password.slice(4)}\r`]),{isTTY:true,setRawMode:on=>modes.push(on)});
  assert.equal(await readPassword({stdin:tty,stderr:{write:text=>written.push(text)}}),password);
  assert.deepEqual(modes,[true,false]);assert.ok(!written.join('').includes(password.slice(0,4)),'Typed characters are not echoed');
});
