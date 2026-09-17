import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { FIXTURES, runCli } from './helpers.js';

test('usage and exit codes', async () => {
  const none = await runCli([]);
  assert.equal(none.code, 2);
  assert.match(none.stdout, /node-prof-cli <command>/);
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  const unknown = await runCli(['bogus']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command "bogus"/);
  const noPid = await runCli(['heap']);
  assert.equal(noPid.code, 2);
  assert.match(noPid.stderr, /heap needs a pid/);
});

test('options a command does not use produce a note, not an error', async () => {
  const result = await runCli([
    'summarize',
    path.join(FIXTURES, 'tiny.cpuprofile'),
    '--duration',
    '10s',
    '--host',
    'x',
    '--json',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /note: --duration, --host ignored by summarize/);
  assert.equal(JSON.parse(result.stdout).kind, 'cpuprofile');
  const clean = await runCli([
    'summarize',
    path.join(FIXTURES, 'tiny.cpuprofile'),
    '--top',
    '2',
    '--json',
  ]);
  assert.doesNotMatch(clean.stderr, /ignored/);
});

test('guide prints the guide', async () => {
  const result = await runCli(['guide']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /SIGHUP, SIGTERM, SIGINT trigger graceful shutdown/);
});

test('summarize and diff render tables and json', async () => {
  const text = await runCli(['summarize', path.join(FIXTURES, 'tiny.heapsnapshot'), '--top', '3']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /CLASS\s+COUNT\s+SHALLOW/);
  assert.match(text.stdout, /Widget\s+2\s+80 B/);
  const json = await runCli(['summarize', path.join(FIXTURES, 'tiny.cpuprofile'), '--json']);
  assert.equal(JSON.parse(json.stdout).kind, 'cpuprofile');
  const diff = await runCli([
    'diff',
    path.join(FIXTURES, 'tiny.heapsnapshot'),
    path.join(FIXTURES, 'tiny-b.heapsnapshot'),
  ]);
  assert.equal(diff.code, 0, diff.stderr);
  assert.match(diff.stdout, /Gadget\s+0\s+1\s+\+1/);
  const bad = await runCli(['summarize', 'nope.txt']);
  assert.equal(bad.code, 2);
});
