import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { cpuProfile } from '../src/capture/cpu.js';
import { takeHeapSnapshot } from '../src/capture/heap.js';
import { allocationSample } from '../src/capture/sample.js';
import { heapStats } from '../src/capture/stats.js';
import { closeInspector, discover, ensureOpen } from '../src/inspector.js';
import { createHost } from '../src/remote/host.js';
import { spawnTarget, tmpDir } from './helpers.js';

let target;
let dir;
before(async () => {
  target = await spawnTarget();
  dir = await tmpDir();
});
after(() => target.stop());

test('ensureOpen signals SIGUSR1 once and identifies the pid; captures all three kinds', async () => {
  const remote = createHost();
  const first = await ensureOpen(remote, target.pid, { port: target.port });
  assert.equal(first.opened, true, 'this run opened the inspector');
  assert.equal(first.info.pid, target.pid);
  assert.match(first.info.version, /^v\d+/);
  try {
    const stats = await heapStats(first.session, { rssBytes: 123, threshold: 10 * 1024 ** 3 });
    assert.equal(stats.pid, target.pid);
    assert.ok(stats.heapUsedBytes > 0 && stats.heapTotalBytes >= stats.heapUsedBytes);
    assert.equal(stats.safeForFullSnapshot, true);

    const heapFile = path.join(dir, 'a.heapsnapshot');
    const progress = [];
    const heap = await takeHeapSnapshot(first.session, {
      outFile: heapFile,
      onProgress: (done, total) => progress.push([done, total]),
    });
    const snapshot = JSON.parse(await readFile(heapFile, 'utf8'));
    assert.deepEqual(snapshot.snapshot.meta.node_fields.slice(0, 4), [
      'type',
      'name',
      'id',
      'self_size',
    ]);
    assert.ok(snapshot.nodes.length > 1000);
    assert.ok(snapshot.strings.includes('Leaky'), 'fixture class is in the snapshot');
    assert.equal(heap.bytes, Buffer.byteLength(await readFile(heapFile, 'utf8')));
    assert.ok(
      progress.length > 0 && progress.at(-1)[0] === progress.at(-1)[1],
      'progress reached 100%',
    );

    const cpuFile = path.join(dir, 'a.cpuprofile');
    const cpu = await cpuProfile(first.session, {
      outFile: cpuFile,
      durationMs: 600,
      intervalUs: 500,
    });
    const profile = JSON.parse(await readFile(cpuFile, 'utf8'));
    assert.ok(
      Array.isArray(profile.nodes) &&
        profile.samples.length > 50 &&
        profile.timeDeltas.length === profile.samples.length,
    );
    assert.ok(profile.nodes.some((n) => n.callFrame.functionName === 'hotLoop'));
    assert.equal(cpu.stoppedEarly, false);

    const sampleFile = path.join(dir, 'a.heapprofile');
    const sample = await allocationSample(first.session, {
      outFile: sampleFile,
      durationMs: 600,
      samplingIntervalBytes: 1024,
    });
    const heapProfile = JSON.parse(await readFile(sampleFile, 'utf8'));
    assert.ok(heapProfile.head.callFrame);
    assert.ok(sample.sampledBytes > 0, 'the fixture allocates constantly');
  } finally {
    // Second ensureOpen must find it already open and not signal again.
    const second = await ensureOpen(remote, target.pid, { port: target.port });
    assert.equal(second.opened, false);
    second.session.close();
    const closed = await closeInspector(first.session, { endpoint: first.endpoint });
    assert.equal(closed.closed, true, closed.detail);
    assert.equal(await discover(first.endpoint), null, 'port refuses after close');
    assert.equal(target.child.exitCode, null, 'target survived');
  }
});

test('cpu profile stops early on abort and still writes a file', async () => {
  const remote = createHost();
  const { session, endpoint } = await ensureOpen(remote, target.pid, { port: target.port });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const result = await cpuProfile(session, {
      outFile: path.join(dir, 'early.cpuprofile'),
      durationMs: 10_000,
      intervalUs: 1000,
      signal: controller.signal,
    });
    assert.equal(result.stoppedEarly, true);
    assert.ok(Date.now() - started < 3000);
    assert.ok(result.samples > 0);
  } finally {
    await closeInspector(session, { endpoint });
  }
});
