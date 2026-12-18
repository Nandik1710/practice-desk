import express, { type ErrorRequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { fromNodeHeaders } from 'better-auth/node';
import { APIError } from 'better-auth/api';
import { MongoClient, ObjectId } from 'mongodb';
import { z } from 'zod';
import { createIdentity } from './identity.js';
import { documentRoutes } from './documents.js';
import {
  assign, createClient, HttpError, manager, membership, objectId,
  provisionPractice, requireManager, resolveClient, type Membership,
} from './workspaces.js';

const name = z.string().trim().min(1).max(90);
const credentials = z.strictObject({ email: z.email().max(254), password: z.string().min(10).max(128) });
const signup = credentials.extend({ name, practiceName: name });

export function createApi(mongo: MongoClient, secret: string, origin: string, budgetMiB = 150, wake = () => {}) {
  const db = mongo.db();
  const auth = createIdentity(mongo, secret, origin);
  const api = express.Router();
  const local = new URL(origin);
  const allowed = new Set([origin]);
  if (['localhost', '127.0.0.1'].includes(local.hostname)) {
    local.hostname = local.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
    allowed.add(local.origin);
  }

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!allowed.has(req.get('origin') ?? '')) throw new HttpError(403, 'Invalid request origin.');
      const upload = req.method === 'POST' && req.path.endsWith('/documents');
      if (!upload && !req.is('application/json')) throw new HttpError(415, 'Expected JSON.');
    }
    next();
  }, express.json({ limit: '16kb' }));

  api.use('/auth', rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many attempts. Try again in one minute.' },
  }));
  // Expose just the three account operations. Session tokens stay in HTTP-only cookies.
  api.post('/auth/signup', async (req, res) => {
    const body = signup.parse(req.body);
    const { headers, response } = await auth.api.signUpEmail({ body, returnHeaders: true });
    await provisionPractice(mongo, response.user.id, body.practiceName);
    res.setHeader('Set-Cookie', headers.getSetCookie());
    res.status(201).json({ ok: true });
  });
  api.post('/auth/login', async (req, res) => {
    const body = credentials.parse(req.body);
    const { headers, response } = await auth.api.signInEmail({ body, returnHeaders: true });
    // Repair an interrupted first signup without ever joining a supplied firm.
    if (response.user.practiceName) {
      await provisionPractice(mongo, response.user.id, response.user.practiceName);
    }
    res.setHeader('Set-Cookie', headers.getSetCookie());
    res.json({ ok: true });
  });
  api.post('/auth/logout', async (req, res) => {
    const out = await auth.api.signOut({ headers: fromNodeHeaders(req.headers), returnHeaders: true });
    res.setHeader('Set-Cookie', out.headers.getSetCookie());
    res.json({ ok: true });
  });

  api.use(async (req, res, next) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) throw new HttpError(401, 'Please sign in.');
    const { id, name, email } = session.user;
    res.locals.user = { id, name, email };
    next();
  });

  api.get('/session', async (_req, res) => {
    const user = res.locals.user;
    const memberships = await db.collection<Membership>('memberships')
      .find({ userId: user.id, active: true }).toArray();
    const firms = await db.collection('firms').find(
      { _id: { $in: memberships.map(m => m.firmId) } }, { projection: { name: 1 } }
    ).sort({ name: 1 }).toArray();
    res.json({ user, firms: firms.map(f => ({
      ...f, role: memberships.find(m => m.firmId.equals(f._id))!.role,
    })) });
  });

  api.use('/firms/:firmId', async (req, res, next) => {
    res.locals.member = await membership(db, objectId(req.params.firmId), res.locals.user.id);
    next();
  });
  api.get('/firms/:firmId/clients', async (_req, res) => {
    const actor: Membership = res.locals.member;
    const clients = await db.collection('clients').find({
      firmId: actor.firmId, ...(manager(actor) ? {} : { _id: { $in: actor.assignedClientIds } }),
    }, { projection: { name: 1 } }).sort({ name: 1, _id: 1 }).toArray();
    res.json(clients);
  });
  api.post('/firms/:firmId/clients', async (req, res) => {
    const body = z.strictObject({ name }).parse(req.body);
    res.status(201).json(await createClient(mongo, res.locals.member, body.name));
  });
  api.get('/firms/:firmId/clients/:clientId', async (req, res) => {
    const client = await resolveClient(db, res.locals.member, objectId(req.params.clientId));
    res.json(client);
  });
  api.get('/firms/:firmId/members', async (_req, res) => {
    const actor: Membership = res.locals.member;
    requireManager(actor);
    const members = await db.collection<Membership>('memberships')
      .find({ firmId: actor.firmId, active: true }).toArray();
    const users = await db.collection('user').find(
      { _id: { $in: members.map(m => new ObjectId(m.userId)) } },
      { projection: { name: 1, email: 1 } },
    ).toArray();
    const byId = new Map(users.map(u => [u._id.toString(), u]));
    res.json(members.map(m => ({
      _id: m._id, name: byId.get(m.userId)?.name, email: byId.get(m.userId)?.email,
      role: m.role, assignedClientIds: m.assignedClientIds,
    })));
  });
  api.put('/firms/:firmId/members/:memberId/clients', async (req, res) => {
    const body = z.strictObject({ clientIds: z.array(z.string()).max(1000) }).parse(req.body);
    await assign(db, res.locals.member, objectId(req.params.memberId), body.clientIds.map(objectId));
    res.json({ ok: true });
  });

  api.use('/firms/:firmId/clients/:clientId/documents', documentRoutes(mongo, budgetMiB, wake));

  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
    else if (err.type === 'entity.too.large') res.status(413).json({
      error: _req.path.endsWith('/documents') ? 'File exceeds the 5 MiB limit.' : 'Request is too large.',
    });
    else if (err.type === 'encoding.unsupported') res.status(415).json({error: 'Send uncompressed data.'});
    else if (err instanceof z.ZodError || err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Check the required fields and try again.' });
    } else if (err instanceof APIError && err.statusCode < 500) {
      res.status(err.statusCode).json({ error: err.statusCode === 401
        ? 'Email or password is incorrect.' : 'Account request failed. Check your details or sign in.' });
    } else res.status(500).json({ error: 'Request failed. Please try again.' });
  };
  api.use(errors);
  return api;
}
