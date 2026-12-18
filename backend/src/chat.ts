import express from 'express';
import {rateLimit} from 'express-rate-limit';
import {MongoClient,ObjectId} from 'mongodb';
import {z} from 'zod';
import {HttpError,membership,objectId,resolveClient} from './workspaces.js';
import {digest,ready,retrieve,type Scope} from './evidence.js';
import {answer,callLimit,references} from './answer.js';

const filter=z.strictObject({documentId:z.string().optional()});
const ask=filter.extend({question:z.string().trim().min(1).max(700),external:z.boolean().default(false)});
function thread(scope:Scope,userId:string,filter?:string) {
  const documentId=filter?objectId(filter):null;
  const _id=new ObjectId(digest([scope.firmId,scope.clientId,userId,documentId]).slice(0,24));
  return {...scope,_id,userId,documentId};
}

export function chatRoutes(mongo:MongoClient) {
  const db=mongo.db();
  const router=express.Router();
  const messages=db.collection('messages');
  const conversations=db.collection('conversations');
  const version=async (scope:Scope)=>{
    const row=await db.collection('workspaceIndexes').findOne(scope);
    if(!row) throw new HttpError(404,'Workspace unavailable.');
    return row.version as number;
  };
  router.get('/',async(req,res)=>{
    const scope:Scope=res.locals.scope;
    const t=thread(scope,res.locals.user.id,filter.parse(req.query).documentId);
    const sources=await ready(db,scope);
    if(t.documentId && !sources.some(s=>s.documentId.equals(t.documentId!))) throw new HttpError(404,'Document unavailable.');
    const history=await conversations.findOne(t) ? await messages.find({...scope,userId:t.userId,conversationId:t._id},
      {projection:{body:1,role:1,citations:1,cache:1,mode:1,createdAt:1,version:1}})
      .sort({_id:-1}).limit(40).toArray():[];
    res.json({sources,history:history.reverse(),limit:callLimit(),enabled:!!process.env.GEMINI_API_KEY && callLimit()>0});
  });
  router.post('/',rateLimit({windowMs:60000,limit:30,keyGenerator:(_req,res)=>res.locals.user.id,
    message:{error:'Too many questions. Please wait a minute.'}}),async(req,res)=>{
    const {documentId,question,external}=ask.parse(req.body);
    const scope:Scope=res.locals.scope;
    const t=thread(scope,res.locals.user.id,documentId);
    const match={...scope,userId:t.userId,conversationId:t._id};
    const prior=await messages.findOne({...match,role:'user'},{sort:{_id:-1}});
    const follow=/^(and |what about |how about |why |which one)|\b(it|its|their|those|them|that supplier|that shipment)\b/i.test(question);
    const context=prior && follow && prior.body!==question && (!external || prior.external===true) ? prior.body : '';
    const model=process.env.GEMINI_MODEL||'gemini-3.5-flash-lite';
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    const checkAccess=async()=>resolveClient(db,await membership(db,scope.firmId,t.userId),scope.clientId);
    for(let attempt=0;attempt<2;attempt++) {
      const v=await version(scope);
      const sources=await ready(db,scope,t.documentId??undefined);
      if(t.documentId && !sources.length) throw new HttpError(404,'Document unavailable.');
      let evidence;
      try {
        evidence=await retrieve(mongo,scope,sources,v,t.userId,t.documentId??undefined,question,context,
          external?model:'local');
      } catch {
        throw new HttpError(503,'Evidence search failed. Retry the question.');
      }
      if(controller.signal.aborted) return;
      if(await version(scope)!==v) continue;
      await checkAccess();
      const response=await answer(question,context,references(evidence.chunks,sources),model,external,controller.signal);
      if(controller.signal.aborted) return;
      await checkAccess();
      const createdAt=new Date();
      const user={...match,_id:new ObjectId(),role:'user',body:question,external,citations:[],createdAt,version:v};
      const assistant={...match,_id:new ObjectId(),role:'assistant',...response,cache:evidence.cache,createdAt,version:v};
      const committed=await mongo.withSession(session=>session.withTransaction(async()=>{
        if(!await db.collection('workspaceIndexes').findOne({...scope,version:v},{session})) return false;
        await conversations.updateOne(t,{$set:{updatedAt:createdAt}},{session,upsert:true});
        await messages.insertMany([user,assistant],{session});
        return true;
      }));
      if(!committed) continue;
      res.json({messages:[user,assistant]});
      return;
    }
    throw new HttpError(409,'Documents changed while answering. Ask again.');
  });
  return router;
}
