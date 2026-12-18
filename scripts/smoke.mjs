import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function checkServices(web, worker, online = true) {
  for (const service of [web, worker].filter(Boolean)) {
    for (const path of ['/health', '/ready']) {
      const url = service + path;
      const down = path === '/ready' && !online;
      const status = path === '/health' ? 'alive' : down ? 'unavailable' : 'ready';
      const deadline = Date.now() + 45000;
      for (;;) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
          const response = await fetch(url, { signal: controller.signal });
          assert.equal(response.status, down ? 503 : 200, url);
          assert.deepEqual(await response.json(), { status });
          console.log(url, response.status, status);
          break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await delay(750);
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }
  const page = await fetch(web);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Practice Desk/);
  const scripts = [...html.matchAll(/<script[^>]+src="(\/assets\/[^"]+\.js)"/g)];
  assert.ok(scripts.length, 'Expected a production script');
  for (const [, path] of scripts) {
    const asset = await fetch(web + path);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    const bundle = await asset.text();
    assert.ok(bundle.includes('Practice Desk'));
    if (process.env.BETTER_AUTH_SECRET) assert.ok(!bundle.includes(process.env.BETTER_AUTH_SECRET));
  }
  console.log('Express served the React page and production bundle.');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkServices('http://127.0.0.1:' + (process.env.WEB_PORT || 3000),
                      'http://127.0.0.1:' + (process.env.WORKER_PORT || 8000));
}
