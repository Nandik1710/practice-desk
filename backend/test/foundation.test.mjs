import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config.js';

test('invalid config fails closed without exposing credentials', () => {
  const marker = randomBytes(18).toString('hex');
  const uri = 'mongodb://test:' + marker + '@127.0.0.1:27017/desk';
  const env = { ...process.env, MONGODB_URI: uri, WORKER_WAKE_SECRET: marker };
  delete env.BETTER_AUTH_SECRET;
  const result = spawnSync(process.execPath, ['dist/server.js'], { env, encoding: 'utf8', timeout: 8000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BETTER_AUTH_SECRET/);
  assert.ok(!(result.stdout + result.stderr).includes(marker));
  assert.throws(() => readConfig({ ...env, PORT: '65536', BETTER_AUTH_SECRET: marker }), /PORT/);
  assert.equal(readConfig({ ...env, BETTER_AUTH_SECRET: marker }).PORT, 3000);
});

test('client assets contain no server configuration or CI secret', () => {
  const dist = '../frontend/dist';
  const assets = readdirSync(dist, {recursive: true}).filter(f => /\.(js|css|html|map)$/.test(f));
  assert.ok(assets.some(f => f.endsWith('.js')));
  for (const file of assets) {
    const data = readFileSync(join(dist, file), 'utf8');
    assert.doesNotMatch(data, /MONGODB_URI|BETTER_AUTH_SECRET|WORKER_WAKE_SECRET|GEMINI_API_KEY|mongodb(?:\+srv)?:\/\//);
    for (const key of ['BETTER_AUTH_SECRET', 'MONGODB_URI', 'GEMINI_API_KEY']) {
      if (process.env[key]) assert.ok(!data.includes(process.env[key]), file + ' includes ' + key);
    }
  }
});

test('readiness can recover independently of liveness', async t => {
  let ready = false;
  const server = createApp(async () => {
    if (!ready) throw new Error('sensitive detail');
    return true;
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(url + '/ready');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
  assert.equal((await fetch(url + '/health')).status, 200);
  ready = true;
  assert.equal((await fetch(url + '/ready')).status, 200);
});
