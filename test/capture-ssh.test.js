import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { takeHeapSnapshot } from '../src/capture/heap.js';
import { closeInspector, ensureOpen } from '../src/inspector.js';
import { describePid, listProcesses } from '../src/procs.js';
import { createHost } from '../src/remote/host.js';
import { portAccepts } from '../src/remote/tunnel.js';
import { fakeSsh, runCli, spawnTarget, tmpDir } from './helpers.js';

let target;
let dir;
let ssh;
before(async () => {
  target = await spawnTarget();
  dir = await tmpDir();
  ssh = await fakeSsh();
});
after(() => target.stop());

test('remote flow through a tunnel: exec, signal, discover, capture, close', async () => {
  const remote = createHost({
    host: 'fake@localhost',
    sshOpts: ['StrictHostKeyChecking=no'],
    sshBinary: ssh.sshBinary,
  });
  assert.equal(remote.user, 'fake');
  const proc = await describePid(remote, target.pid);
  assert.equal(proc.isNode, true);

  const { session, endpoint, opened, info } = await ensureOpen(remote, target.pid, {
    port: target.port,
  });
  assert.equal(opened, true);
  assert.equal(info.pid, target.pid);
  assert.notEqual(endpoint.port, target.port, 'traffic goes through the local tunnel end');
  const outFile = path.join(dir, 'remote.heapsnapshot');
  await takeHeapSnapshot(session, { outFile });
  assert.ok((await readFile(outFile, 'utf8')).includes('"snapshot"'));
  const closed = await closeInspector(session, { endpoint });
  assert.equal(closed.closed, true, closed.detail);
  const localPort = endpoint.port;
  await endpoint.close();
  assert.equal(await portAccepts(localPort), false, 'tunnel process is gone');
});

test('the tunnel is compressed by default and not with compress: false', async () => {
  const logFile = path.join(dir, 'ssh.log');
  process.env.FAKE_SSH_LOG = logFile;
  try {
    const compressed = createHost({ host: 'fake@localhost', sshBinary: ssh.sshBinary });
    const endpoint = await compressed.openInspectorPort(target.port);
    await endpoint.close();
    const plain = createHost({ host: 'fake@localhost', sshBinary: ssh.sshBinary, compress: false });
    const endpoint2 = await plain.openInspectorPort(target.port);
    await endpoint2.close();
    const [first, second] = (await readFile(logFile, 'utf8')).trim().split('\n');
    assert.match(first, /-N .*-o Compression=yes .*-L 127\.0\.0\.1:\d+:127\.0\.0\.1:/);
    assert.doesNotMatch(second, /Compression=yes/);
  } finally {
    delete process.env.FAKE_SSH_LOG;
    await rm(logFile, { force: true });
  }
});

test('ssh failures surface as errors, not hangs', async () => {
  const remote = createHost({ host: 'fail@nowhere', sshBinary: ssh.sshBinary });
  await assert.rejects(
    describePid(remote, 1),
    /ssh to fail@nowhere failed: ssh: Could not resolve/,
  );
  await assert.rejects(remote.openInspectorPort(9229), /ssh tunnel to fail@nowhere failed/);
});

test('listProcesses over ssh falls back to ps and flags node processes', async () => {
  const remote = createHost({ host: 'fake@localhost', sshBinary: ssh.sshBinary });
  const { rows } = await listProcesses(remote);
  const mine = rows.find((row) => row.pid === target.pid);
  assert.ok(mine, 'fixture target listed');
  assert.equal(mine.source, 'ps');
  assert.ok(mine.rssBytes > 0);
});

test('CLI end to end with --host and --json', async () => {
  const outDir = await tmpDir();
  const result = await runCli(
    [
      'cpu',
      String(target.pid),
      '--host',
      'fake@localhost',
      '--port',
      String(target.port),
      '--duration',
      '300ms',
      '--out',
      outDir,
      '--json',
    ],
    { env: { PATH: `${ssh.binDir}:${process.env.PATH}` } },
  );
  assert.equal(result.code, 0, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.pid, target.pid);
  assert.equal(json.host, 'fake@localhost');
  assert.ok(json.file.startsWith(outDir));
  assert.match(
    path.basename(json.file),
    /^localhost-\d+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.cpuprofile$/,
  );
  assert.equal(json.inspector.opened, true);
  assert.equal(json.inspector.closed, true);
  assert.equal(target.child.exitCode, null, 'target survived');
});
