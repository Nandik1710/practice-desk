import express from 'express';
import { fileURLToPath } from 'node:url';

const frontend = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));

export function createApp(isReady: () => Promise<boolean>, api?: express.RequestHandler) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'alive' });
  });
  app.get('/ready', async (_req, res) => {
    const ready = await isReady().catch(() => false);
    res.status(ready ? 200 : 503).set('Cache-Control', 'no-store')
      .json({ status: ready ? 'ready' : 'unavailable' });
  });
  if (api) app.use('/api', async (_req, res, next) => {
    if (await isReady().catch(() => false)) return next();
    res.status(503).json({ error: 'Database unavailable. Retry shortly.' });
  }, api);
  app.use(express.static(frontend));
  return app;
}
