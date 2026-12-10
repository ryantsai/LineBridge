import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {randomBytes,generateKeyPairSync} from 'node:crypto';
import {createRequire} from 'node:module';
import {InternalError} from '@evex/linejs/base';
import {Thrift,Protocols,LINEStruct} from '@evex/linejs/thrift';
import {LineDriver} from '../server/drivers.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {existingKeyE2EE} from '../server/encryption-policy.mjs';
import {prepareText} from '../server/send-preparation.mjs';
import {LiveMonitor} from '../protocol/monitor.mjs';

const self='u'+'1'.repeat(32),friend='u'+'2'.repeat(32),group='c'+'3'.repeat(32);
function keyPair(keyId){const pair=generateKeyPairSync('x25519');return {keyId,privKey:pair.privateKey.export({type:'pkcs8',format:'der'}).subarray(-32).toString('base64'),pubKey:pair.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('base64')};}
function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic migration','line','IOSIPAD'),storage=new VaultStorage(store,vault,account.id);
  const driver=new LineDriver(account,storage,{fault:()=>{}},{fetch:async()=>assert.fail('No live transport permitted')});
  t.after(()=>{driver.stop();store.close();});return {store,storage,driver,client:driver.client};
}
test('official npm LineJS is pinned with registry integrity, patched Thrift and bundled signal forwarding',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url))),lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url)));
  assert.equal(pkg.dependencies['@evex/linejs'],'npm:@evex-dev/linejs@3.6.13');assert.equal(pkg.dependencies.lineclientbot,undefined);
  assert.equal(pkg.dependencies['@jsr/evex__linejs'],undefined,'Do not install the obsolete package suggested by npm audit fix --force');
  assert.equal(lock.packages['node_modules/@jsr/evex__linejs'],undefined);
  // The npm build needs no JSR registry configuration, so nothing may resolve from it.
  assert.deepEqual(Object.entries(lock.packages).filter(([,p])=>String(p.resolved??'').includes('npm.jsr.io')).map(([name])=>name),[]);
  // Thrift 0.23.0 and later fix GHSA-r67j-r569-jrwp and GHSA-526f-jxpj-jmg2.
  const sdkRequire=createRequire(import.meta.resolve('@evex/linejs/thrift')),[major,minor]=sdkRequire('thrift/package.json').version.split('.').map(Number);
  assert.ok(major>0||minor>=23,'The SDK must resolve a patched Thrift runtime');
  const sdk=lock.packages['node_modules/@evex/linejs'];
  assert.equal(sdk.version,'3.6.13');assert.equal(sdk.resolved,'https://registry.npmjs.org/@evex-dev/linejs/-/linejs-3.6.13.tgz');
  assert.equal(sdk.integrity,'sha512-ZRyR3hjOhgVtJvKU2DzG4ICjWI3xJmTUoL6fDvPYmFFxiC3b+kLHCnhvYP4QTdhgcvZBf+Soigqw8M3T7a6Fig==');
  // Behavior is separately exercised with real SDK encrypted timeout/body tests.
  const dist=new URL('../node_modules/@evex/linejs/dist/',import.meta.url),chunks=await Promise.all((await readdir(dist)).filter(name=>name.endsWith('.mjs')).map(name=>readFile(new URL(name,dist),'utf8')));
  assert.ok(chunks.some(code=>/signal: request\.signal/.test(code)),'Encrypted LEGY requests must forward the caller signal');
});
test('patched Thrift preserves LineJS binary and compact wire formats and 64-bit cursors',()=>{
  const thrift=new Thrift(),value=[[12,0,[[10,1,9007199254740999n],[11,2,'測試 LINE'],[15,3,[8,[1,-2,3]]],[2,4,true]]]];
  // Captured with LineJS 3.4.2 and Thrift 0.20.0 before the security override.
  const fixtures={
    3:'800100010000000766697874757265000000000c00000a000100200000000000070b00020000000be6b8ace8a9a6204c494e450f0003080000000300000001fffffffe0000000302000401000000',
    4:'82210007666978747572650c00168e80808080808020180be6b8ace8a9a6204c494e45193502030611000000'
  };
  for(const id of [3,4]){
    const wire=Buffer.from(fixtures[id],'hex');
    assert.deepEqual(Buffer.from(thrift.writeThrift(value,'fixture',Protocols[id])),wire);
    assert.deepEqual(thrift.readThrift(wire,Protocols[id]),{data:{0:{1:9007199254740999n,2:'測試 LINE',3:[1,-2,3],4:true}},_info:{fname:'fixture',mtype:1,rseqid:0}});
  }
});
test('token resume preserves legacy encrypted key/cursor records and does not enroll keys or log in again',async t=>{
  const {storage,driver,client}=fixture(t),pair=keyPair(123),groupKey={keyId:77,privKey:randomBytes(32).toString('base64')};
  const prior={'bridge.authToken':'synthetic-opaque-token','refreshToken':'synthetic-refresh','expire':1234567890,'reqseq':'{"talk":7,"sq":12}',[`e2eeKeys:${self}`]:JSON.stringify(pair),'e2eeKeys:123':JSON.stringify(pair),[`e2eeGroupKeys:${group}`]:JSON.stringify(groupKey),'monitor.talk':{revision:9007199254740999n,globalRev:2n,individualRev:3n},'monitor.square:synthetic-room':{syncToken:'synthetic-room-cursor',ready:true}};
  for(const [key,value] of Object.entries(prior))await storage.set(key,value);
  client.talk.getProfile=async()=>({mid:self,displayName:'Synthetic'});
  client.loginProcess.withQrCode=()=>assert.fail('Resume must not pair');client.e2ee.registerE2EEKeyPair=()=>assert.fail('Resume must not enroll');client.e2ee.tryRegisterE2EEGroupKey=()=>assert.fail('Resume must not enroll');
  assert.equal((await driver.login(false)).mid,self);await new Promise(resolve=>setImmediate(resolve));
  for(const [key,value] of Object.entries(prior))assert.deepEqual(await storage.get(key),value);
  assert.deepEqual(await client.e2ee.getE2EESelfKeyData(self),pair);assert.deepEqual(await existingKeyE2EE(client).getE2EELocalPublicKey(group,77),groupKey);
  assert.deepEqual(await Promise.all([client.getReqseq(),client.getReqseq(),client.getReqseq('sq')]),[7,8,12]);assert.deepEqual(JSON.parse(await storage.get('reqseq')),{talk:9,sq:13});
});
test('legacy public-key cache is retained but not reused across people; historical group generation remains readable',async t=>{
  const {storage,client}=fixture(t),old=randomBytes(32).toString('base64'),right=randomBytes(32),calls=[];
  client.profile={mid:self};await storage.set('e2eePublicKeys:55',old);
  client.talk.negotiateE2EEPublicKey=async({mid})=>{calls.push(mid);return {specVersion:2,publicKey:{keyId:55,keyData:right}};};
  assert.deepEqual(await client.e2ee.getE2EELocalPublicKey(friend,55),right);assert.deepEqual(calls,[friend]);assert.equal(await storage.get('e2eePublicKeys:55'),old);assert.equal(await storage.get(`e2eePublicKeys:${friend}:55`),right.toString('base64'));
  const historic={keyId:70,privKey:randomBytes(32).toString('base64')},current={keyId:71,privKey:randomBytes(32).toString('base64')};
  await storage.set(`e2eeGroupKeys:${group}`,JSON.stringify(current));await storage.set(`e2eeGroupKeys:${group}:70`,JSON.stringify(historic));
  assert.deepEqual(await existingKeyE2EE(client).getE2EELocalPublicKey(group,'70'),historic);assert.deepEqual(await existingKeyE2EE(client).getE2EELocalPublicKey(group,71),current);
});
test('missing group key generation cannot trigger SDK registration during reads or send preparation',async t=>{
  const {storage,client}=fixture(t),selfKey=keyPair(123);client.profile={mid:self};await storage.set(`e2eeKeys:${self}`,JSON.stringify(selfKey));
  const queried=[];client.talk.getE2EEGroupSharedKey=async args=>{queried.push(args.groupKeyId);throw new InternalError('RequestError','synthetic',{code:'NOT_FOUND'});};client.talk.getLastE2EEGroupSharedKey=async()=>{throw new InternalError('RequestError','synthetic',{code:'NOT_FOUND'});};
  client.e2ee.tryRegisterE2EEGroupKey=()=>assert.fail('No registration');client.talk.registerE2EEGroupKey=()=>assert.fail('No registration');client.e2ee.registerE2EEKeyPair=()=>assert.fail('No enrollment');
  await assert.rejects(existingKeyE2EE(client).getE2EELocalPublicKey(group,72),error=>error.data.code==='NOT_FOUND');assert.deepEqual(queried,[72]);
  await assert.rejects(prepareText(client,{id:group,kind:'group'},'synthetic'),error=>error.diagnostic==='GROUP_KEY_LOOKUP_NOT_FOUND');
  assert.equal(await storage.get(`e2eeGroupKeys:${group}`),undefined);
});
test('real LineJS Thrift decoder accepts a structured empty Square feed, unlike zero-byte HTTP',async t=>{
  let client;
  const driver=new LineDriver({device:'IOSIPAD'},{},{fault:()=>{}},{fetch:async()=>new Response(client.thrift.writeThrift([[12,0,LINEStruct.FetchMyEventsResponse({events:[],syncToken:'synthetic-durable',continuationToken:'synthetic-next'})]],'fetchMyEvents',Protocols[4]))});t.after(()=>driver.stop());client=driver.client;client.legy.encrypted=false;
  const page=await client.square.fetchMyEvents({limit:100,syncToken:'synthetic-old'});assert.deepEqual(page.events,[]);assert.equal(page.syncToken,'synthetic-durable');assert.equal(page.continuationToken,'synthetic-next');
});
test('Talk fast-empty responses back off to five seconds; a held response or operation restores prompt rearm',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-10-07T00:00:00Z')});let polls=0,releaseHeld;const attempts=[];
  const driver={storage:{get:async()=>({revision:1}),set:async()=>{}},client:{talk:{sync:async()=>{attempts.push(Date.now());polls++;if(polls===7)await new Promise(resolve=>{releaseHeld=resolve;});return {operationResponse:{operations:polls===6?[{revision:2,type:0}]:[]}};}}}};
  const m=new LiveMonitor(driver,()=>{},()=>assert.fail('No message events'),{random:()=>0});t.after(async()=>{m.stop();await m.done();});m.update([{id:'group',kind:'group'}]);
  const tick=async ms=>{t.mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve));};
  await tick(1000);for(const delay of [250,1000,2000,4000,5000,250])await tick(delay);
  assert.equal(polls,7);assert.deepEqual(attempts.slice(1).map((at,i)=>at-attempts[i]),[250,1000,2000,4000,5000,250]);
  await tick(1200);releaseHeld();await tick(0);await tick(249);assert.equal(polls,7);await tick(1);assert.equal(polls,8);
});
// LineJS 3.6 moved decryption into ES private methods. Every other test stubs
// decryption, so this one round-trips real SDK ciphertext through the
// request-local existing-key view used by reads, monitoring and media.
test('real Letter Sealing text decrypts through the existing-key view without key registration',async t=>{
  const {storage,driver,client}=fixture(t),own=keyPair(5),peer=keyPair(9);
  client.profile={mid:self,displayName:'Synthetic'};
  await storage.set(`e2eeKeys:${self}`,JSON.stringify(own));await storage.set('e2eeKeys:5',JSON.stringify(own));
  client.talk.negotiateE2EEPublicKey=async({mid})=>{assert.equal(mid,friend);return {specVersion:2,publicKey:{keyId:9,keyData:Buffer.from(peer.pubKey,'base64')}};};
  client.e2ee.registerE2EEKeyPair=client.e2ee.tryRegisterE2EEGroupKey=()=>assert.fail('Reads must not register keys');
  const chunks=await client.e2ee.encryptE2EEMessage(friend,'封印 synthetic text','NONE');
  const message=await driver.decryptMessage({id:'1',from:self,to:friend,toType:0,contentType:0,contentMetadata:{e2eeVersion:'2',contentType:'0',e2eeMark:'2'},chunks});
  assert.equal(message.text,'封印 synthetic text');
});
// Seal as another account with the real SDK, then restore this account's view.
async function sealFrom(client,storage,{mid,key},recipient,data,contentType){
  const profile=client.profile,negotiate=client.talk.negotiateE2EEPublicKey;
  client.profile={mid};await storage.set(`e2eeKeys:${mid}`,JSON.stringify(key));
  client.talk.negotiateE2EEPublicKey=async()=>({specVersion:2,publicKey:{keyId:recipient.keyId,keyData:Buffer.from(recipient.pubKey,'base64')}});
  try{return await client.e2ee.encryptE2EEMessage(self,data,contentType);}
  finally{client.profile=profile;client.talk.negotiateE2EEPublicKey=negotiate;await storage.delete(`e2eeKeys:${mid}`);}
}
function receiver(t,{storage,client},own,peer){
  client.profile={mid:self,displayName:'Synthetic'};
  client.talk.negotiateE2EEPublicKey=async({mid})=>{assert.equal(mid,friend);return {specVersion:2,publicKey:{keyId:peer.keyId,keyData:Buffer.from(peer.pubKey,'base64')}};};
  client.e2ee.registerE2EEKeyPair=client.e2ee.tryRegisterE2EEGroupKey=()=>assert.fail('Reads must not register keys');
  return Promise.all([storage.set(`e2eeKeys:${self}`,JSON.stringify(own)),storage.set(`e2eeKeys:${own.keyId}`,JSON.stringify(own))]);
}
test('real incoming Letter Sealing text and group text decrypt through the existing-key view',async t=>{
  const f=fixture(t),own=keyPair(5),peer=keyPair(9);await receiver(t,f,own,peer);
  const chunks=await sealFrom(f.client,f.storage,{mid:friend,key:peer},own,'incoming 受信 text','NONE');
  assert.equal((await f.driver.decryptMessage({id:'2',from:friend,to:self,toType:0,contentType:0,contentMetadata:{e2eeVersion:'2'},chunks})).text,'incoming 受信 text');
  // A member's group message under an existing cached group key generation.
  const groupKey={keyId:77,privKey:randomBytes(32).toString('base64')};await f.storage.set(`e2eeGroupKeys:${group}:77`,JSON.stringify(groupKey));
  const e2ee=f.client.e2ee,secret=e2ee.generateGroupSharedSecret(Buffer.from(groupKey.privKey,'base64'),Buffer.from(peer.pubKey,'base64'));
  const sealed=e2ee.encryptE2EETextMessage(peer.keyId,77,Buffer.from(secret),2,'group グループ text',group,friend);
  assert.equal((await f.driver.decryptMessage({id:'3',from:friend,to:group,toType:2,contentType:0,contentMetadata:{e2eeVersion:'2'},chunks:sealed})).text,'group グループ text');
});
test('real personal E2EE image metadata decrypts through the media view and stays authenticated',async t=>{
  const f=fixture(t),own=keyPair(5),peer=keyPair(9);await receiver(t,f,own,peer);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1cAAAAASUVORK5CYII=','base64');
  const {keyMaterial,encryptedData}=await f.client.e2ee.encryptByKeyMaterial(png,Buffer.alloc(32,3));
  const chunks=await sealFrom(f.client,f.storage,{mid:friend,key:peer},own,{keyMaterial,fileName:'synthetic.png'},'IMAGE');
  const raw={id:'790',from:friend,to:self,toType:0,contentType:'IMAGE',chunks,contentMetadata:{e2eeVersion:'2',OID:'object-790',SID:'emi'}};
  f.client.authToken='synthetic';f.client.thrift.rename_thrift=(_,item)=>item;f.client.request.request=async()=>[raw];f.client.request.getHeader=()=>({'x-line-access':'synthetic'});
  f.client.e2ee.decryptByKeyMaterial=()=>assert.fail('Unauthenticated SDK decrypt helper must not be used');
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async request=>{assert.equal(new Request(request).url,'https://obs.line-apps.com/r/talk/emi/object-790');return new Response(encryptedData);};
  const result=await f.driver.media({id:friend,kind:'direct'},{id:'790',media:{kind:'image',encrypted:true}});
  assert.equal(result.data,png.toString('base64'));
});
test('email login still matches the LineJS checks, PIN option and certificate hooks the driver relies on',async()=>{
  const {LOGIN_EMAIL,LOGIN_PASSWORD}=await import('../server/hub.mjs');
  const code=await readFile(new URL('../node_modules/@evex/linejs/dist/base-DVzx47XV.mjs',import.meta.url),'utf8');
  assert.ok(code.includes(`const EMAIL_REGEX = /${LOGIN_EMAIL.source}/;`)&&code.includes(`const PASSWORD_REGEX = /${LOGIN_PASSWORD.source}/;`),'Hub validation mirrors LineJS email/password checks');
  assert.match(code,/requestEmailLoginV2\(options\.email, options\.password, options\.pincode\)/);assert.match(code,/requestEmailLogin\(options\.email, options\.password, options\.pincode, options\.e2ee\)/);
  for(const call of ['await this.getCert(email)','await this.registerCert(response.certificate, email)','await this.registerCert(response[2], email)'])assert.ok(code.includes(call),`Certificate hook still used: ${call}`);
});
