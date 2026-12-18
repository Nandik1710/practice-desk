import {ObjectId} from 'mongodb';
import assert from 'node:assert/strict';
import {setup,prepare} from './chat-fixtures.mjs';
import {retrieve,ready} from '../backend/dist/evidence.js';
import {validate} from '../backend/dist/answer.js';

const ctx=await setup();
const {db,login}=ctx;
const live=process.env.DESK_LIVE_CHAT==='1';

try {
  const [j,m,c]=await prepare(ctx);
  let sequence=0;
  const ask=async(client,question,documentId,external=live)=>{
    const {messages}=await client.request(client.path+'/chat',{question,documentId,external});
    const a=messages[1];
    console.log('Question',++sequence,a.cache,a.mode,a.tokens??0,'tokens',a.citations.length,'citations');
    for(const cite of a.citations) {
      const chunk=await db.collection('chunks').findOne({...client.scope,_id:new ObjectId(cite.chunkId),revision: cite.revision});
      assert.ok(chunk.passage.includes(cite.anchor.quote));
      const page=(await client.request(client.path+'/'+cite.documentId+'/inspection?page='+cite.pageNo)).pages[0];
      assert.ok(page.transcription.includes(cite.anchor.quote));
    }
    return a;
  };
  const supplier='Who supplied the steel, timber and safety footwear? Include the timber supplier GSTIN.';
  const ja=await ask(j,supplier);
  const ma=await ask(m,'Who billed the steel and who manufactured it? Which GSTIN belongs to the manufacturer registration?');
  const q='What is the remedy request deadline for a delayed temperature-controlled shipment? Compare the standard rule and incident notice.';
  const ca=await ask(c,q);
  const notice=c.ids[0];
  const only=await ask(c,'Does the incident notice state the filing deadline?',notice);
  const absent=await ask(c,'Who is the astronaut on the lunar expedition?',notice);
  const combined=a=>a.body+' '+a.citations.map(x=>x.anchor.quote).join(' ');
  for(const name of ['Northforge','Cedarline','Dockstep','05DEMOX0205T1ZX']) assert.ok(combined(ja).includes(name),name);
  for(const name of ['Rivetlane','Arcbeam','05DEMOX0105A1ZX']) assert.ok(combined(ma).includes(name),name);
  assert.ok(new Set(ma.citations.map(x=>x.documentId)).size>=2);
  assert.ok(ca.citations.some(x=>x.pageNo===13 && x.heading.includes('13.2')));
  assert.ok(/14\s+calendar days/i.test(combined(ca)),'Missing specific deadline');
  assert.ok(/scheduled delivery/i.test(combined(ca)),'Missing deadline basis');
  assert.ok(/30[- ]calendar/i.test(combined(ca)),'Missing standard rule');
  assert.ok(ca.citations.some(x=>x.documentId===notice));
  assert.ok(only.citations.length && only.citations.every(x=>x.documentId===notice));
  assert.ok(/does not|no deadline|not state/i.test(combined(only)),'Notice did not establish absence of deadline');
  assert.equal(absent.citations.length,0);
  assert.equal(absent.mode,'unsupported');
  console.log('T29–31 passed');

  const test='temperature-controlled shipment deadline';
  const a=await ask(c,test,undefined,false);
  assert.equal(a.cache,'miss');
  assert.equal((await ask(c,test,undefined,false)).cache,'hit');
  assert.equal((await ask(c,test,notice,false)).cache,'miss');
  const cache=db.collection('retrievalCache');
  await cache.updateMany(c.scope,{$set:{expiresAt:new Date(0)}});
  assert.equal((await ask(c,test,undefined,false)).cache,'miss');
  const sources=await ready(db,c.scope);
  const v=(await db.collection('workspaceIndexes').findOne(c.scope)).version;
  const get=(model,i)=>retrieve(ctx.db.client,c.scope,sources,v,'test',undefined,test+i,'',model);
  assert.equal((await get('a',1)).cache,'miss');
  assert.equal((await get('a',1)).cache,'hit');
  assert.equal((await get('b',1)).cache,'miss');
  const changed=await retrieve(db.client,c.scope,sources,v,'test',undefined,test+1,'previous clause','a');
  assert.equal(changed.cache,'miss');
  for(let i=2;i<105;i++) await get('b',i);
  assert.equal(await cache.countDocuments(c.scope),100);
  const accountant=await login('accountant');
  const prior=await accountant(j.path+'/chat');
  assert.equal(prior.history.length,2);
  const member=await db.collection('memberships').findOne({firmId:j.scope.firmId,role:'accountant',
    assignedClientIds:j.scope.clientId});
  await db.collection('memberships').updateOne({_id:member._id},{$set:{assignedClientIds:[]}});
  await accountant(j.path+'/chat',{question:supplier},404);
  await accountant(j.path+'/chat',undefined,404);
  const other=await login('unassigned');
  await other(j.path+'/chat',undefined,404);
  const client=await login('client');
  assert.equal((await client(j.path+'/chat')).history.length,0);
  await j.request(j.path+'/chat',{question:test,documentId:notice},404);
  assert.throws(()=>validate({claims:[{text:'unsafe',id:'E9',quote:'fake'}]},[]));
  assert.throws(()=>validate({claims:[{text:'unsafe',id:'E1',quote:'fake'}]},[{id:'E1',passage:'actual'}]));
  console.log('T32 expiry, model, filter, capacity and access checks passed');
} finally {await ctx.close();}
