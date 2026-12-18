import { MongoClient } from 'mongodb';
import { createApp } from './app.js';
import { readConfig } from './config.js';
import { createApi } from './api.js';
import { ensureSchema } from './schema.js';
import { createWake } from './wake.js';

function start() {
  const config = readConfig(process.env);
  let client: MongoClient;
  try {
    client = new MongoClient(config.MONGODB_URI, {
      serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000, maxPoolSize: 10,
    });
  } catch {
    throw new Error('Invalid MONGODB_URI');
  }
  let initialized: Promise<void> | undefined;
  const wake = createWake(config.WORKER_WAKE_URL, config.WORKER_WAKE_SECRET);
  let api: ReturnType<typeof createApi> | undefined;
  async function ready() {
    // Retry a failed initial connection and reuse the pool once connected.
    await client.connect();
    const reply = await client.db().command({ hello: 1 }, { timeoutMS: 2500 });
    if (!reply.setName || !reply.isWritablePrimary) return false;
    initialized ??= ensureSchema(client.db()).then(async () => {
      if (await client.db().collection('jobs').findOne(
        {status: {$in: ['Queued','Processing']}}, {projection: {_id: 1}})) wake();
    }).catch(error => {
      initialized = undefined;
      console.error('Database schema initialization failed', error.codeName ?? error.name);
      throw error;
    });
    await initialized;
    return true;
  }
  const app = createApp(ready, (req, res, next) => {
    // Better Auth initializes its MongoDB indexes at construction time.
    api ??= createApi(client, config.BETTER_AUTH_SECRET,
      config.APP_ORIGIN ?? 'http://127.0.0.1:' + config.PORT, config.ORIGINAL_BUDGET_MIB, wake);
    api(req, res, next);
  });
  const server = app.listen(config.PORT, '0.0.0.0', () => {
    void ready().catch(() => {});
    console.log('Practice Desk listening on port ' + config.PORT);
  });
  function stop() {
    server.close(() => void client.close());
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  start();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Startup failed');
  process.exitCode = 1;
}
