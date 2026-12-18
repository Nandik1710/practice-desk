// P09 uses an isolated replica set and generated data. No provider calls or demo database access.
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {MongoClient,ObjectId} from 'mongodb';
import {PDFDocument} from 'pdf-lib';
import {seed,generateAccounts} from '../backend/dist/seed.js';
import {checkServices} from './smoke.mjs';

const random=()=>randomBytes(24).toString('hex');
const project='desk-eval-'+random().slice(0,12);
const origin='http://127.0.0.1:3000';
const env={...process.env,APP_ORIGIN:origin,MONGO_PORT:'0',WEB_PORT:'0',WORKER_PORT:'0',
  BETTER_AUTH_SECRET:random(),WORKER_WAKE_SECRET:random(),GEMINI_API_KEY:''};
const args=['compose','-p',project,'-f','compose.yaml'];
const compose=(...cmd)=>execFileSync('docker',[...args,...cmd],{env,encoding:'utf8',maxBuffer:16e6});
const asyncCompose=(...cmd)=>promisify(execFile)('docker',[...args,...cmd],{env,timeout:120000});
function address(service,port) {
  const endpoint=compose('port',service,port).trim();
  assert.match(endpoint,/^127\.0\.0\.1:\d+$/);
  return endpoint;
}
const users=generateAccounts();
const marker='Evidence'+random().slice(0,10);
const question='Paper '+random().slice(0,10);
const sensitive=[env.BETTER_AUTH_SECRET,env.WORKER_WAKE_SECRET,marker,question,
  ...Object.values(users).flatMap(a=>[a.email,a.password])];
let mongo,db,web;
async function login(role) {
  let cookie='';
  async function request(path,data,status=200) {
    const binary=Buffer.isBuffer(data);
    const res=await fetch(web+'/api'+path,{method:data?'POST':'GET',
      headers:{origin,cookie,'content-type':binary?'application/octet-stream':'application/json'},
      body:binary?data:JSON.stringify(data),signal:AbortSignal.timeout(15000)});
    assert.equal(res.status,status,'unexpected HTTP status on '+path.split('?')[0]);
    if(path==='/auth/login') {
      cookie=res.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
      assert.ok(cookie);
      sensitive.push(cookie,...cookie.split('; ').map(s=>s.slice(s.indexOf('=')+1)));
    }
    const body=await res.json();
    if(status>=400) assert.deepEqual(Object.keys(body),['error']);
    return body;
  }
  await request('/auth/login',users[role]);
  return request;
}

async function invoice(id) {
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Dispatch reference '+id);
  const p=pdf.addPage([600,800]);
  const draw=(s,x,y)=>p.drawText(s,{x,y,size:10});
  draw('Vendor: '+marker,36,730);
  draw('Invoice No: '+id,36,700);
  draw('Currency: USD',36,680);
  for(const [i,row] of [['Description','Rate','Quantity','Amount'],['Paper','2.25','3','6.75']].entries())
    row.forEach((v,j)=>draw(v,[36,225,350,480][j],630-24*i));
  draw('Printed total: 6.76',320,550);
  return Buffer.from(await pdf.save());
}

async function workspace(name,role) {
  const client=await db.collection('clients').findOne({name});
  const root='/firms/'+client.firmId+'/clients/'+client._id+'/documents';
  const request=await login(role);
  return {root,request,client,upload:async id=>request(root+'?filename='+id+'.pdf',await invoice(id),202)};
}
async function until(check) {
  const stop=Date.now()+150000;
  do {if(await check())return;await sleep(100);}while(Date.now()<stop);
  throw Error('Timed out waiting for publication');
}
function stats(samples) {
  const sorted=samples.slice().sort((a,b)=>a-b);
  const quantile=q=>Math.round(sorted[Math.ceil(q*sorted.length)-1]);
  return {n:samples.length,median:quantile(.5),p95:quantile(.95),max:quantile(1)};
}

async function evaluate() {
  const a=await workspace('Juniper Transit','accountant');
  const b=await workspace('Cedar Fulfilment','cedarOwner');
  const first=await a.upload('PX-381');
  const doc=a.root+'/'+first.documentId;
  await until(async()=> (await a.request(doc)).state==='Ready');
  const page=(await a.request(doc+'/inspection?page=2')).pages[0];
  assert.equal(page.fields.vendor.raw,marker);
  assert.equal(page.rows[0].cells.quantity.number,'3');
  assert.equal(page.totals.difference,'0.01');
  const ask=async(user,documentId,external=true)=>{
    const start=performance.now();
    const result=await user.request(user.root+'/chat',{question,documentId,external});
    const ms=performance.now()-start;
    const answer=result.messages[1];
    assert.equal(answer.mode,external?'unavailable':'extracts');
    assert.ok(answer.citations.some(c=>c.documentId===documentId && c.pageNo===2 && c.anchor.quote.includes('Paper')));
    assert.ok(answer.citations.every(c=>c.documentId===documentId));
    return {ms,answer};
  };
  assert.equal((await ask(a,first.documentId)).answer.cache,'miss');
  const warm=await ask(a,first.documentId);
  assert.equal(warm.answer.cache,'hit');
  const cite=warm.answer.citations[0];
  const history=a.root+'/chat?documentId='+first.documentId;
  assert.equal((await a.request(history)).history.length,4);
  const urls=[doc,doc+'/original',doc+'/inspection',doc+'/inspection?export=json',history,
    a.root+'/search?q=Paper',a.root+'/'+cite.documentId+'/inspection?page='+cite.pageNo];
  for(const denied of [await login('unassigned'),b.request]) {
    for(const path of urls) await denied(path,undefined,404);
    await denied(a.root+'/chat',{question,documentId:first.documentId,external:true},404);
  }
  console.log('T33 two independent sessions denied on all 16 replays after authorised cache hit');

  const [valid,,during]=await Promise.all([b.upload('DX-892'),
    b.request(b.root+'?filename=damaged.pdf',Buffer.from('%PDF-1.7\nbroken'),422),
    ask(a,first.documentId)]);
  assert.equal(during.answer.cache,'hit');
  await until(async()=> (await b.request(b.root+'/'+valid.documentId)).state==='Ready');
  assert.equal((await b.request(b.root)).documents.length,1);
  await ask(b,valid.documentId);
  await ask(a,first.documentId);
  console.log('T34 concurrent 202 and 422, other firm queried its cached evidence and both originals remained scoped');

  // Cold start at a deterministic stage boundary. One short-lived consumer stages
  // one document per firm. The restarted service must use its completed checkpoints.
  compose('stop','worker');
  const batch=[];
  for(let i=0;i<3;i++) batch.push(...await Promise.all([a.upload('PX-'+(501+i)),b.upload('DX-'+(601+i))]));
  const match={_id:{$in:batch.map(d=>new ObjectId(d.jobId))}};
  const jobs=db.collection('jobs');
  assert.equal(await jobs.countDocuments({...match,status:'Queued'}),6);
  const started=new Map(),completed=new Map(),queries=[];
  let maxAge=0,peak=0,running=true;
  const monitor=(async()=>{
    while(running) {
      const rows=await jobs.find(match).toArray();
      const now=Date.now();
      peak=Math.max(peak,rows.filter(j=>j.status==='Queued').length);
      for(const j of rows) {
        const id=String(j._id);
        if(j.status==='Queued' && j.stage==='extraction') maxAge=Math.max(maxAge,now-j.createdAt);
        if(j.status==='Processing' || j.stage==='indexing') {
          if(!started.has(id))started.set(id,now);
        }
        if(j.status==='Ready' && !completed.has(id))completed.set(id,now);
      }
      await sleep(100);
    }
  })();
  try {
    await asyncCompose('run','--rm','--no-deps','-T','worker','python','-c',[
      'import os,pymongo','from consumer import Consumer','from indexing import process',
      'w=Consumer(pymongo.MongoClient(os.environ["MONGODB_URI"]).get_default_database(),process)',
      'assert w.once() and w.once()'].join('\n'));
    const staged=await jobs.find({...match,stage:'indexing'}).toArray();
    assert.equal(staged.length,2);
    assert.equal(new Set(staged.map(j=>String(j.firmId))).size,2);
    assert.ok(staged.every(j=>j.checkpoints.extraction===2));
    const stagedPages=await db.collection('pages').find({documentId:{$in:staged.map(j=>j.documentId)}}).toArray();
    assert.equal(stagedPages.length,4);
    await asyncCompose('start','worker');
    for(let i=0;i<12;i++) {
      const pair=await Promise.all([ask(a,first.documentId),ask(b,valid.documentId)]);
      queries.push(...pair.map(x=>x.ms));
      await sleep(150);
    }
    await until(async()=>completed.size===6);
    const rows=await jobs.find(match).toArray();
    assert.ok(rows.every(j=>j.checkpoints.extraction===2 && j.checkpoints.indexing===2 && j.status==='Ready'));
    assert.equal(await db.collection('pages').countDocuments({_id:{$in:stagedPages.map(p=>p._id)}}),4);
    for(const side of [a,b]) {
      assert.equal(await db.collection('workspaceIndexes').findOne({clientId:side.client._id}).then(x=>x.version),4);
      assert.equal((await side.request(side.root+'/search?q=Paper')).results.length,4);
    }
    console.log('T35 both firms published, checkpoints retained. Milliseconds',JSON.stringify({
      peakQueued:peak,oldestQueued:maxAge,queue:stats(rows.map(j=>started.get(String(j._id))-j.createdAt)),
      firstClaimToReady:stats(rows.map(j=>completed.get(String(j._id))-started.get(String(j._id)))),
      createdToReady:stats(rows.map(j=>completed.get(String(j._id))-j.createdAt)),
      chat:stats(queries)}));
  } finally {running=false;await monitor;}
}

try {
  compose('up','-d','--build','--wait','--wait-timeout','150');
  web='http://'+address('web','3000');
  await checkServices(web,'http://'+address('worker','8000'));
  mongo=new MongoClient('mongodb://'+address('mongo','27017')+'/practice_desk?replicaSet=rs0&directConnection=true');
  db=mongo.db();
  await seed(mongo,env.BETTER_AUTH_SECRET,users);
  await evaluate();
  const logs=compose('logs','--no-color','web','worker','mongo');
  assert.ok(logs.includes('Practice Desk listening') && logs.includes('Application startup complete'));
  assert.ok(!sensitive.some(s=>s.length>7 && logs.includes(s)),'Sensitive value found in service logs');
  console.log('T36 service logs contained no matching synthetic prompt, document marker, accounts, cookies or secrets');
} finally {
  await mongo?.close();
  compose('down','--volumes');
}
