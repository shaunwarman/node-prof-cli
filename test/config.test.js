import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hostLabel, outputName, parseBytes, parseDuration } from '../src/config.js';
import { formatBytes, formatMs, formatUptime, table } from '../src/format.js';

test('parseDuration accepts units and bare seconds', () => {
  assert.equal(parseDuration('30s'), 30_000);
  assert.equal(parseDuration('2m'), 120_000);
  assert.equal(parseDuration('1500ms'), 1500);
  assert.equal(parseDuration('0.5h'), 1_800_000);
  assert.equal(parseDuration('45'), 45_000);
  assert.equal(parseDuration(3), 3_000);
  assert.throws(() => parseDuration('soon'), /Invalid duration/);
});

test('parseBytes accepts binary units', () => {
  assert.equal(parseBytes('2G'), 2 * 1024 ** 3);
  assert.equal(parseBytes('512M'), 512 * 1024 ** 2);
  assert.equal(parseBytes('32768'), 32768);
  assert.equal(parseBytes('1.5gb'), 1.5 * 1024 ** 3);
  assert.throws(() => parseBytes('lots'), /Invalid size/);
});

test('outputName sanitises the host and stamps the time', () => {
  const date = new Date('2026-09-17T10:20:30Z');
  assert.equal(
    outputName(undefined, 42, 'cpuprofile', date),
    'local-42-2026-09-17T10-20-30.cpuprofile',
  );
  assert.equal(
    outputName('deploy@10.0.0.5', 7, 'heapsnapshot', date),
    '10.0.0.5-7-2026-09-17T10-20-30.heapsnapshot',
  );
  assert.equal(hostLabel('user@my host!'), 'my_host_');
  assert.equal(hostLabel('alias'), 'alias');
});

test('formatters', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(3 * 1024 ** 3), '3.0 GB');
  assert.equal(formatMs(250), '250 ms');
  assert.equal(formatMs(90_000), '1m 30s');
  assert.equal(formatUptime(3_723_000), '1h 02m');
  assert.equal(formatUptime(2 * 86_400_000), '2d 0h');
  const out = table(
    [{ a: 'x', b: 12 }],
    [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B', align: 'right' },
    ],
  );
  assert.equal(out, 'A   B\n-  --\nx  12', 'right-aligned header pads to the column width');
});
