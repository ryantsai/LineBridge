import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,readdir,stat,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:net';
import {createServer as createHttpServer} from 'node:http';
import {once} from 'node:events';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {startService} from '../server/main.mjs';
import {HubError} from '../server/errors.mjs';
import {writeRecord,maintenance,tryLease} from '../server/maintenance.mjs';
const exec=promisify(execFile),cli=resolve('bin/linebridge.mjs'),wait=ms=>new Promise(r=>setTimeout(r,ms));
async function ports(){for(let i=0;i<30;i++){const p=15000+Math.floor(Math.random()*30000),servers=[];try{for(const port of [p,p+1,p+2]){const s=createServer();servers.push(s);await new Promise((r,j)=>{s.once('error',j);s.listen(port,'127.0.0.1',r);});}return {adminPort:p,gatewayPort:p+1};}catch{}finally{for(const s of servers)s.close();}}throw new Error('No free ports');}
async function run(data,...args){return exec(process.execPath,[cli,...args,'--data-dir',data],{windowsHide:true,timeout:15000});}
async function boot(data,p,...flags){
  const child=spawn(process.execPath,[cli,'serve','--data-dir',data,'--admin-port',String(p.adminPort),'--gateway-port',String(p.gatewayPort),...flags],{windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{output+=b;});
  try{for(let i=0;i<150;i++){if(child.exitCode!==null)throw new Error(output);try{if((await fetch(`http://127.0.0.1:${p.gatewayPort}/health`)).ok)return child;}catch{}await wait(50);}throw new Error(`Service failed: ${output}`);}catch(e){child.kill();throw e;}
}
async function exit(child){if(child.exitCode!==null)return;await Promise.race([once(child,'exit'),wait(10000).then(()=>{throw new Error('Service did not exit');})]);}
test('CLI locks the data directory, backs up an existing SQLite store, persists the inbox, and stops by verified service identity',async t=>{
  const data=await mkdtemp(join(tmpdir(),'linebridge-service-test-')),p=await ports();let child;
  t.after(async()=>{if(child?.exitCode===null){child.kill();await exit(child);}const path=resolve(data),base=resolve(tmpdir())+sep;if(!path.startsWith(base)||!path.slice(base.length).startsWith('linebridge-service-test-'))throw new Error('Unsafe cleanup');await rm(path,{recursive:true,force:true});});
  // A schema-compatible database models the previous Rust store before migration.
  await Vault.open(data);const original=new Store(join(data,'bridge.sqlite')),a=original.addAccount('Migration account','demo','IOSIPAD');original.connect(a.id,true);original.putChat(a.id,{id:'demo-group',name:'room',kind:'group'});original.designate(a.id,'demo-group',true);original.setSetting(`monitor:${a.id}`,true);original.db.prepare('DELETE FROM settings WHERE key=?').run(`localAccess:${a.id}`);original.close();
  child=await boot(data,p,'--trust-local');const base=`http://127.0.0.1:${p.adminPort}`,page=await fetch(base),cookie=page.headers.getSetCookie()[0].split(';')[0];
  const call=async(path,method='GET',body)=>{const response=await fetch(`${base}/admin${path}`,{method,headers:{Cookie:cookie,Origin:base,'X-Line-Bridge':'dashboard','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});assert.ok(response.ok,await response.clone().text());return response.json();};
  const state=await call('/state');assert.equal(state.backend,'node');assert.equal(state.accounts[0].id,a.id);assert.equal(state.accounts[0].monitor.enabled,true);assert.equal(state.tunnel.provider,'local');assert.equal(state.tunnel.connected,true);
  const files=await readdir(join(data,'backups'));assert.equal(files.length,1);assert.ok(files[0].startsWith('before-archive-'));
  await assert.rejects(run(data,'serve','--admin-port',String(p.adminPort+10),'--gateway-port',String(p.gatewayPort+10)),e=>/bridge_already_running/.test(e.stderr));
  const info=JSON.parse((await run(data,'status')).stdout);assert.equal(info.status,'running');assert.equal(info.authentication,'local');assert.equal(info.mcpUrl,`http://127.0.0.1:${p.gatewayPort}/mcp`);
  const legacy=await fetch(`http://127.0.0.1:${p.gatewayPort}/api/v1/accounts`);assert.equal(legacy.status,200);assert.equal((await legacy.json())[0].permissions.send,true,'An upgrade keeps the old default for an existing account.');
  await call(`/accounts/${a.id}/chats/demo-group/messages`,'POST',{text:'persistent synthetic text',idempotencyKey:'persist-0001'});assert.equal((await call(`/accounts/${a.id}/events`)).events.length,1);
  await call(`/accounts/${a.id}/local-access`,'PUT',{read:true,send:false});
  assert.equal((await fetch(`${base}/admin/shutdown`,{method:'POST',headers:{Cookie:cookie,Origin:base,'X-Line-Bridge':'dashboard','Content-Type':'application/json'},body:JSON.stringify({instance:'wrong'})})).status,409);
  if(process.platform!=='win32'){assert.equal((await stat(join(data,'vault-key.bin'))).mode&0o777,0o600);assert.equal((await stat(data)).mode&0o777,0o700);}
  await run(data,'stop');await exit(child);assert.equal(JSON.parse((await run(data,'status')).stdout).status,'stopped');
  child=await boot(data,p,'--trust-local');const again=await fetch(base),againCookie=again.headers.getSetCookie()[0].split(';')[0];
  const persisted=await (await fetch(`${base}/admin/accounts/${a.id}/events`,{headers:{Cookie:againCookie}})).json();assert.equal(persisted.events[0].message.text,'persistent synthetic text');assert.equal((await readdir(join(data,'backups'))).length,1);
  const localAccounts=await (await fetch(`http://127.0.0.1:${p.gatewayPort}/api/v1/accounts`)).json();assert.equal(localAccounts[0].permissions.send,false);
  // Simulate a crash: the OS releases the lock and stale metadata cannot block recovery.
  child.kill('SIGKILL');await exit(child);child=await boot(data,p,'--require-token');assert.equal((await fetch(`http://127.0.0.1:${p.gatewayPort}/api/v1/accounts`)).status,401);assert.equal(JSON.parse((await run(data,'status')).stdout).authentication,'token');
  const strictPage=await fetch(base),strictCookie=strictPage.headers.getSetCookie()[0].split(';')[0],strictState=await (await fetch(`${base}/admin/state`,{headers:{Cookie:strictCookie}})).json();assert.equal(strictState.tunnel.provider,'local','An upgrade preserves a legacy store with no explicit provider setting.');
  await run(data,'stop');await exit(child);
  assert.ok(!(await readFile(join(data,'bridge.sqlite'))).includes(Buffer.from('persistent synthetic text')));
});

test('status uses the lightweight probe and still recognizes older services that expose only full state',async t=>{
  const data=await mkdtemp(join(tmpdir(),'linebridge-service-test-'));
  t.after(async()=>{const path=resolve(data),base=resolve(tmpdir())+sep;if(!path.startsWith(base)||!path.slice(base.length).startsWith('linebridge-service-test-'))throw new Error('Unsafe cleanup');await rm(path,{recursive:true,force:true});});
  for(const legacy of [false,true]){
    const paths=[],server=createHttpServer((req,res)=>{
      paths.push(req.url);
      if(req.url==='/'){res.setHeader('Set-Cookie','lb_admin=synthetic-session; HttpOnly');res.end('<!doctype html>');return;}
      res.setHeader('Content-Type','application/json');
      if(req.headers.cookie!=='lb_admin=synthetic-session'){res.statusCode=401;res.end('{"error":"dashboard_session_required"}');return;}
      if(req.url==='/admin/status'&&!legacy)res.end(JSON.stringify({version:'9.9.9',backend:'node',instance:'synthetic-instance',authentication:'token',gatewayEnabled:true,accounts:2}));
      else if(req.url==='/admin/state'&&legacy)res.end(JSON.stringify({version:'0.7.6',backend:'node',instance:'synthetic-instance',gateway:{authentication:'local'},accounts:[{id:'first'},{id:'second'}]}));
      else{res.statusCode=404;res.end('{"error":"not_found"}');}
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    try{
      const port=server.address().port;
      await writeFile(join(data,'service.json'),JSON.stringify({runtime:'node',pid:process.pid,instance:'synthetic-instance',adminPort:port,gatewayPort:port+1,dataDir:await realpath(data)}));
      const info=JSON.parse((await run(data,'status')).stdout);
      assert.equal(info.status,'running');assert.equal(info.accounts,2);assert.equal(info.authentication,legacy?'local':'token');assert.equal(info.version,legacy?'0.7.6':'9.9.9');
      assert.deepEqual(paths,legacy?['/','/admin/status','/admin/state']:['/','/admin/status'],'The full dashboard state is read only from older services');
    }finally{server.closeAllConnections();server.close();}
  }
});

test('an unconfirmed worker drain still stops the connector and releases listeners, store, metadata, lock and signal handlers',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'linebridge-service-test-')),p=await ports(),signals=['SIGINT','SIGTERM'].map(name=>process.listenerCount(name));let connector;
  t.after(async()=>{if(connector?.exitCode===null&&connector.signalCode===null)connector.kill();const path=resolve(directory),base=resolve(tmpdir())+sep;if(!path.startsWith(base)||!path.slice(base.length).startsWith('linebridge-service-test-'))throw new Error('Unsafe cleanup');await rm(path,{recursive:true,force:true});});
  const service=await startService({dataDir:directory,adminPort:p.adminPort,gatewayPort:p.gatewayPort,requireToken:false,defaultProvider:'local'}),data=service.dataDir;
  // A running connector keeps the process alive unless shutdown still closes it.
  connector=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:['ignore','ignore','pipe']});service.tunnels.child=connector;
  const exited=new Promise(resolve=>connector.once('exit',()=>resolve(true)));
  await writeRecord(data,'maintenance.json',{version:1,id:'synthetic-maintenance',dataDir:data,service:{runtime:'node',instance:service.instance,pid:process.pid,adminPort:p.adminPort,gatewayPort:p.gatewayPort,dataDir:data},serviceDrained:false});
  service.hub.worker.drain=async()=>{throw new HubError(503,'worker_drain_failed','The LINE worker did not confirm a complete drain.');};
  await assert.rejects(service.shutdown(),{code:'worker_drain_failed'});
  assert.equal(await Promise.race([exited,wait(5000).then(()=>false)]),true,'the connector is stopped');
  assert.deepEqual(['SIGINT','SIGTERM'].map(name=>process.listenerCount(name)),signals,'signal handlers are removed');
  await assert.rejects(readFile(join(data,'service.json')),{code:'ENOENT'});await assert.rejects(readFile(join(data,'server.pid')),{code:'ENOENT'});
  const lease=tryLease(data,'service');assert.ok(lease,'the data lock is released');lease.close();
  assert.equal((await maintenance(data)).serviceDrained,false,'an unconfirmed drain is never reported as graceful');
});
