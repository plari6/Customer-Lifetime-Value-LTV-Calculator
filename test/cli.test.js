import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ltv.js');
const cleanEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LTV_SKIP_DOTENV: '1', NO_COLOR: '1' };

test('CLI: demo -> customers -> export -> report -> import dry run', { timeout: 180_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'ltv-cli-'));
  const ltv = (...args) => run(process.execPath, [BIN, '--db-dir', 'db', ...args], { cwd, env: cleanEnv });

  const demo = await run(process.execPath, [BIN, '--db-dir', 'db', 'demo', '--customers', '300', '--no-ai', '--out', 'r.html'], { cwd, env: cleanEnv });
  assert.match(demo.stdout, /Imported \d+ orders for 300 customers/);
  assert.match(demo.stdout, /VIP slipping/);
  assert.ok((await stat(path.join(cwd, 'r.html'))).size > 150_000, 'report has Chart.js inlined');

  const vips = await ltv('customers', '--segment', 'vip', '--limit', '3');
  assert.match(vips.stdout, /Customer\s+Email\s+Segment/);
  assert.equal(vips.stdout.trim().split('\n').length, 4);

  await ltv('export', '--format', 'csv', '--out', 'all.csv');
  const csv = await readFile(path.join(cwd, 'all.csv'), 'utf8');
  assert.match(csv, /^customer_id,email/);

  const rep = await ltv('report', '--no-ai', '--out', 'x.html', '--title', 'Acme');
  assert.match(rep.stdout, /Report written/);
  assert.match(await readFile(path.join(cwd, 'x.html'), 'utf8'), /<title>Acme<\/title>/);

  const dry = await ltv('import', 'data/demo-orders.csv', '--dry-run');
  assert.match(dry.stdout, /Format: generic/);

  const seg = await ltv('segments');
  assert.match(seg.stdout, /Win back within 48 hours/);

  const doc = await ltv('doctor');
  assert.match(doc.stdout, /Database\s+pglite/);
  assert.match(doc.stdout, /AI models\s+0\//);

  await assert.rejects(ltv('customer', 'nobody@example.com'), /customer not found/);
});
