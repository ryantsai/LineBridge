import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createWizard,staleText} from '../public/wizard.js';

test('wizard staleness text uses the service threshold instead of a hardcoded 60 seconds',async()=>{
  assert.equal(staleText(75000),'超過 75 秒未成功接收');
  assert.equal(staleText(120000),'超過 120 秒未成功接收');
  for(const missing of [undefined,null,0,-1,'75000',NaN,Infinity,1.5])assert.equal(staleText(missing),'超過接收健康門檻未成功接收',String(missing));
  const source=await readFile(new URL('../public/wizard.js',import.meta.url),'utf8');
  assert.ok(!source.includes('超過 60 秒'));assert.match(source,/stale:staleText\(setup\?\.monitor\?\.staleAfterMs\?\?a\?\.monitor\?\.staleAfterMs\)/);
});

// Just enough DOM for the wizard's own rendering and click handlers.
async function wizardAtChats(t,localSetup){
  let html='',elements={};const jobs=[],calls=[],account={id:'a',label:'Synthetic',kind:'demo',status:'connected',localSetup},classList={add(){},toggle(){}};
  const root={firstElementChild:{classList},get innerHTML(){return html;},set innerHTML(value){html=value;elements={};},querySelectorAll:()=>[],querySelector(selector){
    const id=selector.slice(1);if(!html.includes(`id="${id}"`))return null;
    return elements[id]??={dataset:{},listeners:{},innerHTML:'',classList,focus(){},querySelector:()=>null,querySelectorAll:()=>[],addEventListener(type,job){this.listeners[type]=job;}};
  }};
  const previous=globalThis.document;globalThis.document={querySelector:()=>root,querySelectorAll:()=>[],activeElement:null};t.after(()=>{globalThis.document=previous;});
  const chats=[{id:'c1',name:'C1',kind:'group',enabled:true}],wizard=createWizard({escape:String,nice:String,avatar:()=>'',action:job=>jobs.push(Promise.resolve().then(job)),getState:()=>({accounts:[account]}),getSelected:()=>'a',getChats:()=>chats,enable:async(id,body)=>calls.push(body),updateScope:async(id,body)=>calls.push(body),openAccount(){},go(){}});
  const fire=async(id,type='click',event)=>{root.querySelector(`#${id}`).listeners[type](event);await Promise.all(jobs);};
  wizard.start();await fire('wizard-next');wizard.accountAdded();assert.equal(wizard.step,2);
  return {account,calls,fire,html:()=>html};
}
const setupState=(send,active=true)=>({phase:active?'enabled':'not_enabled',grantActive:active,permissions:{read:true,send},chatIds:['c1'],autoMonitorNewChats:false,health:'sandbox'});

test('the wizard enables read and send by default and read-only when sending is turned off',async t=>{
  for(const send of [true,false]){
    const f=await wizardAtChats(t,setupState(true,false));await f.fire('wizard-next');
    if(!send)await f.fire('setup-allow-send','change',{target:{checked:false}});
    assert.equal(f.html().includes('不可傳送'),!send);await f.fire('wizard-next');assert.equal(f.calls[0].send,send);
  }
});

test('confirming an active setup shows its current permission, not the one loaded with the draft',async t=>{
  for(const send of [true,false]){
    const f=await wizardAtChats(t,setupState(!send));f.account.localSetup=setupState(send);
    await f.fire('wizard-next');assert.equal(f.html().includes('不可傳送'),!send);assert.equal(f.html().includes('setup-allow-send'),false);
  }
});
