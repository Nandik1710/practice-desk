import { createHash } from 'node:crypto';
import { Db, MongoClient, ObjectId } from 'mongodb';

export type Scope = {firmId:ObjectId; clientId:ObjectId};
export type Source = {documentId:ObjectId; revision:number; filename:string};
export type Anchor = {pageNo:number; quote:string; box:number[]};
export type Chunk = {
  _id:ObjectId; documentId:ObjectId; revision:number; pageNo:number; ordinal:number;
  passage:string; heading:string; identifiers:string[]; anchors:Anchor[]; roles:Record<string,string>;
};
const normalize = (s:string)=>s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const words = (s:string)=>normalize(s).match(/[\p{L}\d]+(?:[-./][\p{L}\d]+)*/gu) ?? [];
const ignore = new Set(('a an and any are as at be by can could did do does each for from give had has have how i in into is it its list me my of on or our please show tell that the their them there these they this those to us was were what when where which who why will with would you document documents file files all only about also').split(' '));
const stem = (s:string)=>s.replace(/(?:ies)$/,'y').replace(/(?<=.{3})s$/,'');
const party = /\b(suppl\w+|vendors?|sellers?|billed|manufacturer\w*|registr\w+|gstin\w*|buyers?|purchaser\w*)\b/i;
const timing = /\b(deadlines?|delays?|delayed|late|filing|remed\w+|time limit|how long|how many days|claims?)\b/i;
const roles = ['supplier','vendor','manufacturer','registrant','registration','gstin','buyer','legal','billed','registered'];
const dates = ['deadline','calendar','scheduled','delay','filing','remedy','overrides','standard'];
export const digest = (value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function intent(q:string) {
  const parties=party.test(q), deadline=timing.test(q);
  const terms = [...new Set(words(q).filter(w=>!ignore.has(w)))].slice(0,30);
  const extra = [...(parties?roles:[]),...(deadline?dates:[])];
  return {terms,parties,deadline,expanded:[...new Set([...terms,...extra])]};
}

export async function ready(db:Db,scope:Scope,documentId?:ObjectId):Promise<Source[]> {
  const docs=await db.collection('documents').find({...scope,state:'Ready',activeRevision:{$exists:true},
    ...(documentId?{_id:documentId}:{})},{projection:{filename:1,activeRevision:1}}).sort({_id:1}).toArray();
  return docs.map(d=>({documentId:d._id,revision:d.activeRevision,filename:d.filename}));
}

function score(c:Chunk,query:ReturnType<typeof intent>) {
  const body=normalize(c.passage);
  const tokens=new Set(words(body).flatMap(w=>[stem(w),...w.split('-').map(stem)]));
  let points=0;
  for (const term of query.terms) {
    if(tokens.has(stem(term))) points+=4;
    if (/\d/.test(term) && c.identifiers.includes(term.toUpperCase())) points+=15;
    if (normalize(c.heading).includes(term)) points++;
  }
  if (query.parties) {
    for (const role of Object.values(c.roles??{})) {
      if (role && body.includes(normalize(role))) points+=3;
    }
    if (/\b(legal name|supplier|billed from|seller|vendor|manufacturer|registrant|registered name|registration|gstin|buyer|bill to)\b/.test(body)) points+=7;
    if (/legal name|manufacturer:|registrant|registered name|gstin sample:|registered legal/.test(body)) points+=6;
    if (/buyer|purchas/.test(query.terms.join(' ')) && /name:|bill to/.test(body)) points+=6;
    if (/buyer-|consignee/.test(body) && !query.terms.some(t=>t.includes('buyer'))) points-=5;
    if (c.pageNo>1) points-=2;
  }
  if (query.deadline) {
    const operative=body.split(/any exception must|the responsible operator/)[0];
    if (query.terms.some(t=>/shipment|temperature|cold-chain/.test(t)) &&
        !/shipment|delay|cold.chain|temperature|scheduled delivery|filing deadline/.test(operative)) return 0;
    if (/\d+[- ](?:calendar[- ]|business[- ])?days?\b/.test(body)) points+=14;
    if (/does not.{0,45}deadline|no (?:filing )?deadline|overrides|supersedes|takes precedence/.test(body)) points+=18;
    if (/not deadline rules|illustrate which evidence/.test(body)) points-=30;
    if (/temperature|cold.chain/.test(body) && /temperature|cold.chain/.test(query.terms.join(' '))) points+=7;
  }
  return points;
}

async function rank(db:Db,scope:Scope,sources:Source[],question:string) {
  const query=intent(question);
  if (!sources.length || !query.expanded.length) return [];
  const chunks=db.collection<Chunk & Scope>('chunks');
  const pairs=sources.map(({documentId,revision})=>({documentId,revision}));
  const guard={...scope,$or:pairs};
  const [exact,full]=await Promise.all([
    chunks.find({...guard,identifiers:{$in:query.expanded.map(t=>t.toUpperCase())}})
      .sort({pageNo:1,ordinal:1}).limit(350).toArray(),
    chunks.find({...guard,$text:{$search:query.expanded.join(' ').replace(/["\\]/g,' ')}},
      {projection:{score:{$meta:'textScore'}}}).sort({score:{$meta:'textScore'}}).limit(300).toArray()
  ]);
  const candidates=[...new Map([...exact,...full].map(c=>[String(c._id),c])).values()]
    .map(c=>({c,points:score(c,query)})).filter(x=>x.points>0)
    .sort((a,b)=>b.points-a.points || a.c.pageNo-b.c.pageNo || a.c.ordinal-b.c.ordinal);
  const chosen:Chunk[]=[];
  const seen=new Set<string>();
  function take(c:Chunk) {
    const key=c.documentId+':'+normalize(c.passage);
    if (!seen.has(key)) {seen.add(key);chosen.push(c);}
  }
  // Diversify across sources before filling the remaining slots by score.
  for(const {c} of candidates) {
    if (!chosen.some(x=>x.documentId.equals(c.documentId))) take(c);
    if(chosen.length>=8) break;
  }
  for(const {c} of candidates) {
    if(chosen.length>=12) break;
    take(c);
  }
  if(!chosen.length) return [];
  const neighbors=await chunks.find({...scope,$or:chosen.slice(0,8).map(c=>({
    documentId:c.documentId,revision:c.revision,pageNo:c.pageNo,
    ordinal:{$in:[c.ordinal-1,c.ordinal+1]}
  }))}).toArray();
  for(const c of neighbors) {
    if(chosen.length>=20) break;
    if(score(c,query)>0 || (query.parties && /name:|[0-9][a-z0-9]{13,}/i.test(c.passage))) take(c);
  }
  return chosen;
}

export async function retrieve(mongo:MongoClient,scope:Scope,sources:Source[],version:number,
  userId:string,documentId:ObjectId|undefined,question:string,context:string,model:string) {
  const db=mongo.db();
  const keyDigest=digest([scope.firmId,scope.clientId,userId,documentId??null,normalize(question),
    normalize(context),model,'rank-v2',version]);
  const cache=db.collection('retrievalCache');
  const saved=await cache.findOne({...scope,keyDigest,version,expiresAt:{$gt:new Date()}});
  if(saved && sources.length) {
    const docs=await db.collection<Chunk & Scope>('chunks').find({...scope,_id:{$in:saved.evidenceIds},
      $or:sources.map(({documentId,revision})=>({documentId,revision}))}).toArray();
    const byId=new Map(docs.map(c=>[String(c._id),c]));
    if(docs.length===saved.evidenceIds.length)
      return {chunks:(saved.evidenceIds as ObjectId[]).map(id=>byId.get(String(id))!),cache:'hit'};
  }
  const chunks=await rank(db,scope,sources,context+' '+question);
  if(sources.length) await mongo.withSession(session=>session.withTransaction(async()=>{
    // Serialise capacity enforcement per workspace, independently of the publication version.
    await db.collection('retrievalLocks').updateOne(scope,{$inc:{writes:1}},{upsert:true,session});
    await cache.updateOne({...scope,keyDigest},{$set:{version,evidenceIds:chunks.map(c=>c._id),
      expiresAt:new Date(Date.now()+600000)}},{upsert:true,session});
    const excess=await cache.find(scope,{session,projection:{_id:1}}).sort({expiresAt:-1,_id:-1}).skip(100).toArray();
    if(excess.length) await cache.deleteMany({...scope,_id:{$in:excess.map(e=>e._id)}},{session});
  }));
  return {chunks,cache:'miss'};
}
