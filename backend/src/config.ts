import { z } from 'zod';

const schema = z.object({
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\/\S+$/),
  BETTER_AUTH_SECRET: z.string().trim().min(32),
  APP_ORIGIN: z.url({ protocol: /^https?$/ }).transform(url => new URL(url).origin).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ORIGINAL_BUDGET_MIB: z.coerce.number().int().min(1).max(100000).default(150),
  WORKER_WAKE_SECRET: z.string().min(32),
  WORKER_WAKE_URL: z.url().refine(value => {
    const url = new URL(value);
    return url.pathname === '/wake' && !url.search && !url.hash && !url.username && !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['worker', 'localhost', '127.0.0.1'].includes(url.hostname)));
  }).default('http://127.0.0.1:8000/wake'),
});

export function readConfig(env: NodeJS.ProcessEnv) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path[0]);
    throw new Error('Missing or invalid configuration: ' + fields.join(', '));
  }
  return result.data;
}
