// Run only inside the isolated CI stack. fixtures contains optional synthetic PDFs.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import { MongoClient, ObjectId, Decimal128 } from 'mongodb';
import { pageSchema } from './backend/dist/page.js';

const client = new MongoClient(process.env.MONGODB_URI);
const db = client.db();
const origin = 'http://127.0.0.1:3000';
let cookie = '';
async function api(path, data) {
  const binary = Buffer.isBuffer(data);
  const response = await fetch(origin + '/api' + path, {
    method: data ? 'POST' : 'GET', body: binary ? data : JSON.stringify(data),
    headers: {cookie, origin, 'content-type': binary ? 'application/octet-stream' : 'application/json'},
  });
  if (path === '/auth/signup') cookie = response.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  assert.ok(response.ok, path + ' returned ' + response.status);
  return response.json();
}

async function unfamiliar() {
  const file = await PDFDocument.create();
  const p = file.addPage([612,792]);
  const draw = (text,x,y) => p.drawText(text,{x,y,size:10});
  draw('Vendor: Atlas Paper Company',40,745);
  draw('Invoice No: AL-93',40,714);
  draw('Issue date: 2026-12-01',40,692);
  draw('Currency: USD',40,670);
  for (const [i, row] of [
    ['Item','Unit','Quantity','Unit Price','Amount'],
    ['Sample','EA','1','0.00','0.00'],
    ['Notebook',null,'3','0.10','0.30'],
    ['Included service','HR',null,null,'0.00'],
  ].entries()) row.forEach((v,j)=>{if(v)draw(v,[40,211,289,380,509][j],600-i*22);});
  draw('Shipping: USD 0.20',340,490);
  draw('Grand total: USD 0.51',340,466);
  return Buffer.from(await file.save());
}

async function exercise() {
  await api('/auth/signup',{email:'digital@example.test',name:'Test',practiceName:'Digital',
    password:randomBytes(20).toString('hex')});
  const firm = (await api('/session')).firms[0]._id;
  const base = '/firms/' + firm + '/clients';
  const paths = {};
  const expected = {};
  const source = {novel: await unfamiliar()};
  for (const [key, value] of Object.entries(fixtures)) source[key] = Buffer.from(value,'base64');
  for (const [key, bytes] of Object.entries(source)) {
    const group = ['supplier','credit','gst'].includes(key) ? 'Meridian' :
      ['agreement','packet'].includes(key) ? 'Cedar' :
      ['steel','footwear','timber'].includes(key) ? 'Juniper' : key;
    paths[group] ??= (await api(base,{name:group}))._id;
    const path = base + '/' + paths[group] + '/documents';
    const ext = key === 'receipt' ? '.png' : key === 'rotated' ? '.jpg' : '.pdf';
    const consent = liveVision && ['timber','receipt','rotated','packet'].includes(key);
    const row = await api(path + '?filename=' + key + ext + (consent ? '&vision=synthetic' : ''), bytes);
    expected[key] = {path, doc:row.documentId, scope:{firmId:new ObjectId(firm),
      clientId:new ObjectId(paths[group]),documentId:new ObjectId(row.documentId),revision:1}};
  }
  const pages = {};
  for (const [key,{path,doc,scope}] of Object.entries(expected)) {
    const deadline = Date.now()+480000;
    const expectFailure = key === 'packet' && !liveVision;
    let job;
    do {
      job = await db.collection('jobs').findOne(scope);
      if (expectFailure && job.status === 'Failed' && job.errorCode === 'unreadable') break;
      if (job.status === 'Failed' || (job.errorCode && job.errorCode !== 'temporary') || Date.now() > deadline) {
        throw new Error(key+' staging failed: '+job.status+' '+job.errorCode);
      }
      if (job.status === 'Ready') break;
      await sleep(300);
    } while (true);
    assert.equal(job.status, expectFailure ? 'Failed' : 'Ready');
    if (!liveVision) assert.equal(job.visionCalls ?? 0, 0);
    else if (['packet','timber'].includes(key)) assert.ok(job.visionCalls > 0);
    const summary = await api(path+'/'+doc);
    assert.equal(summary.state, job.status);
    assert.ok(!('rows' in summary || 'fields' in summary || 'transcription' in summary));
    assert.equal(summary.needsOcr,false);
    if (key === 'timber' && liveVision) assert.equal(Number(summary.review.difference),75);
    const rows = await db.collection('pages').find(scope).sort({pageNo:1}).toArray();
    assert.equal(rows.length,job.pageCount);
    assert.equal(rows.length,job.checkpoints.extraction);
    pages[key] = rows.map(({_id,firmId,clientId,revision,documentId,...body},i) => {
      assert.equal(body.pageNo,i+1);
      if (body.totals?.printed) assert.ok(body.totals.printed instanceof Decimal128);
      return pageSchema.parse({...body,documentId:String(documentId)});
    });
  }
  const [sample] = pages.novel;
  const {path,doc,scope} = expected.novel;
  const exact = await api(path+'/search?q=AL-93');
  assert.ok(exact.results.some(r=>r.documentId===doc && r.anchors[0].pageNo===1));
  assert.ok((await api(path+'/search?q=Notebook')).results.length);
  const exported = await api(path+'/'+doc+'/inspection?export=json');
  assert.equal(exported.pages[0].totals.difference,'0.01');
  assert.equal(exported.pages[0].warnings[0].anchor.pageNo,1);
  assert.equal((await db.collection('workspaceIndexes').findOne({firmId:scope.firmId,clientId:scope.clientId})).version,1);
  console.log('P07 Ready search, exact identifier, original anchors, JSON export and version passed');
  assert.equal(sample.fields.invoiceNumber.raw,'AL-93');
  assert.equal(sample.fields.vendor.raw,'Atlas Paper Company');
  assert.equal(sample.fields.currency.raw,'USD');
  assert.equal(sample.fields.date.raw,'2026-12-01');
  assert.equal(sample.rows[0].cells.rate.number,'0.00');
  assert.equal(sample.rows[1].cells.unit.raw,null);
  assert.equal(sample.rows[1].cells.quantity.number,'3');
  assert.equal(sample.rows[2].cells.rate.number,null);
  assert.equal(sample.rows[2].cells.amount.number,'0.00');
  assert.equal(sample.totals.difference,'0.01');
  assert.equal(sample.warnings[0].anchor.quote,'Grand total: USD 0.51');
  assert.ok(!pageSchema.safeParse({...sample,pageNo:2}).success);
  console.log('T20 novel layout, zero, null, source anchors, decimal discrepancy and Zod checks passed');
  if (!pages.northbay) return;
  const [n] = pages.northbay;
  assert.equal(n.fields.invoiceNumber.raw,'JT-2026-014');
  assert.equal(n.fields.vendor.raw,'Northbay Supplies');
  assert.equal(n.rows.length,3);
  assert.deepEqual([n.totals.items,n.totals.charges,n.totals.printed,n.totals.difference],
    ['11590.00','300.00','11890.00','0.00']);
  console.log('T17 Northbay reconciliation passed');
  const lines = pages.gst.flatMap(p=>p.rows.map(r=>r.cells));
  assert.equal(pages.gst.length,7);
  assert.ok(pages.gst.every(p=>p.layout.some(l=>l.kind==='header')));
  assert.ok(pages.gst.every(p=>p.fields.currency.raw==='INR'));
  assert.deepEqual(lines.map(r=>Number(r.line.raw)),Array.from({length:173},(_,i)=>i+1));
  assert.ok(lines.some(r=>r.section.raw==='AMEND'));
  assert.ok(lines.some(r=>r.section.raw==='CREDIT' && Number(r.gross.number)<0));
  assert.equal(lines[24].invoiceNumber.raw,lines[25].invoiceNumber.raw);
  assert.ok(lines.every(r=>r.tax.number && r.gross.number && r.amount.number));
  console.log('T18 all 173 register lines passed with repeated headers, credits and amendments');
  const [credit] = pages.credit;
  const seller = pages.supplier[0].fields;
  assert.equal(seller.invoiceNumber.raw,'RM-071');
  assert.equal(credit.fields.originalInvoice.raw, seller.invoiceNumber.raw);
  assert.notEqual(seller.vendor.raw, seller.manufacturer.raw);
  assert.equal(credit.rows.length,12);
  assert.ok(credit.rows.every(r=>Number(r.cells.amount.number)<0));
  assert.equal(credit.totals.printed,'-2102.76');
  for (const k of ['supplier','credit','steel','footwear']) assert.equal(pages[k].at(-1).totals.difference,'0.00');
  console.log('T19 signed credit, invoice reference, role separation and multi-page totals passed');
  assert.equal(pages.agreement.length,24);
  assert.ok(pages.agreement.every(p=>p.layout.some(l=>l.kind==='heading')));
  assert.deepEqual(pages.packet.map(p=>p.method),['digital',liveVision ? 'gemini' : 'unreadable']);
  assert.ok(pages.packet[1].ocrRegions.length);
  const [receipt] = pages.receipt;
  assert.deepEqual(['calculated','printed','difference'].map(k=>Number(receipt.totals[k])),[3240,3250,10]);
  const [rotated] = pages.rotated;
  assert.equal(rotated.scan.rotation,90);
  assert.ok(rotated.width > rotated.height && rotated.rows.length);
  const [x,y,r,b] = rotated.rows[0].anchor.box;
  assert.ok(b-y > r-x && /timber|invoice/i.test(rotated.transcription));
  console.log('T22 printed discrepancy and original sideways anchors passed');
  if (!liveVision) {
    assert.ok(pages.packet[1].warnings.length);
    assert.ok(pages.timber.some(p=>p.warnings.some(w=>/handwriting|fallback/.test(w.message))));
    console.log('Offline fallback checked. Live handwriting checks skipped.');
    return;
  }
  assert.equal(pages.timber.length,2);
  assert.equal(pages.timber.flatMap(p=>p.rows).length,24);
  console.log('T21 page outcomes',pages.timber.map(p=>p.scan.visionStatus));
  assert.ok(/freight.{0,30}review/is.test(pages.timber.map(p=>p.transcription).join(' ')),
    'Missing freight review annotation');
  const totals = pages.timber.at(-1).totals;
  assert.deepEqual(['calculated','printed','difference'].map(k=>Number(totals[k])),[273802.48,273877.48,75]);
  assert.ok(pages.timber.every(p=>p.scan.visionStatus === 'ok'));
  const log = pages.packet[1];
  assert.deepEqual(log.rows.filter(r=>r.kind==='register').map(r=>Number(r.cells.quantity.number)),
    [16,12,47,29,8,4,21,32,9,18,13,48,17,22]);
  assert.ok(log.warnings.some(w=>/uncertain/i.test(w.message)));
  console.log('T21 and T23 live handwriting and reconciliation passed');
}
try { await exercise(); } finally { await client.close(); }
