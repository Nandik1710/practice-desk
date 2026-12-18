import { createHash } from 'node:crypto';
import express from 'express';
import { Binary, MongoClient, MongoServerError, ObjectId } from 'mongodb';
import { HttpError, manager, objectId, resolveClient, type Membership } from './workspaces.js';
import { filenameOf, limits, validateFile } from './validate-file.js';
import { pageSchema } from './page.js';
import { chatRoutes } from './chat.js';

interface Scope { firmId: ObjectId; clientId: ObjectId }
interface DocumentRow extends Scope {
  _id: ObjectId;
  filename: string;
  size: number;
  mime: string;
  sha256: string;
  jobId: ObjectId;
  uploadedBy: string;
  createdAt: Date;
  state: 'Queued' | 'Processing' | 'Ready' | 'Failed';
  stage?: 'extraction' | 'indexing';
  errorCode?: string | null;
  review?: {methods:string[]; warnings:number; fallback:boolean; printed?:string; calculated?:string; difference?:string};
  needsOcr?: boolean;
  activeRevision?: number;
  pageCount?: number;
}

function summary(row: DocumentRow) {
  const { _id, jobId, filename, size, mime, createdAt, state } = row;
  const stage = row.stage ?? 'extraction';
  const failure = state !== 'Failed' ? undefined : row.errorCode === 'invalid'
    ? 'The original could not be read. Check the file before retrying.'
    : row.errorCode === 'unreadable' ? 'OCR could not read a required page. Try a clearer scan or enable vision for synthetic files.'
    : row.errorCode === 'interrupted' ? 'Processing was interrupted repeatedly.'
    : 'Automatic retries have been exhausted.';
  return { documentId: _id, jobId, filename, size, mime, createdAt, state, stage, failure,
    review: stage === 'indexing' ? row.review : undefined, needsOcr: row.needsOcr === true };
}

const missing = () => new HttpError(404, 'Document not found.');

export function documentRoutes(mongo: MongoClient, budgetMiB: number, wake: () => void) {
  const db = mongo.db();
  const documents = db.collection<DocumentRow>('documents');
  const originals = db.collection<Scope & {documentId: ObjectId; content: Binary}>('originals');
  const budget = db.collection<{_id: string; reservedBytes: number}>('storageBudget');
  const router = express.Router({mergeParams: true});
  let receiving = 0;

  router.use(async (req, res, next) => {
    const actor: Membership = res.locals.member;
    const clientId = objectId(req.params.clientId as string);
    const client = await resolveClient(db, actor, clientId);
    res.locals.scope = {firmId: actor.firmId, clientId};
    res.locals.client = client;
    next();
  });

  router.use('/chat',chatRoutes(mongo));
  router.get('/', async (req, res) => {
    const scope: Scope = res.locals.scope;
    const before = req.query.before;
    if (before !== undefined && typeof before !== 'string') throw new HttpError(400, 'Invalid cursor.');
    const rows = await documents.find({
      ...scope, ...(before === undefined ? {} : {_id: {$lt: objectId(before)}}),
    }).sort({_id:-1}).limit(51).toArray();
    if (rows.some(r => r.state === 'Queued' || r.state === 'Processing')) wake();
    res.json({
      documents: rows.slice(0, 50).map(summary),
      next: rows.length > 50 ? rows[49]._id : null,
      pdfCount: res.locals.client.pdfCount,
      limits: {...limits, budgetMiB},
    });
  });

  router.get('/search', async (req, res) => {
    const scope: Scope = res.locals.scope;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 160) throw new HttpError(400, 'Enter up to 160 characters.');
    const ready = await documents.find({...scope,state:'Ready',activeRevision:{$exists:true}},
      {projection:{_id:1,activeRevision:1,filename:1}}).toArray();
    if (!ready.length) return res.json({results:[]});
    const names = new Map(ready.map(d=>[String(d._id),d.filename]));
    const guard = {...scope,$or:ready.map(d=>({documentId:d._id,revision:d.activeRevision}))};
    const chunks = db.collection('chunks');
    const exact = await chunks.find({...guard, identifiers:q.toUpperCase()}).sort({pageNo:1,ordinal:1}).limit(30).toArray();
    const ranked = exact.length ? exact : await chunks.find({...guard,$text:{$search:q}},
      {projection:{score:{$meta:'textScore'}}}).sort({score:{$meta:'textScore'}}).limit(30).toArray();
    res.json({results:ranked.map(({documentId,pageNo,passage,anchors,heading,revision})=>({
      documentId,pageNo,filename:names.get(String(documentId)),passage,anchors,heading,revision
    }))});
  });

  router.get('/:documentId/inspection', async (req, res) => {
    const scope: Scope = res.locals.scope;
    const documentId = objectId(req.params.documentId);
    const row = await documents.findOne({...scope,_id:documentId,state:'Ready'});
    if (!row?.activeRevision || !row.pageCount) throw missing();
    const exporting = req.query.export === 'json';
    const canExport = res.locals.member.role !== 'client';
    if (exporting && !canExport) throw new HttpError(403,'Export requires staff access.');
    const pageNo = Number(req.query.page ?? 1);
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > row.pageCount) throw missing();
    const revision = row.activeRevision;
    const records = await db.collection('pages').find({...scope,documentId,revision,...(exporting?{}:{pageNo})},
      {projection:{_id:0,firmId:0,clientId:0,revision:0}}).sort({pageNo:1}).toArray();
    if (records.length !== (exporting ? row.pageCount : 1)) throw missing();
    const pages = records.map(r=>pageSchema.parse({...r,documentId:String(documentId)}));
    res.set('Cache-Control','private, no-store');
    if (exporting) res.attachment('inspection-'+documentId+'.json');
    res.json({documentId,filename:row.filename,mime:row.mime,revision,pageCount:row.pageCount,canExport,pages});
  });

  router.get('/:documentId', async (req, res) => {
    const row = await documents.findOne({...res.locals.scope, _id: objectId(req.params.documentId)});
    if (!row) throw missing();
    if (row.state === 'Queued' || row.state === 'Processing') wake();
    res.json(summary(row));
  });

  router.post('/:documentId/retry', async (req, res) => {
    const scope: Scope = res.locals.scope;
    const documentId = objectId(req.params.documentId);
    const result = await mongo.withSession(session => session.withTransaction(async () => {
      const row = await documents.findOne({...scope, _id: documentId}, {session});
      if (!row) throw missing();
      if (row.state !== 'Failed') throw new HttpError(409, 'Only failed documents can be retried.');
      const job = await db.collection('jobs').findOneAndUpdate({
        ...scope, _id: row.jobId, documentId, status:'Failed',
        $or: [{lastRetryAt: {$exists:false}}, {lastRetryAt: {$lte: new Date(Date.now()-60_000)}}],
      }, {
        $set: {status:'Queued', attempts:0, visionAllowed:req.body?.visionAllowed === true, nextRunAt:new Date(), lastRetryAt:new Date()},
        $unset: {errorCode:'', token:'', leaseUntil:''},
      }, {session, returnDocument:'after'});
      if (!job) throw new HttpError(409, 'Wait one minute between retries and refresh the library.');
      const updated = await documents.findOneAndUpdate({...scope, _id:documentId, state:'Failed'},
        {$set: {state:'Queued', stage:job.stage}, $unset: {errorCode:''}},
        {session, returnDocument:'after'});
      if (!updated) throw missing();
      return summary(updated);
    }));
    wake();
    res.status(202).json(result);
  });

  router.get('/:documentId/original', async (req, res) => {
    const scope: Scope = res.locals.scope;
    const documentId = objectId(req.params.documentId);
    const row = await documents.findOne({...scope, _id: documentId});
    if (!row) throw missing();
    const original = await originals.findOne({...scope, documentId});
    if (!original) throw missing();
    res.attachment(row.filename).set({
      'Content-Type': row.mime, 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    }).send(Buffer.from(original.content.value()));
  });

  async function admit(scope: Scope, userId: string, filename: string, bytes: Buffer, visionAllowed: boolean) {
    const mime = await validateFile(bytes, filename);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = {...scope, sha256};
    const row: DocumentRow = {
      ...key, _id: new ObjectId(), filename, mime, size: bytes.length, jobId: new ObjectId(),
      uploadedBy: userId, state: 'Queued', createdAt: new Date(),
    };
    const { firmId, clientId } = scope;
    const duplicate = (existing: DocumentRow) => ({...summary(existing), duplicate: true});
    try {
      return await mongo.withSession(session => session.withTransaction(async () => {
        // A slow upload can outlast an assignment. Recheck at admission.
        const actor = await db.collection<Membership>('memberships').findOne(
          {firmId, userId, active:true}, {session});
        if (!actor || (!manager(actor) && !actor.assignedClientIds.some(id => id.equals(clientId)))) {
          throw new HttpError(404, 'Workspace not found.');
        }
        const existing = await documents.findOne(key, {session});
        if (existing) return duplicate(existing);

        const isPdf = mime === 'application/pdf';
        const client = await db.collection('clients').updateOne({
          _id: clientId, firmId, ...(isPdf ? {pdfCount: {$lt: limits.pdfCount}} : {}),
        }, {$inc:{pdfCount: isPdf ? 1 : 0}}, {session});
        if (!client.matchedCount) {
          if (isPdf) throw new HttpError(409, 'This workspace already has 50 PDFs.');
          throw new HttpError(404, 'Workspace not found.');
        }
        const reserved = await budget.updateOne(
          {_id:'originals', reservedBytes: {$lte: budgetMiB * 1024 * 1024 - bytes.length}},
          {$inc: {reservedBytes: bytes.length}}, {session});
        if (!reserved.matchedCount) throw new HttpError(409, 'The shared demo storage budget is full.');

        await documents.insertOne(row, {session});
        await originals.insertOne({...scope, documentId: row._id, content: new Binary(bytes)}, {session});
        await db.collection('jobs').insertOne({
          ...scope, visionAllowed, _id: row.jobId, documentId: row._id, revision: 1, stage: 'extraction',
          status: 'Queued', attempts: 0, nextRunAt: row.createdAt, createdAt: row.createdAt,
        }, {session});
        return {...summary(row), duplicate: false};
      }, {readConcern: {level:'snapshot'}, writeConcern: {w:'majority'}}));
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        const winner = await documents.findOne(key);
        if (winner) return duplicate(winner);
      }
      throw error;
    }
  }

  router.post('/', (req, res, next) => {
    if (!req.is('application/octet-stream')) throw new HttpError(415, 'Send the original file as binary data.');
    if (receiving >= 4) throw new HttpError(429, 'Upload capacity is busy. Please retry this file.');
    receiving++;
    res.once('close', () => { receiving--; });
    next();
  }, express.raw({type:'application/octet-stream', limit: limits.fileBytes, inflate:false}),
  async (req, res) => {
    const result = await admit(res.locals.scope, res.locals.user.id, filenameOf(req.query.filename), req.body,
      req.query.vision === 'synthetic');
    if (result.state === 'Queued' || result.state === 'Processing') wake();
    res.status(result.duplicate ? 200 : 202).json(result);
  });
  return router;
}
