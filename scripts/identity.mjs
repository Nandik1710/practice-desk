// Execute only inside the isolated CI web container, via scripts/ci.mjs.
import { MongoClient, ObjectId } from 'mongodb';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { generateAccounts, seed } from './backend/dist/seed.js';

const origin = 'http://127.0.0.1:3000';
const dbClient = new MongoClient(process.env.MONGODB_URI);
const users = generateAccounts();
try {
  await seed(dbClient, process.env.BETTER_AUTH_SECRET, users);
  await seed(dbClient, process.env.BETTER_AUTH_SECRET, users);
  const db = dbClient.db();
  assert.equal(await db.collection('firms').countDocuments(), 2);
  assert.equal(await db.collection('clients').countDocuments(), 3);
  await assert.rejects(db.collection('workspaceIndexes').insertOne({version: 0}), {code: 121});
  const index = await db.collection('workspaceIndexes').findOne();
  await assert.rejects(db.collection('workspaceIndexes').insertOne({...index, _id:new ObjectId()}), {code: 11000});
} finally {
  await dbClient.close();
}

function session() {
  let cookie = '';
  return async (path, status = 200, body, method = body ? 'POST' : 'GET', requestOrigin = origin) => {
    const response = await fetch(origin + '/api' + path, {
      method, headers: {origin: requestOrigin, 'content-type':'application/json', cookie},
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path + ' returned ' + response.status);
    const data = await response.json();
    if (response.ok && path.startsWith('/auth/') && path !== '/auth/logout') {
      const cookies = response.headers.getSetCookie();
      assert.ok(cookies.some(x => /httponly/i.test(x)));
      cookie = cookies.map(c => c.split(';')[0]).join('; ');
      assert.ok(!data.token);
    }
    return data;
  };
}

async function login(key) {
  const request = session();
  await request('/auth/login', 200, users[key]);
  return request;
}

const owner = await login('owner');
const admin = await login('admin');
const other = await login('cedarOwner');
const unassigned = await login('unassigned');
const client = await login('client');
const accountant = await login('accountant');
const auditor = await login('auditor');
const firm = '/firms/' + (await owner('/session')).firms[0]._id;
const second = '/firms/' + (await other('/session')).firms[0]._id;
const clients = firm + '/clients';
const [juniper, meridian] = await owner(clients);
const [cedar] = await other(second + '/clients');
const fresh = session();
const signup = {
  name: 'New owner', practiceName: 'Shah & Co.', email: 'owner@example.test',
  password: randomBytes(20).toString('hex'),
};
await fresh('/session', 401);
await fresh('/auth/signup', 403, signup, 'POST', 'https://untrusted.invalid');
await fresh('/auth/signup', 400, {...signup, firmId: firm.split('/').pop()});
await fresh('/auth/signup', 201, signup);
await session()('/auth/login', 401, {email: signup.email, password: 'incorrect-password'});
const profile = await fresh('/session');
assert.equal(profile.firms.length, 1);
assert.equal(profile.firms[0].role, 'owner');
const own = '/firms/' + profile.firms[0]._id;
assert.notEqual(own, firm);
await fresh(clients, 404);
await fresh(own + '/clients/' + juniper._id, 404);
await fresh(own + '/clients', 201, {name:'First client'});
await fresh('/auth/logout', 200, {});
await fresh('/session', 401); // replay the old cookie
console.log('T05 isolated registration and logout passed');

await unassigned(clients + '/' + juniper._id, 404);
await other(clients + '/' + juniper._id, 404);
await admin(clients, 400, {name:'   '});
const added = await admin(clients, 201, {name:'New client'});
const detail = clients + '/' + added._id;
await owner(detail);
await accountant(detail, 404);
const team = await admin(firm + '/members');
const edit = email => firm + '/members/' + team.find(m=>m.email === email)._id + '/clients';
const assignment = edit(users.unassigned.email);
await admin(assignment, 400, {clientIds:[cedar._id]}, 'PUT');
await other(assignment, 404, {clientIds:[added._id]}, 'PUT');
await admin(assignment, 200, {clientIds:[added._id]}, 'PUT');
await unassigned(detail);
await owner(assignment, 200, {clientIds:[]}, 'PUT');
await unassigned(detail, 404);
assert.deepEqual(await unassigned(clients), []);
console.log('T06 creation, assignment, foreign ID protection and immediate revocation passed');

await client(clients + '/' + juniper._id);
assert.deepEqual((await client(clients)).map(c=>c._id),[juniper._id]);
await client(clients + '/' + meridian._id, 404);
await client(firm + '/members', 403);
await accountant(firm + '/members', 403);
await client(clients, 403, {name:'Denied'});
await client(assignment, 403, {clientIds:[]}, 'PUT');
await admin(edit(users.client.email), 400, {clientIds:[juniper._id, meridian._id]}, 'PUT');
console.log('T07 client role restrictions passed');

assert.equal((await auditor('/session')).firms.length, 2);
await auditor(clients + '/' + meridian._id);
await auditor(second + '/clients/' + cedar._id);
await auditor(clients + '/' + cedar._id, 404);
await auditor(clients + '/' + juniper._id, 404);
assert.equal((await accountant(clients)).length, 2);
// A live session never substitutes for a currently active membership.
const auditId = (await auditor('/session')).user.id;
const control = new MongoClient(process.env.MONGODB_URI);
try {
  const changed = await control.db().collection('memberships').updateOne(
    { userId: auditId, firmId: new ObjectId(firm.split('/').pop()) },
    { $set: { active: false } },
  );
  assert.equal(changed.modifiedCount, 1);
} finally {
  await control.close();
}
await auditor(clients, 404);
await auditor(clients + '/' + meridian._id, 404);
await auditor(second + '/clients/' + cedar._id);
assert.equal((await auditor('/session')).firms.length, 1);
console.log('T08 API scope checks passed');
