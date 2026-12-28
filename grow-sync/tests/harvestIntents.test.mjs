import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {intentScope,readIntent,prepareIntent,resumeIntent,clearResolvedIntent} from '../src/features/harvest/harvestIntents.mjs';
const memory=()=>{const m=new Map();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};};
const payloads=[{lot_id:'a',production_kg:100,harvested_area_ha:2},{lot_id:'b',production_kg:200,harvested_area_ha:3}];
test('lost post-commit response and screen remount: stable keys recover uncertain and skip confirmed items',async()=>{
  const storage=memory(),scope=intentScope({company_id:'c',id:'u'}),committed=new Map(),calls=[];
  let lose=true;
  const send=async(payload,key)=>{calls.push(key);if(!committed.has(key))committed.set(key,{id:key,...payload});
    if(payload.lot_id==='b'&&lose){lose=false;throw Error('Response lost AFTER commit');}return committed.get(key);};
  const initial=await prepareIntent(storage,scope,payloads);
  await assert.rejects(resumeIntent(storage,scope,send),/AFTER commit/);
  const saved=readIntent(storage,scope);
  assert.deepEqual(saved.items.map(i=>i.state),['confirmed','uncertain']);
  await assert.rejects(clearResolvedIntent(storage,scope),/inciertos/);
  await assert.rejects(prepareIntent(storage,scope,[{...payloads[0],production_kg:999}]),/otros datos/);
  // A new screen uses only persisted journal, not the discarded form/component state.
  await resumeIntent(storage,scope,send);
  assert.equal(committed.size,2);assert.equal(calls.filter(k=>k===initial.items[0].key).length,1);
  assert.deepEqual(calls,[initial.items[0].key,initial.items[1].key,initial.items[1].key]);
  assert(readIntent(storage,scope).items.every(i=>i.state==='confirmed'));
  await clearResolvedIntent(storage,scope);
  assert.notEqual((await prepareIntent(storage,scope,payloads)).items[0].key,initial.items[0].key);
});
test('timeout before commit retries same payload/key and never sends before durable persistence',async()=>{
  const storage=memory(),scope='test';await prepareIntent(storage,scope,[payloads[0]]);
  const key=readIntent(storage,scope).items[0].key;
  await assert.rejects(resumeIntent(storage,scope,async(p,k)=>{assert.equal(k,key);assert.equal(readIntent(storage,scope).items[0].state,'uncertain');throw Error('timeout');}));
  await resumeIntent(storage,scope,async(p,k)=>{assert.equal(k,key);assert.deepEqual(p,payloads[0]);return {id:1};});
  let calls=0;const unavailable={...storage,setItem(){throw Error('Storage full');}};
  await assert.rejects(prepareIntent(unavailable,'new',payloads));assert.equal(calls,0);
});
test('definite rejection can be replaced explicitly after remaining items are resolved',async()=>{
  const storage=memory(),scope='test';await prepareIntent(storage,scope,payloads);
  const send=async p=>{if(p.lot_id==='a')throw {response:{status:409,data:{intent_outcome:'rejected'}}};return {id:'b'};};
  await assert.rejects(resumeIntent(storage,scope,send));
  await assert.rejects(resumeIntent(storage,scope,send),/rechazado/);
  assert.deepEqual(readIntent(storage,scope).items.map(i=>i.state),['rejected','confirmed']);
  await clearResolvedIntent(storage,scope);assert.equal(readIntent(storage,scope),null);
});
test('actor/tenant scopes and closure intents never share keys or results',async()=>{
  const storage=memory(),a=intentScope({company_id:'a',id:'u'}),b=intentScope({company_id:'b',id:'u'});
  const first=await prepareIntent(storage,a,payloads),second=await prepareIntent(storage,b,payloads);
  assert.notEqual(first.items[0].key,second.items[0].key);
  const closure=a+':closure';await prepareIntent(storage,closure,[{assignmentId:'cycle',body:{reason:'measurement_difference'}}]);
  await assert.rejects(resumeIntent(storage,closure,async()=>{throw Error('lost');}));
  const key=readIntent(storage,closure).items[0].key;
  await resumeIntent(storage,closure,async(p,k)=>{assert.equal(k,key);assert.equal(p.assignmentId,'cycle');return {id:'closure',remaining_area_ha:1};});
});
test('harvest service transmits stable keys for creation and closure and refuses missing keys',async()=>{
  const calls=[];globalThis.__HARVEST_API__={post:async(...args)=>{calls.push(args);return {data:{id:'saved'}};}};
  const source=readFileSync(new URL('../src/services/harvestService.jsx',import.meta.url),'utf8').replace("import api from '../services/apiClient';",'const api=globalThis.__HARVEST_API__;');
  const service=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  await assert.rejects(service.createHarvestRecord(payloads[0]));
  await service.createHarvestRecord(payloads[0],'same');await service.createHarvestRecord(payloads[0],'same');
  await service.finalizeHarvestCycle('cycle',{reason:'measurement_difference'},'closure-key');
  assert.deepEqual(calls.map(c=>c[2].headers['Idempotency-Key']),['same','same','closure-key']);
});

test('two tabs serialize preparation, sending and clearing under the same lock',async()=>{
  const storage=memory(),scope='tabs';let queue=Promise.resolve(),sent=0;
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request(_name,fn){const run=queue.then(fn);queue=run.catch(()=>{});return run;}}});
  try{
    const [a,b]=await Promise.all([prepareIntent(storage,scope,payloads),prepareIntent(storage,scope,payloads)]);
    assert.deepEqual(a,b);
    const send=async()=>{sent++;return {id:sent};};
    await Promise.all([resumeIntent(storage,scope,send),resumeIntent(storage,scope,send)]);
    assert.equal(sent,2);
    await clearResolvedIntent(storage,scope);
    await prepareIntent(storage,scope,payloads);
    await assert.rejects(clearResolvedIntent(storage,scope),/inciertos/);
    assert.equal(readIntent(storage,scope).items.length,2);
  }finally{delete navigator.locks;}
});

test('session switch cannot submit a previous actor journal',async()=>{
  const storage=memory(),user={company_id:'a',id:'old'},scope=intentScope(user);
  await prepareIntent(storage,scope,payloads);
  globalThis.document={};globalThis.localStorage=storage;
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:(_n,fn)=>fn()}});
  storage.setItem('user',JSON.stringify({company_id:'b',id:'new'}));let sent=0;
  try{await assert.rejects(resumeIntent(storage,scope,async()=>{sent++;}),/sesión cambió/);assert.equal(sent,0);}
  finally{delete globalThis.document;delete globalThis.localStorage;delete navigator.locks;}
});

test('unstructured 409 remains uncertain; terminal server receipt allows explicit replacement',async()=>{
  const storage=memory(),scope='conflict';await prepareIntent(storage,scope,[payloads[0]]);
  await assert.rejects(resumeIntent(storage,scope,async()=>{throw {response:{status:409,data:{message:'ambiguous'}}};}));
  assert.equal(readIntent(storage,scope).items[0].state,'uncertain');
  await assert.rejects(clearResolvedIntent(storage,scope),/inciertos/);
  await assert.rejects(resumeIntent(storage,scope,async()=>{throw {response:{status:409,data:{intent_outcome:'rejected'}}};}));
  assert.equal(readIntent(storage,scope).items[0].state,'rejected');await clearResolvedIntent(storage,scope);
});
