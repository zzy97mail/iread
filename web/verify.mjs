// Run from the workspace root. Only use an isolated, temporary database.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
const probe = createServer();
await new Promise((resolve, reject) => probe.on('error', reject).listen(0, '127.0.0.1', resolve));
const addr = `127.0.0.1:${probe.address().port}`;
await new Promise(resolve => probe.close(resolve));
const data = mkdtempSync(join(tmpdir(), 'iread-check-'));
const url = `http://${addr}`;
const server = spawn(resolve(process.argv[2]), ['-addr', addr, '-data', data, '-admin-password', 'disposable-admin-password'], { stdio: 'inherit', windowsHide: true, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('IREAD_'))) });
try {
  let up = false;
  for (let i = 0; i < 40; i++) {
    if (server.exitCode !== null) throw Error(`Server exited ${server.exitCode}`);
    const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response?.ok) { up = true; break; }
    await delay(200);
  }
  if (!up) throw Error('Server readiness timeout');
  for (const suite of ['formats-smoke', 'clock-smoke', 'smoke', 'admin-smoke', 'v09-smoke', 'v10-smoke', 'guest-smoke', 'sync-smoke', 'data-smoke', 'library-smoke', 'mobi-smoke', 'mobile-smoke', 'home-smoke', 'stats-smoke', 'upload-smoke', 'remote-read-smoke', 'pdf-smoke', 'security-smoke', 'content-smoke', 'reliability-smoke', 'reader-smoke', 'words-smoke', 'v019-smoke']) {
    const test = spawnSync(process.execPath, [`web/${suite}.mjs`], { stdio: 'inherit', timeout: 90000, env: { ...process.env, IREAD_TEST_URL: url } });
    if (test.error) throw test.error;
    if (test.status !== 0) throw Error(`${suite} failed (${test.status})`);
  }
} finally { server.kill(); }
