import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import type { MongoClient } from 'mongodb';

export function createIdentity(mongo: MongoClient, secret: string, origin: string) {
  return betterAuth({
    baseURL: origin,
    secret,
    database: mongodbAdapter(mongo.db(), { client: mongo }),
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },
    user: { additionalFields: { practiceName: { type: 'string', required: false } } },
    session: { cookieCache: { enabled: false }, expiresIn: 7 * 24 * 3600 },
    advanced: { useSecureCookies: origin.startsWith('https:') },
    logger: { disabled: true },
  });
}
