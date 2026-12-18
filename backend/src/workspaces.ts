import { Db, ObjectId, MongoClient } from 'mongodb';

export type Role = 'owner' | 'admin' | 'accountant' | 'client';
export interface Membership {
  firmId: ObjectId;
  userId: string;
  role: Role;
  active: boolean;
  assignedClientIds: ObjectId[];
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function objectId(value: string) {
  if (!/^[a-f0-9]{24}$/i.test(value)) throw new HttpError(404, 'Workspace not found.');
  return new ObjectId(value);
}

export function manager(member: Membership) {
  return member.role === 'owner' || member.role === 'admin';
}

export function requireManager(member: Membership) {
  if (!manager(member)) throw new HttpError(403, 'Practice administrator access required.');
}

export async function membership(db: Db, firmId: ObjectId, userId: string) {
  const member = await db.collection<Membership>('memberships').findOne({ firmId, userId, active: true });
  if (!member) throw new HttpError(404, 'Practice not found.');
  return member;
}

export async function resolveClient(db: Db, member: Membership, clientId: ObjectId) {
  if (manager(member) || member.assignedClientIds.some(id => id.equals(clientId))) {
    const client = await db.collection('clients').findOne(
      { _id: clientId, firmId: member.firmId }, { projection: { name: 1, firmId: 1, createdAt: 1, pdfCount: 1 } });
    if (client) return client;
  }
  throw new HttpError(404, 'Workspace not found.');
}

// Better Auth owns accounts. Only the authenticated user ID can own a new practice.
export async function provisionPractice(mongo: MongoClient, userId: string, name: string) {
  const db = mongo.db();
  return mongo.withSession(session => session.withTransaction(async () => {
    const firms = db.collection('firms');
    const existing = await firms.findOne({ ownerUserId: userId }, { session });
    if (existing) return existing._id;
    const { insertedId: firmId } = await firms.insertOne(
      { name, ownerUserId: userId, createdAt: new Date() }, { session });
    await db.collection<Membership>('memberships').insertOne(
      { firmId, userId, role: 'owner', active: true, assignedClientIds: [] }, { session });
    return firmId;
  }));
}

export async function createClient(mongo: MongoClient, member: Membership, name: string) {
  requireManager(member);
  const db = mongo.db();
  const record = { _id: new ObjectId(), firmId: member.firmId, name, createdAt: new Date(), pdfCount: 0 };
  await mongo.withSession(session => session.withTransaction(async () => {
    await db.collection('clients').insertOne(record, { session });
    await db.collection('workspaceIndexes').insertOne(
      { firmId: member.firmId, clientId: record._id, version: 0 }, { session });
  }));
  return record;
}

export async function assign(db: Db, actor: Membership, memberId: ObjectId, clientIds: ObjectId[]) {
  requireManager(actor);
  const firmId = actor.firmId;
  const members = db.collection<Membership>('memberships');
  const filter = { _id: memberId, firmId, active: true };
  const target = await members.findOne(filter);
  if (!target) throw new HttpError(404, 'Member not found.');
  if (manager(target)) throw new HttpError(400, 'Managers already have practice-wide access.');
  if (target.role === 'client' && clientIds.length > 1) {
    throw new HttpError(400, 'Client users can access only one workspace.');
  }
  const count = await db.collection('clients').countDocuments({ firmId, _id: { $in: clientIds } });
  if (count !== clientIds.length) throw new HttpError(400, 'Invalid or duplicate client selection.');
  const result = await members.updateOne({ ...filter, role: target.role },
    { $set: { assignedClientIds: clientIds } });
  if (!result.matchedCount) throw new HttpError(409, 'Membership changed. Refresh and try again.');
}
