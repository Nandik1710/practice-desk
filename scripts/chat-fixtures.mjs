// Run only against a disposable desk_chat_ database. No demo account is used.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {MongoClient} from 'mongodb';
import {createApp} from '../backend/dist/app.js';
import {createApi} from '../backend/dist/api.js';
import {seed,generateAccounts} from '../backend/dist/seed.js';
import assert from 'node:assert/strict';

export async function setup() {
  const name = 'desk_chat_'+randomBytes(12).toString('hex');
  const mongo = new MongoClient('mongodb://127.0.0.1:27180/'+name+'?replicaSet=rs0&directConnection=true');
  const secret = randomBytes(32).toString('hex');
  const accounts = generateAccounts();
  const db = mongo.db();
  await seed(mongo,secret,accounts);
  let api;
  const server = createApp(async()=>true,(req,res,next)=>api(req,res,next)).listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  api=createApi(mongo,secret,origin);
  function session() {
    let cookie='';
    return async function request(path,data,status=200) {
      const binary=Buffer.isBuffer(data);
      const res=await fetch(origin+'/api'+path,{method:data?'POST':'GET',
        headers:{cookie,origin,'content-type':binary?'application/octet-stream':'application/json'},
        body:binary?data:JSON.stringify(data)});
      if(path==='/auth/login') cookie=res.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
      assert.equal(res.status,status,path+' '+res.status);
      return res.json();
    };
  }
  async function login(role) {
    const request=session();
    await request('/auth/login',accounts[role]);
    return request;
  }
  async function drain() {
    assert.match(name,/^desk_chat_[a-f0-9]{24}$/);
    const child=spawn('docker',['compose','exec','-T','worker','python','-',name],
      {stdio:['pipe','inherit','inherit'],windowsHide:true});
    const done=once(child,'exit');
    child.stdin.end('import os,sys,pymongo\nfrom consumer import Consumer\nfrom indexing import process\ndb=pymongo.MongoClient(os.environ["MONGODB_URI"])[sys.argv[1]]\nw=Consumer(db,process)\nwhile w.once(): pass\n');
    assert.equal((await done)[0],0);
  }
  async function close() {
    server.close();
    await db.dropDatabase();
    await mongo.close();
  }
  return {db,origin,accounts,login,drain,close};
}

export async function prepare(ctx) {
  const {db,login,drain}=ctx;
  const sources=[
    ['Juniper Transit','accountant',['01_Juniper_Transit','01_steel_tax_invoice.pdf','02_timber_handwritten_scan.pdf','03_safety_footwear_invoice.pdf']],
    ['Meridian Venue Works','accountant',['02_Meridian_Venue_Works','01_steel_distributor_invoice.pdf','03_manufacturer_registration_scan.pdf']],
    ['Cedar Fulfilment','cedarOwner',['03_Cedar_Fulfilment','01_cold_chain_service_notice.pdf','02_vendor_agreement_24_pages.pdf']]
  ];
  const clients=[];
  for(const [name,role,[folder,...files]] of sources) {
    const client=await db.collection('clients').findOne({name});
    const path='/firms/'+client.firmId+'/clients/'+client._id+'/documents';
    const request=await login(role);
    const ids=[];
    for(const file of files) {
      const data=readFileSync(join(process.env.DESK_FIXTURES,folder,file));
      const vision=process.env.DESK_LIVE_VISION==='1' && file.includes('scan');
      const result=await request(path+'?filename='+file+(vision?'&vision=synthetic':''),data,202);
      ids.push(result.documentId);
    }
    clients.push({request,path,ids,scope:{firmId:client.firmId,clientId:client._id}});
  }
  await drain();
  for(const d of await db.collection('documents').find().toArray()) {
    console.log(d.filename,d.state,d.errorCode);
    assert.equal(d.state,'Ready');
  }
  return clients;
}
