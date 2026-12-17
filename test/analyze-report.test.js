import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { looksLikeReport, summarizeReport, summarizeReportData } from '../src/analyze/report.js';
import { FIXTURES, runCli } from './helpers.js';

const FIXTURE = path.join(FIXTURES, 'report-oom.json');
const load = async () => JSON.parse(await readFile(FIXTURE, 'utf8'));

test('the Nov 4 API crash report is read: limit, spaces, no stack, JSON.parse', async () => {
  const result = await summarizeReport(FIXTURE);
  assert.equal(result.event, 'Allocation failed - JavaScript heap out of memory');
  assert.equal(result.trigger, 'OOMError');
  assert.equal(result.pid, 208257);
  assert.equal(result.nodeVersion, 'v18.20.4');
  assert.equal(result.heap.limitBytes, 2197815296);
  assert.ok(Math.round(result.heap.usedPercent) === 93);

  // Spaces are sorted by use and empty ones left out.
  assert.deepEqual(result.heap.spaces.map((space) => space.name).slice(0, 2), [
    'large_object_space',
    'old_space',
  ]);
  assert.ok(!result.heap.spaces.some((space) => space.name === 'new_space'));

  assert.equal(result.jsStack.available, false);
  // The handler frames are dropped, the work that was running is kept.
  assert.ok(!result.nativeFrames.some((frame) => /OOMErrorHandler|TriggerNodeReport/.test(frame)));
  assert.ok(result.nativeFrames.some((frame) => /JsonParser/.test(frame)));
  assert.ok(result.nativeFrames.every((frame) => !frame.includes('[node ')));

  const notes = result.notes.join('\n');
  assert.match(notes, /70% of the used heap \(1370 MB\) is in large-object space/);
  assert.match(notes, /No JavaScript stack.*JSON\.parse/);
  assert.match(notes, /No --max-old-space-size.*default limit \(2096 MB\)/);
  assert.match(notes, /host had 1313 MB free of 15069 MB/);
});

test('a report never leaks the environment or the network details', async () => {
  const result = await summarizeReport(FIXTURE);
  const everything = JSON.stringify(result);
  for (const secret of ['hunter2', 's3cr3t', '203.0.113.7', 'DB_PASSWORD']) {
    assert.ok(!everything.includes(secret), `${secret} must not be in the summary`);
  }
});

test('a heap limit flag and a JavaScript stack change what is reported', async () => {
  const data = await load();
  data.header.commandLine = ['node', '--max-old-space-size=3072', 'app.js'];
  data.javascriptStack = {
    message: 'Allocation failed',
    stack: ['at parse (/app/lib/parse.js:10:5)', 'at list (/app/api/messages.js:1180:12)'],
  };
  const result = summarizeReportData(data, 'x.json');
  assert.equal(result.heapLimitFlagMb, 3072);
  assert.equal(result.jsStack.available, true);
  assert.equal(result.jsStack.frames.length, 2);
  const notes = result.notes.join('\n');
  assert.ok(!/No JavaScript stack/.test(notes));
  assert.ok(!/No --max-old-space-size/.test(notes));

  // NODE_OPTIONS counts too, and it is the only environment value ever looked at.
  const viaEnv = await load();
  viaEnv.environmentVariables.NODE_OPTIONS = '--max-old-space-size=4096 --report-on-fatalerror';
  assert.equal(summarizeReportData(viaEnv, 'y.json').heapLimitFlagMb, 4096);
});

test('only a diagnostic report is accepted', async () => {
  assert.equal(looksLikeReport(await load()), true);
  for (const other of [null, 42, {}, { header: {} }, { header: { reportVersion: 3 } }]) {
    assert.equal(looksLikeReport(other), false);
  }
  assert.throws(
    () => summarizeReportData({ nope: true }, 'z.json'),
    /not a Node\.js diagnostic report/,
  );
});

test('summarize reads a report from the command line, and refuses other json', async () => {
  const result = await runCli(['summarize', FIXTURE]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Allocation failed - JavaScript heap out of memory \(OOMError\)/);
  assert.match(result.stdout, /large_object_space\s+1\.3 GB/);
  assert.match(result.stdout, /\[default limit\]/);
  assert.match(result.stdout, /JavaScript stack: none/);
  assert.match(result.stdout, /Builtin_JsonParse/);
  assert.ok(!/hunter2|s3cr3t/.test(result.stdout));

  const json = await runCli(['summarize', FIXTURE, '--json']);
  assert.equal(JSON.parse(json.stdout).pid, 208257);

  const other = await runCli(['summarize', path.join(FIXTURES, '..', '..', 'package.json')]);
  assert.equal(other.code, 2);
  assert.match(other.stderr, /Node diagnostic report/);
});
