import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { summarizeCpuProfile } from '../src/analyze/cpuprofile.js';
import { FIXTURES } from './helpers.js';

test('self time comes from sample deltas and total time from the tree', async () => {
  const result = await summarizeCpuProfile(path.join(FIXTURES, 'tiny.cpuprofile'));
  assert.equal(result.durationMs, 4);
  assert.equal(result.samples, 4);
  const byName = Object.fromEntries(result.rows.map((r) => [r.name.split(' ')[0], r]));
  // samples: work(1ms), inner(1ms), inner(1ms), idle(last: endTime - 4000 = 1ms)
  assert.equal(byName.inner.selfMs, 2);
  assert.equal(byName.work.selfMs, 1);
  assert.equal(byName.work.totalMs, 3, 'work includes inner');
  assert.equal(byName['(idle)'].selfMs, 1);
  assert.equal(result.rows[0].name, 'inner …/app/lib/work.js:21');
  assert.equal(byName.inner.selfPercent, 50);
});
