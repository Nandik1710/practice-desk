import { randomBytes } from 'node:crypto';
import type { MongoClient, ObjectId } from 'mongodb';
import { createIdentity } from './identity.js';
import { ensureSchema } from './schema.js';
import { createClient, membership, provisionPractice, type Membership } from './workspaces.js';

const people = {
  owner: 'Nisha Shah', admin: 'Sam Rao', accountant: 'Mira Sen',
  unassigned: 'Ravi Jain', client: 'Leena Paul', cedarOwner: 'Anil Mehta', auditor: 'Ira Roy',
};

type Persona = keyof typeof people;
type Accounts = Record<Persona, { email: string; password: string }>;

export function generateAccounts(): Accounts {
  const batch = randomBytes(8).toString('hex');
  return Object.fromEntries(Object.keys(people).map(key => [key, {
    email: key.toLowerCase() + '.' + batch + '@example.test',
    password: randomBytes(24).toString('base64url'),
  }])) as Accounts;
}

// Only called by the local seed CLI and isolated tests. No HTTP seed endpoint.
export async function seed(mongo: MongoClient, secret: string, accounts: Accounts) {
  const db = mongo.db();
  await ensureSchema(db);
  const auth = createIdentity(mongo, secret, 'http://127.0.0.1:3000');
  const ids = {} as Record<Persona, string>;
  for (const key of Object.keys(people) as Persona[]) {
    const { email, password } = accounts[key];
    // Require proof of possession before reusing a previously seeded identity.
    const existing = await db.collection('user').findOne({ email });
    const result = existing
      ? await auth.api.signInEmail({ body: { email, password } })
      : await auth.api.signUpEmail({ body: { name: people[key], email, password } });
    if (!result.token || result.user.practiceName) throw new Error('Expected a demo account.');
    await db.collection('session').deleteOne({ token: result.token });
    ids[key] = result.user.id;
  }
  const a = await provisionPractice(mongo, ids.owner, 'Shah & Co.');
  const b = await provisionPractice(mongo, ids.cedarOwner, 'Mehta Advisory');
  async function client(firmId: ObjectId, userId: string, name: string) {
    const existing = await db.collection('clients').findOne({ firmId, name });
    return existing?._id ?? (await createClient(mongo, await membership(db, firmId, userId), name))._id;
  }
  const juniper = await client(a, ids.owner, 'Juniper Transit');
  const meridian = await client(a, ids.owner, 'Meridian Venue Works');
  const cedar = await client(b, ids.cedarOwner, 'Cedar Fulfilment');
  const grants: Membership[] = [
    { firmId: a, userId: ids.admin, role: 'admin', active: true, assignedClientIds: [] },
    { firmId: a, userId: ids.accountant, role: 'accountant', active: true, assignedClientIds: [juniper, meridian] },
    { firmId: a, userId: ids.unassigned, role: 'accountant', active: true, assignedClientIds: [] },
    { firmId: a, userId: ids.client, role: 'client', active: true, assignedClientIds: [juniper] },
    { firmId: a, userId: ids.auditor, role: 'accountant', active: true, assignedClientIds: [meridian] },
    { firmId: b, userId: ids.auditor, role: 'accountant', active: true, assignedClientIds: [cedar] },
  ];
  for (const grant of grants) {
    const { firmId, userId } = grant;
    await db.collection<Membership>('memberships').updateOne(
      { firmId, userId }, { $setOnInsert: grant }, { upsert: true });
  }
}
