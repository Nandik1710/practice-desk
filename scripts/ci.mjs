import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { existsSync } from 'node:fs';
import { checkServices } from './smoke.mjs';

// Use a unique Compose project and dynamic loopback ports, even when the dev stack is running.
const project = 'desk-ci-' + randomBytes(6).toString('hex');
const liveVision = process.env.DESK_LIVE_VISION === '1';
const key = liveVision && (process.env.GEMINI_API_KEY ||
  (existsSync('.env') && parseEnv(readFileSync('.env', 'utf8')).GEMINI_API_KEY));
if (liveVision && (!key || !process.env.DESK_FIXTURES)) {
  throw new Error('Live vision requires GEMINI_API_KEY and the synthetic DESK_FIXTURES directory.');
}
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
const env = {
  ...process.env, WEB_PORT: '0', WORKER_PORT: '0', MONGO_PORT: '0',
  ORIGINAL_BUDGET_MIB: '6',
  GEMINI_API_KEY: key || '',
  WORKER_WAKE_SECRET: randomBytes(32).toString('hex'),
  APP_ORIGIN: 'http://127.0.0.1:3000', // API tests run inside the web container.
};

function compose(args, options = {}) {
  return execFileSync('docker', ['compose', '-f', 'compose.yaml', '-p', project, ...args],
    { env, stdio: 'inherit', encoding: 'utf8', ...options });
}

function origin(service, port) {
  const address = compose(['port', service, port], { stdio: 'pipe' }).trim();
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Expected a loopback port');
  return 'http://' + address;
}

try {
  compose(['build']);
  compose(['up', '-d', '--no-deps', 'web', 'worker']);
  const web = origin('web', '3000');
  const worker = origin('worker', '8000');
  await checkServices(web, worker, false);
  compose(['up', '-d', '--wait', '--wait-timeout', '120', 'mongo']);
  await checkServices(web, worker);
  compose(['exec', '-T', 'web', 'node', '--input-type=module'], {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: readFileSync(new URL('./transactions.mjs', import.meta.url)),
  });
  compose(['exec', '-T', 'web', 'node', '--input-type=module'], {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: readFileSync(new URL('./identity.mjs', import.meta.url)),
  });
  compose(['exec', '-T', 'worker', 'python', '-c', [
    'from contract import read_version',
    'from pymongo import MongoClient',
    'import os',
    'db = MongoClient(os.environ["MONGODB_URI"]).get_default_database()',
    'c = db.clients.find_one()',
    'assert read_version(db, c["firmId"], c["_id"]) == 0',
    'print("Python verified a workspace created by Node.")',
  ].join('\n')]);
  compose(['stop', 'worker']);
  const uploads = readFileSync(new URL('./uploads.mjs', import.meta.url));
  compose(['exec', '-T', 'web', 'node', '--input-type=module'], {
    stdio: ['pipe', 'inherit', 'inherit'], input: uploads,
  });
  compose(['restart', 'web']);
  // Docker can assign a new ephemeral loopback port on restart.
  await checkServices(origin('web', '3000'), null);
  compose(['exec', '-T', '-e', 'CHECK_RESTART=yes', 'web', 'node', '--input-type=module'], {
    stdio: ['pipe', 'inherit', 'inherit'], input: uploads,
  });
  compose(['start', 'worker']);
  await checkServices(origin('web', '3000'), origin('worker', '8000'));
  compose(['exec', '-T', 'worker', 'python', '-'], {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: readFileSync(new URL('./recovery.py', import.meta.url)),
  });
  const fixtures = {};
  if (process.env.DESK_FIXTURES) {
    // T12 exercises the small storage limit first. Leave room for the scan suite.
    env.ORIGINAL_BUDGET_MIB = '24';
    compose(['up', '-d', '--no-deps', '--force-recreate', 'web']);
    await checkServices(origin('web', '3000'), null);
    for (const [key, path] of Object.entries({
      timber: '01_Juniper_Transit/02_timber_handwritten_scan.pdf',
      receipt: '04_OCR_And_Recovery/03_scanned_invoice.png',
      rotated: '04_OCR_And_Recovery/timber_invoice_handwritten_rotated.jpg',
      northbay: '04_OCR_And_Recovery/01_text_invoice.pdf',
      gst: '02_Meridian_Venue_Works/04_GST_sectionwise_invoice_register.pdf',
      supplier: '02_Meridian_Venue_Works/01_steel_distributor_invoice.pdf',
      credit: '02_Meridian_Venue_Works/02_credit_note_with_original_reference.pdf',
      packet: '03_Cedar_Fulfilment/03_mixed_packet_handwritten_receiving_log.pdf',
      agreement: '03_Cedar_Fulfilment/02_vendor_agreement_24_pages.pdf',
      steel: '01_Juniper_Transit/01_steel_tax_invoice.pdf',
      footwear: '01_Juniper_Transit/03_safety_footwear_invoice.pdf',
    })) fixtures[key] = readFileSync(join(process.env.DESK_FIXTURES, path)).toString('base64');
  }
  compose(['exec', '-T', 'web', 'node', '--input-type=module'], {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: 'const liveVision = ' + liveVision + ';\nconst fixtures = ' + JSON.stringify(fixtures) + ';\n' +
      readFileSync(new URL('./digital.mjs', import.meta.url), 'utf8'),
  });
} finally {
  compose(['down', '--volumes']);
}
