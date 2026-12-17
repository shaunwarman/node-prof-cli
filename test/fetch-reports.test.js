import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { FIXTURES, fakeSsh, runCli, tmpDir } from './helpers.js';

const REPORT = path.join(FIXTURES, 'report-oom.json');

async function setup() {
  const dir = await tmpDir();
  // fake-ssh runs commands on this machine, so the "remote" directory is a local one.
  const remote = path.join(dir, 'node-reports');
  await mkdir(remote);
  const names = [
    'report.20261104.100000.111.0.001.json',
    'report.20261104.120000.222.0.001.json',
    'report.20261104.164821.208257.0.001.json',
  ];
  for (const [index, name] of names.entries()) {
    await copyFile(REPORT, path.join(remote, name));
    const when = new Date(Date.UTC(2026, 10, 4, 10 + index));
    await utimes(path.join(remote, name), when, when);
  }
  // Things that must not be fetched.
  await writeFile(path.join(remote, 'notes.txt'), 'not a report');
  await writeFile(path.join(remote, 'report.partial.txt'), 'wrong extension');

  const ssh = await fakeSsh();
  const fleetFile = path.join(dir, 'fleet.json');
  await writeFile(
    fleetFile,
    JSON.stringify({
      version: 1,
      hosts: {
        'api-1': { roles: ['api'], ssh: 'fake@localhost' },
        'api-gone': { roles: ['api'], ssh: 'fail@nowhere' },
      },
    }),
  );
  const out = path.join(dir, 'out');
  const env = { PATH: `${ssh.binDir}:${process.env.PATH}` };
  const run = (...args) =>
    runCli(
      ['fetch', 'reports', '--fleet', fleetFile, '--remote-dir', remote, '--out', out, ...args],
      {
        env,
      },
    );
  return { dir, remote, out, run, names };
}

test('fetch reports copies the newest reports, private, and says what it found', async () => {
  const { out, run, names } = await setup();
  const result = await run('--last', '2', '--json');
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  const host = parsed.hosts.find((entry) => entry.host === 'api-1');
  assert.deepEqual(
    host.reports.map((report) => report.name),
    [names[2], names[1]],
  );
  assert.ok(host.reports.every((report) => report.status === 'saved'));
  assert.equal(host.reports[0].summary.heapLimitBytes, 2197815296);
  assert.equal(host.reports[0].summary.hasJsStack, false);

  const copy = path.join(out, `api-1-${names[2]}`);
  assert.equal((await readFile(copy, 'utf8')).includes('"reportVersion": 3'), true);
  // Reports hold the process environment: owner-only.
  assert.equal((await stat(copy)).mode & 0o777, 0o600);
  // Unreachable hosts are reported, not fatal; unrelated files are not fetched.
  assert.equal(parsed.hosts.find((entry) => entry.host === 'api-gone').ok, false);
  await assert.rejects(stat(path.join(out, 'api-1-notes.txt')));
  await assert.rejects(stat(path.join(out, `api-1-${names[0]}`)));
});

test('fetching again keeps what it has, and the text report points at summarize', async () => {
  const { run } = await setup();
  await run('--last', '1');
  const again = await run('--last', '2');
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /have/);
  assert.match(again.stdout, /saved/);
  assert.match(again.stdout, /1\/2 host\(s\) reached, 2 report\(s\)/);
  assert.match(again.stdout, /not reached:\n\s+api-gone/);
  assert.match(again.stdout, /secrets included/);
  assert.match(again.stdout, /Next: node-prof-cli summarize /);
});

test('a directory with no reports is a normal answer', async () => {
  const { dir, run } = await setup();
  const empty = path.join(dir, 'empty');
  await mkdir(empty);
  const result = await run('--remote-dir', empty);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /No reports found/);
});

test('bad input is a usage error', async () => {
  const { run } = await setup();
  for (const args of [
    ['--remote-dir', 'relative/path'],
    ['--remote-dir', '/tmp/../etc'],
    ['--remote-dir', '/tmp/a b'],
    ['--last', '0'],
  ]) {
    const result = await run(...args);
    assert.equal(result.code, 2, args.join(' '));
  }
  const unknown = await runCli(['fetch', 'heapsnapshots']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /fetch needs what to fetch: reports/);
});
