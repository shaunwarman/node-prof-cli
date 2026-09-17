import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

import {
  isNodeProcess,
  isPm2Daemon,
  parseEtime,
  parsePm2Jlist,
  parsePs,
  requireNodePid,
} from '../src/procs.js';
import { createHost } from '../src/remote/host.js';

test('parsePm2Jlist tolerates banners and maps the fields the ps command shows', () => {
  const now = 1_000_000;
  const text = [
    '>>>> In-memory PM2 is out-of-date, do:',
    '>>>> $ pm2 update',
    JSON.stringify([
      {
        pid: 100,
        name: 'web',
        pm_id: 0,
        monit: { memory: 2048, cpu: 1 },
        pm2_env: {
          status: 'online',
          pm_uptime: now - 5000,
          exec_mode: 'cluster_mode',
          restart_time: 3,
        },
      },
      { pid: 0, name: 'stopped', pm_id: 1, monit: { memory: 0 }, pm2_env: { status: 'stopped' } },
      {
        pid: 101,
        name: 'bree',
        pm_id: 2,
        monit: { memory: 4096 },
        pm2_env: {
          status: 'online',
          pm_uptime: now - 60000,
          exec_mode: 'fork_mode',
          restart_time: 0,
        },
      },
    ]),
  ].join('\n');
  const rows = parsePm2Jlist(text, now);
  assert.deepEqual(
    rows.map((r) => r.pid),
    [100, 0, 101],
  );
  assert.equal(rows[0].execMode, 'cluster');
  assert.equal(rows[0].uptimeMs, 5000);
  assert.equal(rows[0].restarts, 3);
  assert.equal(rows[1].uptimeMs, undefined);
  assert.throws(() => parsePm2Jlist('no json here'), /no JSON array/);
});

test('parsePs handles Linux and macOS etime forms and finds node by executable', () => {
  const rows = parsePs(
    [
      '  1234 deploy   512000 2-03:04:05 node /home/deploy/n/bin/node /var/www/production/current/web.js',
      '  1235 deploy   1024   05:06 /usr/local/bin/node /home/x/PM2 v5.4.3: God Daemon (/home/deploy/.pm2)',
      '  1236 root     100    01:02:03 nginx nginx: master process',
      '  1237 deploy   2000   00:09 node20 /usr/bin/node20 app.js',
    ].join('\n'),
  );
  assert.equal(rows.length, 4);
  assert.equal(rows[0].uptimeMs, ((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000);
  assert.equal(rows[1].uptimeMs, (5 * 60 + 6) * 1000);
  assert.equal(rows[0].rssBytes, 512000 * 1024);
  assert.deepEqual(rows.map(isNodeProcess), [true, true, false, true]);
  assert.deepEqual(rows.map(isPm2Daemon), [false, true, false, false]);
  assert.equal(parseEtime('nonsense'), undefined);
});

test('requireNodePid refuses a non-Node pid before any signal', async () => {
  const decoy = spawn('sleep', ['30']);
  try {
    await assert.rejects(requireNodePid(createHost(), decoy.pid), /is "sleep", not a Node process/);
    assert.equal(decoy.exitCode, null, 'decoy untouched');
  } finally {
    decoy.kill();
  }
  await assert.rejects(requireNodePid(createHost(), 999_999), /pid 999999 not found/);
});
