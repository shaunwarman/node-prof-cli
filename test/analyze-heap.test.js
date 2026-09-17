import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  aggregateHeapSnapshot,
  diffHeapSnapshots,
  summarizeHeapSnapshot,
} from '../src/analyze/heapsnapshot.js';
import { FIXTURES } from './helpers.js';

const tiny = path.join(FIXTURES, 'tiny.heapsnapshot');
const tinyB = path.join(FIXTURES, 'tiny-b.heapsnapshot');

test('aggregates a tiny snapshot by class with correct counts and sizes', async () => {
  const summary = await aggregateHeapSnapshot(tiny);
  assert.equal(summary.nodeCount, 5);
  assert.equal(summary.totalSelfSize, 120);
  const byName = Object.fromEntries(summary.classes.map((c) => [c.name, c]));
  assert.deepEqual(byName.Widget, { name: 'Widget', count: 2, selfSize: 80 });
  assert.deepEqual(byName['(string)'], { name: '(string)', count: 1, selfSize: 24 });
  assert.deepEqual(byName['onTick()'], { name: 'onTick()', count: 1, selfSize: 16 });
  assert.equal(byName[''].count, 1, 'synthetic root keeps its (empty) name');
  assert.equal(summary.classes[0].name, 'Widget', 'sorted by shallow size');
});

test('the streaming parser is chunk-boundary safe', async () => {
  const whole = await aggregateHeapSnapshot(tiny);
  for (const readChunkSize of [1, 7, 16, 33]) {
    const chunked = await aggregateHeapSnapshot(tiny, { readChunkSize });
    assert.deepEqual(chunked.classes, whole.classes, `chunk size ${readChunkSize}`);
  }
});

test('summarize honours top and diff reports deltas sorted by size change', async () => {
  const summary = await summarizeHeapSnapshot(tiny, { top: 2 });
  assert.equal(summary.classes.length, 2);
  assert.equal(summary.classCount, 4);

  const diff = await diffHeapSnapshots(tiny, tinyB);
  const byName = Object.fromEntries(diff.rows.map((r) => [r.name, r]));
  assert.equal(byName.Widget.countDelta, 1);
  assert.equal(byName.Widget.sizeDelta, 40);
  assert.equal(byName.Gadget.countA, 0);
  assert.equal(byName.Gadget.countB, 1);
  assert.equal(byName['onTick()'].countDelta, -1);
  assert.equal(diff.rows[0].name, 'Widget');
});

test('rejects files that are not heap snapshots', async () => {
  await assert.rejects(
    aggregateHeapSnapshot(path.join(FIXTURES, 'tiny.cpuprofile')),
    /Not a heap snapshot/,
  );
});
