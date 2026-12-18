import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
try {
  writeFileSync(new URL('../.env', import.meta.url),
    template.replace(/^(BETTER_AUTH_SECRET|WORKER_WAKE_SECRET)=$/gm, key => key + randomBytes(32).toString('hex')),
    { flag: 'wx', mode: 0o600 });
  console.log('Local .env created.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const file = new URL('../.env', import.meta.url);
  if (!/^\s*(?:export\s+)?WORKER_WAKE_SECRET\s*=/m.test(readFileSync(file, 'utf8'))) {
    appendFileSync(file, '\nWORKER_WAKE_SECRET=' + randomBytes(32).toString('hex') + '\n');
    console.log('Added a worker wake secret to the existing .env.');
  } else console.log('Kept the existing .env.');
}
