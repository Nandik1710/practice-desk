import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';
import { readConfig } from '../backend/dist/config.js';
import { generateAccounts, seed } from '../backend/dist/seed.js';

const config = readConfig(process.env);
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/practice_desk\?/.test(config.MONGODB_URI)) {
  throw new Error('This fixture command is limited to the local practice_desk database.');
}
const mongo = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 4000 });
const file = new URL('../.local/demo-accounts.json', import.meta.url);
mkdirSync(new URL('.', file), { recursive: true, mode: 0o700 });
try {
  writeFileSync(file, JSON.stringify(generateAccounts(), null, 2), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
try {
  await seed(mongo, config.BETTER_AUTH_SECRET, JSON.parse(readFileSync(file, 'utf8')));
  console.log('Demo ready. Private logins are in .local/demo-accounts.json.');
} catch (error) {
  console.error('Demo setup failed. Check the local replica set and account file.', error.codeName ?? error.name);
  process.exitCode = 1;
} finally {
  await mongo.close();
}
