'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');

const dir = mkdtempSync(join(tmpdir(), 'meinqueue-preview-'));
process.env.DB_PATH = join(dir, 'preview.db');
process.env.SESSION_SECRET = randomBytes(32).toString('hex');
process.env.SEED_PASSCODE = 'demo1234';
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

async function main() {
  execFileSync(process.execPath, [require.resolve('../server/seed')], { stdio: 'ignore' });
  const server = require('../server/index');
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    for (const [path, pattern] of [
      ['/', /MeInQueue/i], ['/join/sharp-cuts', /<html/i],
      ['/api/orgs/sharp-cuts', /Sharp Cuts/], ['/t/DEMO', /queue-alerts.mjs/],
      ['/js/queue-alerts.mjs', /export function queueAlerts/],
    ]) {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200, path);
      assert.match(await res.text(), pattern);
    }
    console.log('Preview smoke checks passed');
    if (process.argv.includes('--check')) return stop();
    console.log('Open ' + base + '/join/sharp-cuts (expires in 30 minutes)');
    setTimeout(stop, 30 * 60 * 1000).unref();
  } catch (error) {
    stop();
    throw error;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
