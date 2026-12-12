import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,localActor} from '../server/hub.mjs';
import {LineDriver,normalizeMessage} from '../server/drivers.mjs';
import {fileResult,imageResult,FILE_MAX_BYTES,MEDIA_MAX_BYTES} from '../server/media.mjs';
import {runCli} from '../client/cli.mjs';

// Synthetic PDF bytes, larger than the 1 MiB image/audio bound.
const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n%synthetic\n'),Buffer.alloc(MEDIA_MAX_BYTES+4096,32),Buffer.from('\n%%EOF\n')]);
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1cAAAAASUVORK5CYII=','base64');

test('file boundary keeps bytes unmodified, sniffs PDF/ZIP and bounds size',()=>{
  const result=fileResult(pdf,'report.pdf');
  assert.equal(result.mimeType,'application/pdf');assert.equal(result.bytes,pdf.length);assert.equal(result.fileName,'report.pdf');
  assert.equal(result.data,pdf.toString('base64'));assert.equal(result.untrustedContent,true);assert.match(result.sha256,/^[0-9a-f]{64}$/);
  assert.equal(fileResult(Buffer.from('PK\x03\x04docx','latin1')).mimeType,'application/zip');
  assert.equal(fileResult(Buffer.from('plain text')).mimeType,'application/octet-stream');
  assert.equal(fileResult(pdf,'bad\nname.pdf').fileName,undefined);
  assert.throws(()=>fileResult(Buffer.alloc(0)),{code:'media_unsupported'});
  assert.throws(()=>fileResult(Buffer.alloc(FILE_MAX_BYTES+1)),{code:'media_too_large'});
});

test('file messages get an allowlisted descriptor without URLs, keys or locators',()=>{
  const message=normalizeMessage({id:'1',contentType:'FILE',chunks:['secret-chunk'],contentMetadata:{FILE_NAME:'notes.pdf',FILE_SIZE:'123456',FILE_EXPIRE_TIMESTAMP:'1800000000',OID:'secret-oid',DOWNLOAD_URL:'https://evil.test'}});
  assert.deepEqual(message.media,{kind:'file',encrypted:true,name:'notes.pdf',size:123456,expiresAt:new Date(1800000000*1000).toISOString()});
  assert.ok(!JSON.stringify(message).includes('secret'));assert.ok(!JSON.stringify(message).includes('evil'));
  assert.deepEqual(normalizeMessage({id:'2',contentType:14,contentMetadata:{FILE_NAME:'a\u0000b',FILE_SIZE:'x'}}).media,{kind:'file',encrypted:false});
});

test('personal plain and E2EE file messages download through the bounded OBS adapter past 1 MiB',async t=>{
  const driver=new LineDriver({device:'IOSIPAD'},{},{qr(){},pin(){},fault(){}});driver.client.authToken='synthetic';
  const original=globalThis.fetch;const urls=[];let body=pdf;t.after(()=>{globalThis.fetch=original;driver.stop();});
  globalThis.fetch=async request=>{const req=new Request(request);urls.push(req.url);assert.equal(req.redirect,'error');return req.url.endsWith('object_info.obs')?new Response('{"name":"../../unsafe.pdf"}'):new Response(body);};
  const raw={id:'456',to:'u-synthetic',from:'u-other',contentType:'FILE',contentMetadata:{}};
  driver.client.thrift.rename_thrift=(_,item)=>item;driver.client.request.request=async()=>[raw];driver.client.request.getHeader=()=>({'x-line-access':'synthetic'});
  const plain=await driver.media({id:'u-synthetic',kind:'direct'},{id:'456',contentType:'FILE'});
  assert.equal(plain.mimeType,'application/pdf');assert.equal(plain.data,pdf.toString('base64'));assert.equal(plain.fileName,'../../unsafe.pdf');assert.ok(urls[0].includes('/r/talk/m/456'));
  // An archived file descriptor never downloads an upstream image.
  raw.contentType='IMAGE';urls.length=0;
  await assert.rejects(driver.media({id:'u-synthetic',kind:'direct'},{id:'456',media:{kind:'file'}}),{code:'media_unsupported'});assert.equal(urls.length,0);
  // E2EE: authenticated decrypt with the larger file bound.
  Object.assign(raw,{id:'789',contentType:'FILE',chunks:['synthetic-envelope'],contentMetadata:{OID:'object-789',SID:'emf'}});
  const {keyMaterial,encryptedData}=await driver.client.e2ee.encryptByKeyMaterial(pdf,Buffer.alloc(32,7));
  driver.client.e2ee.decryptE2EEDataMessage=async()=>({keyMaterial,fileName:'report.pdf'});
  driver.client.e2ee.decryptByKeyMaterial=()=>assert.fail('Unauthenticated SDK decrypt helper must not be used');
  globalThis.fetch=async request=>{const req=new Request(request);assert.equal(req.url,'https://obs.line-apps.com/r/talk/emf/object-789');return new Response(encryptedData);};
  const sealed=await driver.media({id:'u-synthetic',kind:'direct'},{id:'789',media:{kind:'file',encrypted:true}});
  assert.equal(sealed.data,pdf.toString('base64'));assert.equal(sealed.fileName,'report.pdf');
  const corrupted=Buffer.from(encryptedData);corrupted[0]^=1;globalThis.fetch=async()=>new Response(corrupted);
  await assert.rejects(driver.media({id:'u-synthetic',kind:'direct'},{id:'789',media:{kind:'file'}}),{code:'media_integrity_failed'});
  // Oversized bodies stop at the file bound.
  globalThis.fetch=async()=>new Response(Buffer.alloc(FILE_MAX_BYTES+64));
  await assert.rejects(driver.media({id:'u-synthetic',kind:'direct'},{id:'789',media:{kind:'file'}}),{code:'media_too_large'});
});

test('images keep the 1 MiB bound even though files may be larger',async t=>{
  const driver=new LineDriver({device:'IOSIPAD'},{},{qr(){},pin(){},fault(){}});driver.client.authToken='synthetic';
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;driver.stop();});
  globalThis.fetch=async()=>new Response(Buffer.alloc(MEDIA_MAX_BYTES+1));
  await assert.rejects(driver.media({id:'m-synthetic',kind:'openchat'},{id:'1',media:{kind:'image'}}),{code:'media_too_large'});
});

test('hub returns archived files, recovers pre-upgrade file records and keeps MCP tools separate',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);
  t.after(()=>{hub.close();store.close();});
  const account=await hub.addAccount({label:'Synthetic',kind:'demo'});hub.designate(account.id,'demo-group',true);store.setSetting(`monitor:${account.id}`,true);
  hub.capture(account.id,'demo-group',normalizeMessage({id:'file-1',from:'synthetic',contentType:'FILE',contentMetadata:{FILE_NAME:'a.pdf'}}));
  hub.capture(account.id,'demo-group',{id:'legacy-file',senderId:'synthetic',text:'',contentType:'FILE'});
  const driver=hub.driver(account.id),seen=[];
  driver.media=async(_chat,message)=>{seen.push(message.media);return fileResult(pdf,'a.pdf');};
  const file=await hub.media(localActor,account.id,'demo-group','file-1');
  assert.equal(file.kind,'file');assert.equal(file.mimeType,'application/pdf');assert.equal(file.fileName,'a.pdf');assert.equal(file.data,pdf.toString('base64'));
  assert.equal((await hub.media(localActor,account.id,'demo-group','legacy-file')).kind,'file');assert.deepEqual(seen.at(-1),{kind:'file'});
  await assert.rejects(hub.media(localActor,account.id,'demo-group','file-1',{kinds:['image','sticker']}),{code:'media_kind_mismatch'});
  driver.media=async()=>imageResult(png);
  assert.equal((await hub.media(localActor,account.id,'demo-group','file-1')).mimeType,'application/octet-stream');
});

async function cli(args,fetchImpl){let stdout='';const code=await runCli(args,{env:{LINE_BRIDGE_TOKEN:'synthetic'},stdin:Readable.from([]),stdout:{write:v=>stdout+=v},stderr:{write(){}},fetchImpl});return {code,...JSON.parse(stdout)};}
test('CLI writes a validated file attachment to an exclusive path and never uses the upstream name',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linebridge-file-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'out.pdf'),args=['media','--account','a','--chat','c','--message','123','--output',file];
  const result=await cli(args,async()=>new Response(JSON.stringify({kind:'file',...fileResult(pdf,'../../evil.pdf')})));
  assert.equal(result.code,0);assert.equal(result.kind,'file');assert.equal(result.opened,false);assert.equal(result.path,file);assert.equal(result.fileName,'../../evil.pdf');assert.equal(result.data,undefined);
  assert.deepEqual(await readFile(file),pdf);
  const again=await cli(args,async()=>new Response(JSON.stringify({kind:'file',...fileResult(pdf)})));assert.equal(again.error,'output_failed');
  const tampered={kind:'file',...fileResult(pdf)};tampered.sha256='0'.repeat(64);
  assert.equal((await cli(['media','--account','a','--chat','c','--message','123','--output',join(dir,'bad.pdf')],async()=>new Response(JSON.stringify(tampered)))).error,'invalid_media');
});
