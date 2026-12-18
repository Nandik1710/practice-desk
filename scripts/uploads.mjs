// Run inside the disposable CI web container with Python stopped.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

const origin = 'http://127.0.0.1:3000';
const mongo = new MongoClient(process.env.MONGODB_URI);
const db = mongo.db();
const password = createHash('sha256').update('uploads-' + process.env.BETTER_AUTH_SECRET).digest('hex');
const login = { email:'uploads@example.test', password };
let cookie = '';
async function request(path, data, status = 200) {
  const file = Buffer.isBuffer(data);
  const response = await fetch(origin + '/api' + path, {
    method: data ? 'POST' : 'GET',
    headers: {origin, cookie, 'Content-Type': file ? 'application/octet-stream' : 'application/json'},
    body: file ? data : JSON.stringify(data),
  });
  if (path.startsWith('/auth/')) {
    cookie = response.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  }
  if (path.endsWith('/original') && response.ok) {
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-disposition'), /^attachment/);
    return Buffer.from(await response.arrayBuffer());
  }
  const result = await response.json();
  if (status) assert.equal(response.status, status, path + ' returned ' + response.status + ' ' + (result.error ?? ''));
  if (!response.ok) assert.ok(result.error);
  return {...result, http:response.status};
}

async function pdf(label, pages=1) {
  const file = await PDFDocument.create();
  file.setTitle(String(label));
  for (let i=0; i<pages; i++) file.addPage();
  return Buffer.from(await file.save());
}

async function run() {
  const verify = process.env.CHECK_RESTART === 'yes';
  if (verify) await request('/auth/login', login);
  else await request('/auth/signup', {...login, name:'Reviewer', practiceName:'Upload Tests'}, 201);
  const firm = (await request('/session')).firms[0]._id;
  const clients = '/firms/' + firm + '/clients';
  if (verify) {
    const rows = await request(clients);
    const path = clients + '/' + rows[0]._id + '/documents';
    const page = await request(path);
    assert.equal(page.pdfCount, 50);
    assert.equal(page.documents.length, 50);
    const more = await request(path + '?before=' + page.next);
    const all = page.documents.concat(more.documents);
    assert.equal(all.length, 52);
    assert.equal(new Set(all.map(d=>d.documentId)).size, 52);
    const scope = {firmId: new ObjectId(firm), clientId: new ObjectId(rows[0]._id)};
    const photo = all.find(row => row.filename === 'photo.jpg');
    const bytes = await request(path + '/' + photo.documentId + '/original');
    const expected = await sharp({create:{width:60,height:80,channels:3,background:'yellow'}}).jpeg().toBuffer();
    assert.ok(bytes.equals(expected));
    for (const record of all) {
      const documentId = new ObjectId(record.documentId);
      assert.equal(record.state, 'Queued');
      assert.ok(await db.collection('jobs').findOne({...scope, _id:new ObjectId(record.jobId),
        documentId,status:'Queued',stage:'extraction',revision:1,attempts:0}));
      assert.equal(await db.collection('originals').countDocuments({...scope,documentId}),1);
    }
    console.log('T09 restart passed: 52 scoped documents, originals and queued jobs survived, pagination complete.');
    return;
  }

  const first = await request(clients, {name:'Alpha'}, 201);
  const second = await request(clients, {name:'Beta'}, 201);
  const path = clients + '/' + first._id + '/documents';
  const other = clients + '/' + second._id + '/documents';
  const send = (name, bytes, status = 202, target = path) =>
    request(target + '?filename=' + encodeURIComponent(name), bytes, status);
  const invoice = await pdf('first');
  const image = sharp({create:{width:60,height:80,channels:3,background:'yellow'}});
  const png = await image.png().toBuffer();
  const jpg = await image.jpeg().toBuffer();
  const batch = await Promise.all([
    send('invoice.pdf', invoice), send('scan.png', png), send('photo.jpg', jpg),
  ]);
  for (const [i, row] of batch.entries()) {
    assert.equal(row.state, 'Queued');
    assert.equal(row.duplicate, false);
    const url = path + '/' + row.documentId;
    assert.equal((await request(url)).jobId, row.jobId);
    assert.ok((await request(url + '/original')).equals([invoice,png,jpg][i]));
    await request(other + '/' + row.documentId, undefined, 404);
    await request(other + '/' + row.documentId + '/original', undefined, 404);
  }
  console.log('T09 PDF, PNG, JPEG returned 202, queued IDs, exact original bytes and scoped status.');

  const race = await pdf('race');
  const results = await Promise.all(['left.pdf','right.pdf'].map(n => send(n, race, null)));
  assert.deepEqual(results.map(r=>r.http).sort(), [200,202]);
  assert.equal(results[0].documentId, results[1].documentId);
  assert.equal(results[0].jobId, results[1].jobId);
  const documentId = new ObjectId(results[0].documentId);
  const scope = {firmId:new ObjectId(firm), clientId:new ObjectId(first._id)};
  const hash = createHash('sha256').update(race).digest('hex');
  assert.equal(await db.collection('documents').countDocuments({...scope,sha256:hash}),1);
  for (const collection of ['originals','jobs']) {
    assert.equal(await db.collection(collection).countDocuments({...scope,documentId}),1);
  }
  console.log('T10 concurrent identical bytes returned 200 and 202 with one stored copy.');

  const changed = await send('invoice.pdf', await pdf('changed'));
  const elsewhere = await send('invoice.pdf', invoice, 202, other);
  assert.equal(new Set([changed.documentId, elsewhere.documentId, batch[0].documentId]).size, 3);
  console.log('T11 changed bytes and separate workspace returned distinct IDs.');

  const MiB = 1024 * 1024;
  const large = Buffer.concat([invoice, Buffer.alloc(5*MiB + 1)]);
  const invalid = await Promise.all([
    send('large.pdf',large,413), send('text.txt',png,415),
    send('renamed.jpg',png,422), send('valid.pdf',await pdf('fourth'),202),
  ]);
  assert.match(invalid[0].error,/5 MiB/);
  await send('broken.pdf', Buffer.from('%PDF-1.7 invalid'),422);
  await send('truncated.png',png.subarray(0,40),422);
  await send('empty.pdf',Buffer.alloc(0),400);
  await send('too-many.pdf',await pdf('pages',51),422);
  await send('maximum.pdf',await pdf('pages',50));
  const bigImage = await sharp({create:{width:5000,height:4001,channels:3,background:'white'}}).png().toBuffer();
  await send('large.png',bigImage,422);
  // A valid 5 MiB PDF followed by another large original exercises global-budget rollback.
  const padded = (length) => {
    const split = invoice.lastIndexOf('startxref');
    return Buffer.concat([invoice.subarray(0,split),Buffer.alloc(length-invoice.length,32),invoice.subarray(split)]);
  };
  await send('boundary.pdf',padded(5*MiB),202,other);
  const full = await send('over-budget.pdf',padded(2*MiB),409,other);
  assert.match(full.error,/budget/);
  assert.equal((await request(other)).pdfCount,2);
  for (let n = 6; n <= 49; n++) await send(n + '.pdf', await pdf(n));
  const last = await Promise.all([50,51].map(async n=> send(n+'.pdf', await pdf(n), null)));
  assert.deepEqual(last.map(r=>r.http).sort(),[202,409]);
  assert.match(last.find(r=>r.http === 409).error,/50 PDFs/);
  assert.equal((await send('repeated.pdf', invoice, 200)).documentId,batch[0].documentId);
  assert.equal((await request(path)).pdfCount,50);
  const totals = await db.collection('documents').aggregate([{$group:{_id:null,bytes:{$sum:'$size'}}}]).next();
  assert.equal((await db.collection('storageBudget').findOne({_id:'originals'})).reservedBytes, totals.bytes);
  console.log('T12 mixed results, exact limits, 50th-slot race, duplicate at capacity and budget rollback passed.');

  const ownCookie = cookie;
  await request('/auth/signup',{...login,email:'another@example.test',name:'Other',practiceName:'Other'},201);
  await request(path,undefined,404);
  await request(path+'/'+changed.documentId,undefined,404);
  await request(path+'/'+changed.documentId+'/original',undefined,404);
  await send('foreign.pdf',invoice,404);
  cookie = ownCookie;
  console.log('Cross-firm list, status, original and upload denied.');
}

try { await run(); } finally { await mongo.close(); }
