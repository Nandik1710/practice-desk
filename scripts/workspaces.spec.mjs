import { chromium, expect } from '@playwright/test';
import { before, after, test as run } from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createWake } from '../backend/dist/wake.js';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { MongoClient } from 'mongodb';
import { createApi } from '../backend/dist/api.js';
import { createApp } from '../backend/dist/app.js';
import { seed, generateAccounts } from '../backend/dist/seed.js';

const id = randomBytes(10).toString('hex');
const secret = randomBytes(32).toString('hex');
const users = generateAccounts();
const port = Number(process.env.MONGO_PORT ?? 27180);
const dbName = 'desk_browser_' + id;
const mongo = new MongoClient('mongodb://127.0.0.1:' + port + '/' + dbName +
  '?replicaSet=rs0&directConnection=true', {serverSelectionTimeoutMS: 4000});
let server, origin, browser;

before(async () => {
  await seed(mongo, secret, users);
  let api;
  const app = createApp(async () => true, (req, res, next) => api(req, res, next));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  api = createApi(mongo, secret, origin);
  browser = await chromium.launch({channel: 'chrome'});
});

function test(name, check) {
  run(name, {timeout: name.startsWith('T25') ? 90000 : 30000}, async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    try { await check({page, browser}); }
    finally { await page.close(); }
  });
}

after(async () => {
  await browser?.close();
  server?.close();
  try {
    if (mongo.db().databaseName === dbName) await mongo.db().dropDatabase();
  } finally { await mongo.close(); }
});

const button = (page, name) => page.getByRole('button', {name});
const current = page => page.getByRole('article').getByRole('heading');
async function credentials(page, account) {
  await page.getByLabel('Email address').fill(account.email);
  await page.getByLabel('Password', {exact:true}).fill(account.password);
}
async function login(page, role) {
  await page.goto(origin);
  await credentials(page, users[role]);
  await button(page, 'Sign in').click();
  await expect(page.getByLabel('Practice', {exact:true})).toBeVisible();
}
async function fits(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('T05 mobile signup, first workspace and logout', async ({page}) => {
  await page.setViewportSize({width:375, height:812});
  await page.goto(origin);
  await expect(page.getByText('System status · Ready')).toBeVisible();
  await button(page, 'Check again').click();
  await expect(page.getByText('System status · Ready')).toBeVisible();
  await fits(page);
  await button(page, 'Create a practice').click();
  await page.getByLabel('Full name').fill('Test Owner');
  await page.getByLabel('Practice name').fill('Sample Practice');
  await credentials(page, generateAccounts().owner);
  await button(page, 'Create practice').click();
  await expect(page.getByText('Add your first client')).toBeVisible();
  await button(page, 'New client').click();
  await page.getByLabel('Client name').fill('Sample Client');
  await button(page, 'Create workspace').click();
  await expect(current(page)).toHaveText('Sample Client');
  await fits(page);
  await button(page, 'Sign out').click();
  await page.reload();
  await expect(button(page, 'Sign in')).toBeVisible();
});

test('T06 admin grants and revokes in a separate session', async ({page, browser}) => {
  const staff = await browser.newPage();
  try {
    await login(staff, 'unassigned');
    await expect(staff.getByText('No clients assigned')).toBeVisible();
    await login(page, 'admin');
    await button(page, 'Team access').click();
    await button(page, /Ravi Jain/).click();
    const grant = page.getByLabel('Juniper Transit');
    await grant.check();
    await button(page, 'Save access').click();
    await expect(page.getByText('Access saved.')).toBeVisible();
    await staff.reload();
    await expect(current(staff)).toHaveText('Juniper Transit');
    await grant.uncheck();
    await button(page, 'Save access').click();
    await expect(page.getByText('Access saved.')).toBeVisible();
    await staff.reload();
    await expect(staff.getByText('No clients assigned')).toBeVisible();
  } finally { await staff.close(); }
});

test('T07 client has only the assigned workspace', async ({page}) => {
  await login(page, 'client');
  await expect(current(page)).toHaveText('Juniper Transit');
  await expect(button(page, /Team access|New client|Meridian/)).toHaveCount(0);
});

test('T08 a late response never replaces the newly selected client', async ({page}) => {
  await login(page, 'accountant');
  await expect(current(page)).toHaveText('Juniper Transit');
  await button(page, /Meridian/).click();
  await expect(current(page)).toHaveText('Meridian Venue Works');
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  await page.route('**/api/firms/*/clients/*', async route => {
    const response = await route.fetch();
    held.resolve(await response.json());
    await release.promise;
    try { await route.fulfill({response}); } finally { finished.resolve(); }
  }, {times:1});
  await button(page, /Juniper/).click();
  expect((await held.promise).name).toBe('Juniper Transit');
  await expect(current(page)).toHaveCount(0);
  await button(page, /Meridian/).click();
  await expect(current(page)).toHaveText('Meridian Venue Works');
  release.resolve();
  await finished.promise;
  await expect(current(page)).toHaveText('Meridian Venue Works');
  await expect(page.getByRole('article')).toContainText('Shah & Co.');
  await fits(page);
});

test('T08 switching firms clears all prior client data', async ({page}) => {
  await login(page, 'auditor');
  await expect(current(page)).toHaveText('Cedar Fulfilment');
  await page.getByLabel('Practice', {exact:true}).selectOption({label:'Shah & Co.'});
  await expect(current(page)).toHaveText('Meridian Venue Works');
  await expect(page.getByText(/Cedar/)).toHaveCount(0);
  await page.getByLabel('Practice', {exact:true}).selectOption({label:'Mehta Advisory'});
  await expect(current(page)).toHaveText('Cedar Fulfilment');
  await expect(page.getByText(/Meridian/)).toHaveCount(0);
});

test('P03 mixed batch, poll, duplicate, scoped download and workspace change', async ({page, browser}) => {
  await login(page, 'client');
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  const image = await sharp({create:{width:30,height:40,channels:3,background:'white'}}).png().toBuffer();
  const input = page.getByLabel('Select documents');
  const list = page.getByRole('list', {name:'Document library'});
  await input.setInputFiles([
    {name:'December invoice.pdf', mimeType:'application/pdf', buffer:bytes},
    {name:'broken.pdf', mimeType:'application/pdf', buffer:Buffer.from('bad')},
    {name:'scan.png', mimeType:'image/png', buffer:image},
  ]);
  await expect(page.getByRole('status').filter({hasText:'Batch complete · 3/3'})).toContainText('1 rejected');
  await expect(page.getByText(/file is damaged/)).toBeVisible();
  await expect(list.getByText('Queued')).toHaveCount(2);
  await expect(page.getByText('1 / 50 PDFs')).toBeVisible();
  await input.setInputFiles({name:'copy.pdf', mimeType:'application/pdf',buffer:bytes});
  await expect(page.getByText(/Already uploaded as December invoice/)).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const link = page.getByRole('link', {name:'Download original December invoice.pdf'});
  const download = page.waitForEvent('download');
  await link.click();
  expect((await readFile(await (await download).path())).equals(bytes)).toBe(true);
  const url = new URL(await link.getAttribute('href'), origin);
  const staff = await browser.newPage();
  try {
    await login(staff,'unassigned');
    for (const target of [url.href, url.href.replace('/original',''), url.href.split('/documents/')[0] + '/documents']) {
      expect((await staff.request.get(target)).status()).toBe(404);
    }
  } finally { await staff.close(); }
  await page.waitForResponse(r => r.url().endsWith('/documents') && r.status() === 200, {timeout:8000});
  await page.setViewportSize({width:375,height:812});
  await fits(page);
  await page.reload();
  await expect(list.getByText('Queued')).toHaveCount(2);
  await button(page,'Sign out').click();
  await expect(button(page,'Sign in')).toBeVisible();
  await login(page,'accountant');
  await expect(list.getByText('Queued')).toHaveCount(2);
  await button(page,/Meridian/).click();
  await expect(page.getByText(/No documents yet/)).toBeVisible();
  await expect(page.getByText('December invoice.pdf')).toHaveCount(0);
});

test('T15 failure display, authorised retry, preserved checkpoints and cooldown', async ({page,browser}) => {
  const db = mongo.db();
  await login(page,'cedarOwner');
  const image = await sharp({create:{width:12,height:16,channels:3,background:'white'}}).png().toBuffer();
  await page.getByLabel('Select documents').setInputFiles({name:'retry.png',mimeType:'image/png',buffer:image});
  await expect(page.getByText('Batch complete · 1/1')).toBeVisible();
  const doc = await db.collection('documents').findOne({filename:'retry.png'});
  const path = origin + '/api/firms/' + doc.firmId + '/clients/' + doc.clientId + '/documents/' + doc._id;
  const retry = path + '/retry';
  const options = {headers:{origin},data:{}};
  async function fail() {
    const stage = 'indexing';
    await db.collection('jobs').updateOne({_id:doc.jobId}, {$set:{
      status:'Failed',stage,attempts:3,checkpoints:{extraction:4},errorCode:'exhausted'}});
    await db.collection('documents').updateOne({_id:doc._id}, {$set:{
      state:'Failed',stage,errorCode:'exhausted'}});
  }
  await fail();
  const staff = await browser.newPage();
  try {
    await login(staff,'unassigned');
    expect((await staff.request.post(retry, options)).status()).toBe(404);
  } finally { await staff.close(); }
  await page.reload();
  await expect(page.getByText(/Indexing · Automatic retries/)).toBeVisible();
  await page.setViewportSize({width:375,height:812});
  await fits(page);
  await button(page,'Retry').click();
  await expect(page.getByText('Queued',{exact:true})).toBeVisible();
  const job = await db.collection('jobs').findOne({_id:doc.jobId});
  expect(job.stage).toBe('indexing');
  expect(job.attempts).toBe(0);
  expect(job.checkpoints.extraction).toBe(4);
  expect((await page.request.post(retry,options)).status()).toBe(409);
  await fail();
  expect((await page.request.post(retry,options)).status()).toBe(409);
  await db.collection('jobs').updateOne({_id:doc.jobId},{$set:{lastRetryAt:new Date(0)}});
  const responses = await Promise.all([1,2].map(() => page.request.post(retry,options)));
  expect(responses.map(r=>r.status()).sort()).toEqual([202,409]);
  expect(await db.collection('jobs').countDocuments({documentId:doc._id})).toBe(1);
});

test('T16 lost wake is retried once by authorised status checks', async ({page}) => {
  const token = randomBytes(32).toString('hex');
  const calls = [];
  const receiver = createServer(async (req,res) => {
    let bytes = 0;
    for await (const part of req) bytes += part.length;
    calls.push([req.method,req.headers.authorization === 'Bearer ' + token,bytes]);
    res.writeHead(calls.length === 1 ? 503 : 202).end();
  }).listen(0,'127.0.0.1');
  await once(receiver,'listening');
  const wake = createWake('http://127.0.0.1:' + receiver.address().port + '/wake', token);
  const listener = createApp(async () => true, createApi(mongo,secret,origin,150,wake)).listen(0,'127.0.0.1');
  await once(listener,'listening');
  try {
    await login(page,'accountant');
    const image = await sharp({create:{width:18,height:24,channels:3,background:'white'}}).png().toBuffer();
    await page.getByLabel('Select documents').setInputFiles({name:'wake.png',mimeType:'image/png',buffer:image});
    await expect(page.getByText('Batch complete · 1/1')).toBeVisible();
    const doc = await mongo.db().collection('documents').findOne({filename:'wake.png'});
    const url = 'http://127.0.0.1:' + listener.address().port + '/api/firms/' + doc.firmId +
      '/clients/' + doc.clientId + '/documents/' + doc._id;
    const check = async () => expect((await page.request.get(url)).status()).toBe(200);
    await check();
    await expect.poll(()=>calls.length).toBe(1);
    await check();
    expect(calls.length).toBe(1);
    await expect.poll(async () => {await check(); return calls.length;}, {timeout:7000}).toBe(2);
    expect(calls).toEqual([['POST',true,0],['POST',true,0]]);
    expect(await mongo.db().collection('jobs').countDocuments({documentId:doc._id})).toBe(1);
  } finally { listener.close(); receiver.close(); }
});

// Optional local fixture run. Keep the external documents out of the repository and CI.
const fixtures = process.env.DESK_FIXTURES;
if (fixtures) test('P03 supplied fixture folders in independent workspaces', async ({page}) => {
  const seedUsers = generateAccounts();
  await seed(mongo, secret, seedUsers);
  async function signIn(role) {
    await page.goto(origin);
    await credentials(page, seedUsers[role]);
    await button(page, 'Sign in').click();
    await expect(button(page,'New client')).toBeVisible();
  }
  async function batch(folder, name, rejected = 0) {
    await expect(current(page)).toHaveText(name);
    const dir = join(fixtures, folder);
    const names = (await readdir(dir)).filter(file => /\.(pdf|png|jpe?g)$/i.test(file));
    expect(names.length).toBeGreaterThan(0);
    await page.getByLabel('Select documents').setInputFiles(names.map(file => join(dir,file)));
    await expect(page.getByText(/Batch complete/)).toBeVisible({timeout:12000});
    await expect(page.locator('.batch li.problem')).toHaveCount(rejected);
    await expect(page.getByRole('list',{name:'Document library'}).getByRole('listitem'))
      .toHaveCount(names.length - rejected);
    await fits(page);
    console.log(folder, names.length - rejected, 'accepted,', rejected, 'rejected');
  }
  await signIn('owner');
  await batch('01_Juniper_Transit','Juniper Transit');
  await button(page,'Dismiss results').click();
  await page.screenshot({path:'.local/upload-desktop.png',fullPage:true});
  await button(page,/Meridian/).click();
  await batch('02_Meridian_Venue_Works','Meridian Venue Works');
  await button(page,'Sign out').click();
  await expect(button(page,'Sign in')).toBeVisible();
  await signIn('cedarOwner');
  await batch('03_Cedar_Fulfilment','Cedar Fulfilment');
  await button(page,'New client').click();
  await page.getByLabel('Client name').fill('Recovery');
  await button(page,'Create workspace').click();
  await page.setViewportSize({width:375,height:812});
  await batch('04_OCR_And_Recovery','Recovery',1);
  await expect(page.locator('.batch li.problem')).toContainText('corrupted_invoice_expected_failure.pdf');
  await page.screenshot({path:'.local/upload-mobile.png',fullPage:true});
});

if (process.env.DESK_PYTHON) test('T25 T27 T28 active revision, PDF highlights and export roles', async ({page,browser})=>{
  const db = mongo.db();
  await db.collection('jobs').updateMany({},{$set:{nextRunAt:new Date('2100-01-01')}});
  await login(page,'accountant');
  await button(page,/Juniper/).click();
  for (const id of ['AL-93','BN-75']) {
    const pdf = await PDFDocument.create();
    pdf.addPage([612,792]).drawText('Cover '+id);
    const p = pdf.addPage([612,792]);
    const draw = (text,x,y)=>p.drawText(text,{x,y,size:10});
    draw('Invoice No: '+id,40,720);
    for (const [i,row] of [['Item','Quantity','Rate','Amount'],['Paper','2','3.00','6.00']].entries())
      row.forEach((v,j)=>draw(v,[40,220,350,460][j],650-i*22));
    draw('Printed total: 7.00',340,580);
    await page.getByLabel('Select documents').setInputFiles({name:id+'.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())});
    await expect(page.getByText('Batch complete · 1/1')).toBeVisible();
    const doc = await db.collection('documents').findOne({filename:id+'.pdf'});
    const root = origin + '/api/firms/'+doc.firmId+'/clients/'+doc.clientId+'/documents';
    const url = root+'/'+doc._id+'/inspection?export=json';
    const uri = 'mongodb://127.0.0.1:'+port+'/'+dbName+'?replicaSet=rs0&directConnection=true';
    const child = spawn(process.env.DESK_PYTHON,['scripts/inspect_worker.py',uri,id==='BN-75'?'pause':'run'],
      {stdio:['pipe','pipe','inherit'],windowsHide:true});
    const done = once(child,'exit');
    if(id==='BN-75') {
      try {
        const output = await Promise.race([once(child.stdout,'data'),done]);
        expect(String(output[0]).trim()).toBe('staged');
        expect((await (await page.request.get(root+'/search?q=AL-93')).json()).results.length).toBeGreaterThan(0);
        expect((await (await page.request.get(root+'/search?q=BN-75')).json()).results).toEqual([]);
        expect((await page.request.get(url)).status()).toBe(404);
      } finally {child.stdin.end('continue\n');}
    }
    expect((await done)[0]).toBe(0);
    expect((await (await page.request.get(root+'/search?q='+id)).json()).results.length).toBeGreaterThan(0);
    const askPaper=async()=> {
      const res=await page.request.post(root+'/chat',{headers:{origin},data:{question:'Paper'}});
      expect(res.status()).toBe(200);
      return (await res.json()).messages[1];
    };
    const first=await askPaper();
    expect(first.cache).toBe('miss');
    expect(first.citations.length).toBe(id==='AL-93'?1:2);
    expect((await askPaper()).cache).toBe('hit');
    if(id==='AL-93') continue;
    const exported = await (await page.request.get(url)).json();
    expect(exported.pages[1].totals.difference).toBe('1.00');
    expect(exported.pages[1].warnings[0].anchor.pageNo).toBe(2);
    for(const [role,status] of [['client',403],['unassigned',404]]) {
      const other = await browser.newPage();
      try {await login(other,role);expect((await other.request.get(url)).status()).toBe(status);}
      finally {await other.close();}
    }
  }
  await button(page,'Refresh documents').click();
  await page.reload();
  await button(page,/Juniper/).click();
  const chat=page.getByRole('region',{name:'Document chat'});
  await expect(chat.getByText(/Retrieval cache hit/).last()).toBeVisible();
  await chat.getByLabel('Chat scope').selectOption({label:'BN-75.pdf'});
  await expect(chat.locator('.claim')).toHaveCount(0);
  await chat.getByLabel('Question').fill('Paper');
  await button(chat,'Ask').click();
  await expect(chat.locator('.claim button')).toHaveCount(1);
  await chat.locator('.claim button').click();
  await expect(page.getByRole('dialog').locator('mark')).toHaveAttribute('title','Paper 2 3.00 6.00');
  await button(page.getByRole('dialog'),'Close').click();
  console.log('T32 publication invalidation, scoped history and clickable chat citation passed');
  await button(page.locator('li').filter({hasText:'BN-75.pdf'}),'Inspect').click();
  const dialog = page.getByRole('dialog');
  await button(dialog,'Next').click();
  await expect(dialog.locator('canvas')).toHaveAttribute('width','1836');
  for(const [name,quote] of [[/invoiceNumber/,'Invoice No: BN-75'],[/Row 1/,'Paper 2 3.00 6.00'],[/Calculated total/,'Printed total: 7.00']]) {
    await button(dialog,name).click();
    await expect(dialog.locator('mark')).toHaveAttribute('title',quote);
    await expect(dialog.locator('mark')).toBeVisible();
  }
  await button(dialog,'Close').click();
  await page.getByLabel('Search ready documents').fill('Paper total');
  await button(page,'Search').click();
  await page.locator('.hits button').first().click();
  await expect(dialog.locator('mark')).toBeVisible();
  await button(dialog,'Close').click();
  // Isolate PNG display from the separate Docker OCR fixture checks.
  const buffer = await sharp({create:{width:120,height:80,channels:3,background:'white'}}).png().toBuffer();
  await page.getByLabel('Select documents').setInputFiles({name:'preview.png',mimeType:'image/png',buffer});
  await expect(page.getByText('Batch complete · 1/1')).toBeVisible();
  const doc = await db.collection('documents').findOne({filename:'preview.png'});
  await db.collection('pages').insertOne({firmId:doc.firmId,clientId:doc.clientId,documentId:doc._id,
    pageNo:1,revision:1,version:1,width:120,height:80,method:'tesseract',transcription:'Preview',
    fields:{},rows:[],warnings:[],layout:[{kind:'text',words:[{text:'Preview',box:[1,1,30,10]}]}],
    ocrRegions:[[0,0,120,80]],totals:null});
  await db.collection('documents').updateOne({_id:doc._id},{$set:{state:'Ready',activeRevision:1,pageCount:1}});
  await button(page,'Refresh documents').click();
  await button(page.locator('li').filter({hasText:'preview.png'}),'Inspect').click();
  await expect(dialog.getByAltText('Original scan')).toHaveJSProperty('naturalWidth',120);
  await button(dialog,'Close').click();
});

if (process.env.DESK_PYTHON) test('T33 browser isolation and T36 keyboard review at two widths',async ({page,browser})=>{
  const doc=await mongo.db().collection('documents').findOne({filename:'BN-75.pdf',state:'Ready'});
  const root=origin+'/api/firms/'+doc.firmId+'/clients/'+doc.clientId+'/documents';
  for(const role of ['unassigned','cedarOwner']) {
    const denied=await browser.newPage();
    try {
      await login(denied,role);
      for(const path of ['/'+doc._id+'/original','/'+doc._id+'/inspection?page=2','/chat?documentId='+doc._id]) {
        const response=await denied.goto(root+path);
        expect(response.status()).toBe(404);
        await expect(denied.locator('body')).not.toContainText('BN-75');
      }
    } finally {await denied.close();}
  }
  await login(page,'accountant');
  await button(page,/Juniper/).click();
  const chat=page.getByRole('region',{name:'Document chat'});
  for(const width of [1280,375]) {
    await page.setViewportSize({width,height:812});
    await fits(page);
    const input=chat.getByLabel('Question');
    await input.focus();
    await input.fill('Paper');
    await page.keyboard.press('Tab');
    await expect(button(chat,'Ask')).toBeFocused();
    const held=Promise.withResolvers();
    await page.route('**/documents/chat',async route=>{
      if(route.request().method()!=='POST') return route.continue();
      await held.promise;
      await route.fulfill({status:503,json:{error:'Evidence search failed. Retry the question.'}});
    });
    try {
      await page.keyboard.press('Enter');
      await expect(chat.getByText(/Checking the selected/)).toBeVisible();
      await fits(page);
    } finally {held.resolve();}
    await expect(chat.getByRole('alert')).toContainText('Evidence search failed');
    await expect(input).toHaveValue('Paper');
    await page.unroute('**/documents/chat');
    const citations=chat.locator('.claim button');
    const previous=await citations.count();
    await input.press('Enter');
    await expect(citations).toHaveCount(previous+2);
    const link=citations.last();
    await link.focus();
    await page.keyboard.press('Enter');
    const dialog=page.getByRole('dialog');
    await expect(dialog.locator('mark')).toBeVisible();
    await expect(dialog.locator('canvas')).toHaveAttribute('width','1836');
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(link).toBeFocused();
  }
});
