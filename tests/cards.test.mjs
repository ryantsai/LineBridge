import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {normalizeMessage} from '../server/drivers.mjs';

// Synthetic Official Account notice shapes; no real card, account or amount.
const bubble={type:'bubble',
  footer:{type:'box',layout:'vertical',contents:[{type:'button',action:{type:'uri',label:'View details',uri:'https://bank.invalid/secret-path?token=private'}}]},
  hero:{type:'image',url:'https://cdn.invalid/private-image.png'},
  header:{type:'box',layout:'vertical',contents:[{type:'text',text:'Card payment notice'}]},
  body:{type:'box',layout:'vertical',contents:[
    {type:'box',layout:'baseline',contents:[{type:'text',text:'Amount'},{type:'text',text:'NT$ 1,234'}]},
    {type:'text',text:'ignored when spans exist',contents:[{type:'span',text:'Merchant: '},{type:'span',text:'Synthetic Shop'}]},
    {type:'text',text:'  '},{type:'separator'},{type:'icon',url:'https://cdn.invalid/icon.png'}]}};

test('a received Flex card exposes its alt text and display text in order, never URLs or actions',()=>{
  const message=normalizeMessage({id:'flex-1',from:'oa',contentType:'FLEX',contentMetadata:{ALT_TEXT:'You have a card payment notice',FLEX_JSON:JSON.stringify(bubble),FLEX_VER:'v2'}});
  assert.equal(message.text,'You have a card payment notice\nCard payment notice\nAmount\nNT$ 1,234\nMerchant: Synthetic Shop\nView details');
  assert.deepEqual(message.card,{kind:'flex',altText:'You have a card payment notice',textSource:'card'});
  assert.doesNotMatch(JSON.stringify(message),/invalid|secret|private|token|uri/);
});

test('both LINE key spellings, carousels, numeric types and alt-text-only RICH cards are read',()=>{
  const carousel={type:'carousel',contents:[bubble,{type:'bubble',body:{type:'box',layout:'vertical',contents:[{type:'text',text:'Second page'}]}}]};
  const flex=normalizeMessage({id:'flex-2',contentType:22,contentMetadata:{ALTTEXT:'Card payment notice',FLEXCONTAINER:JSON.stringify(carousel)}});
  assert.equal(flex.card.kind,'flex');assert.equal(flex.text.split('\n')[0],'Card payment notice','A first line equal to the alt text is not repeated');
  assert.ok(flex.text.endsWith('Second page'));
  const rich=normalizeMessage({id:'rich-1',contentType:'RICH',contentMetadata:{ALT_TEXT:'Statement ready',DOWNLOAD_URL:'https://obs.invalid/private'}});
  assert.equal(rich.text,'Statement ready');assert.deepEqual(rich.card,{kind:'rich',altText:'Statement ready',textSource:'alt_text'});
  assert.doesNotMatch(JSON.stringify(rich),/invalid|private/);
});

test('a card with no readable text says so instead of looking like an empty message',()=>{
  for(const raw of [{contentType:'RICH'},{contentType:17,contentMetadata:{DOWNLOAD_URL:'https://obs.invalid/x'}},{contentType:'FLEX',contentMetadata:{FLEX_JSON:'{not json'}}]){
    const message=normalizeMessage({id:'card',...raw});
    assert.equal(message.text,'');assert.equal(message.card.textSource,'none');assert.match(message.card.unavailableReason,/not fetched/);
    assert.equal(message.unavailableReason,undefined,'The dashboard reads unavailableReason as a decryption failure');
  }
});

test('card extraction is bounded and never replaces text LINE already sent',()=>{
  let deep={type:'text',text:'too deep'};for(let n=0;n<100;n++)deep={type:'box',contents:[deep]};
  const wide={type:'box',contents:Array.from({length:1000},(_,n)=>({type:'text',text:`line ${n} ${'x'.repeat(30)}`}))};
  const many={type:'box',contents:Array.from({length:3000},(_,n)=>({type:'text',text:String(n)}))};
  assert.ok(normalizeMessage({contentType:'FLEX',contentMetadata:{FLEX_JSON:JSON.stringify(many)}}).text.split('\n').length<2000,'Node visits are capped');
  assert.equal(normalizeMessage({contentType:'FLEX',contentMetadata:{FLEX_JSON:JSON.stringify(deep)}}).text,'');
  const big=normalizeMessage({contentType:'FLEX',contentMetadata:{ALT_TEXT:'a'.repeat(9000),FLEX_JSON:JSON.stringify(wide)}});
  assert.equal(big.card.altText.length,2000);assert.equal(big.text.length,5000);assert.equal(big.card.truncated,true);
  const oversized=normalizeMessage({contentType:'FLEX',contentMetadata:{ALT_TEXT:'Alt',FLEX_JSON:'x'.repeat(100001)}});
  assert.equal(oversized.text,'Alt');
  const sent=normalizeMessage({contentType:'FLEX',text:'Text from LINE',contentMetadata:{ALT_TEXT:'Alt',FLEX_JSON:JSON.stringify(bubble)}});
  assert.equal(sent.text,'Text from LINE');assert.deepEqual(sent.card,{kind:'flex',altText:'Alt',textSource:'message'});
  assert.equal(normalizeMessage({contentType:'NONE',text:'plain'}).card,undefined);
});

test('captured card text is searchable, and the media API explains that cards have no media',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Synthetic',kind:'demo'});hub.designate(id,'demo-group',true);store.setSetting(`monitor:${id}`,true);
  hub.capture(id,'demo-group',normalizeMessage({id:'flex-archived',from:'oa',createdTime:Date.UTC(2026,9,15),contentType:'FLEX',contentMetadata:{ALT_TEXT:'刷卡消費通知',FLEX_JSON:JSON.stringify(bubble)}}));
  const found=hub.search(adminActor,{query:'Synthetic Shop'});
  assert.deepEqual(found.results.map(r=>r.message.id),['flex-archived']);assert.equal(found.results[0].message.card.kind,'flex');
  assert.deepEqual(hub.search(adminActor,{query:'刷卡'}).results.map(r=>r.message.id),['flex-archived']);
  await assert.rejects(hub.media(adminActor,id,'demo-group','flex-archived'),{status:415,code:'card_media_unsupported'});
});
