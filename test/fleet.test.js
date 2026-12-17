import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { fanout } from '../src/fleet/fanout.js';
import { createHost } from '../src/remote/host.js';
import { fakeSsh, runCli, tmpDir } from './helpers.js';

test('fanout keeps input order regardless of completion order', async () => {
  const outcomes = await fanout([30, 10, 20], async (ms) => {
    await delay(ms);
    return ms;
  });
  assert.deepEqual(
    outcomes.map((outcome) => outcome.value),
    [30, 10, 20],
  );
  assert.ok(outcomes.every((outcome) => outcome.ok));
});

test('fanout honours the concurrency limit', async () => {
  let inFlight = 0;
  let peak = 0;
  await fanout(
    Array.from({ length: 9 }, (_value, index) => index),
    async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(5);
      inFlight -= 1;
    },
    { concurrency: 3 },
  );
  assert.equal(peak, 3);
});

test('one failing host never sinks the batch', async () => {
  const outcomes = await fanout(['ok', 'boom', 'ok'], async (item) => {
    if (item === 'boom') throw new Error('unreachable');
    return item;
  });
  assert.deepEqual(
    outcomes.map((outcome) => outcome.ok),
    [true, false, true],
  );
  assert.equal(outcomes[1].error.message, 'unreachable');
  // A partial result is the normal case, so the batch still resolves.
  assert.equal(outcomes[2].value, 'ok');
});

test('a slow host is capped, and the rest still finish', async () => {
  const outcomes = await fanout(
    ['slow', 'fast'],
    async (item) => {
      await delay(item === 'slow' ? 200 : 1);
      return item;
    },
    { timeoutMs: 40, concurrency: 2 },
  );
  assert.equal(outcomes[0].ok, false);
  assert.match(outcomes[0].error.message, /timed out after 40 ms/);
  assert.equal(outcomes[1].value, 'fast');
});

test('fanout reports progress and tolerates an empty fleet', async () => {
  const seen = [];
  await fanout([1, 2], async (item) => item, { onSettled: (outcome) => seen.push(outcome.item) });
  assert.equal(seen.length, 2);
  assert.deepEqual(await fanout([], async () => 1), []);
});

test('multiplexing is opt-in and leaves the capture path alone', async () => {
  const plain = createHost({ host: 'deploy@example' });
  assert.equal(plain.multiplexed, false);
  assert.ok(!plain.baseArgs.includes('ControlMaster=auto'));

  const shared = createHost({ host: 'deploy@example', multiplex: true });
  assert.equal(shared.multiplexed, true);
  assert.ok(shared.baseArgs.includes('ControlMaster=auto'));
  assert.ok(shared.baseArgs.some((arg) => arg.startsWith('ControlPath=')));
  // Two hosts must not share a socket.
  const other = createHost({ host: 'deploy@other', multiplex: true });
  assert.notEqual(shared.controlPath, other.controlPath);
  // close() is safe to call whether or not a master was ever established.
  await shared.close();
  await plain.close();
});

test('fleet ps fans out, reports partial results, and checks expected apps', async () => {
  const dir = await tmpDir();
  const ssh = await fakeSsh();
  const fleetFile = path.join(dir, 'fleet.json');
  const sshLog = path.join(dir, 'ssh.log');

  await writeFile(
    fleetFile,
    JSON.stringify({
      version: 1,
      roles: {
        imap: { apps: ['definitely-not-running'] },
        sqlite: { apps: [] },
      },
      hosts: {
        'imap-1': { roles: ['imap'], ssh: 'fake@localhost' },
        'sqlite-1': { roles: ['sqlite'], ssh: 'fake@localhost' },
        'gone-1': { roles: ['imap'], ssh: 'fail@nowhere' },
      },
      groups: { node: ['imap', 'sqlite'] },
    }),
  );

  const env = { PATH: `${ssh.binDir}:${process.env.PATH}`, FAKE_SSH_LOG: sshLog };
  const result = await runCli(['fleet', 'ps', '--fleet', fleetFile, '--json'], { env });

  // An unreachable host is a reportable outcome, not a failed run.
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  const byHost = new Map(parsed.hosts.map((host) => [host.host, host]));
  assert.equal(byHost.get('imap-1').ok, true);
  assert.equal(byHost.get('sqlite-1').ok, true);
  assert.equal(byHost.get('gone-1').ok, false);
  assert.match(byHost.get('gone-1').error, /Could not resolve hostname/);

  // The fleet file says imap runs an app that is not there; that is the point.
  assert.deepEqual(byHost.get('imap-1').missing, ['definitely-not-running']);
  assert.deepEqual(byHost.get('sqlite-1').missing, []);
  assert.deepEqual(byHost.get('gone-1').missing, []);

  // Fan-out shares one ssh connection per host by default.
  const log = await readFile(sshLog, 'utf8');
  assert.match(log, /ControlMaster=auto/);

  // gone-1 also carries the imap role, so the group resolves to all three.
  const text = await runCli(['fleet', 'ps', '--fleet', fleetFile, '--hosts', 'node'], { env });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /2\/3 host\(s\) reached/);
  assert.match(text.stdout, /expected by the fleet file but not running:/);
  assert.match(text.stdout, /imap-1: definitely-not-running/);
  // A host we could not reach must not be reported as missing anything.
  assert.ok(!/gone-1: definitely-not-running/.test(text.stdout));

  const solo = await runCli(['fleet', 'ps', '--fleet', fleetFile, '--hosts', 'host:gone-1'], {
    env,
  });
  assert.equal(solo.code, 0, solo.stderr);
  assert.match(solo.stdout, /0\/1 host\(s\) reached/);
  assert.match(solo.stdout, /not reached:/);
});

test('fleet ps can turn multiplexing off', async () => {
  const dir = await tmpDir();
  const ssh = await fakeSsh();
  const fleetFile = path.join(dir, 'fleet.json');
  const sshLog = path.join(dir, 'ssh.log');
  await writeFile(
    fleetFile,
    JSON.stringify({
      version: 1,
      hosts: { 'imap-1': { roles: ['imap'], ssh: 'fake@localhost' } },
    }),
  );
  const result = await runCli(['fleet', 'ps', '--fleet', fleetFile, '--no-multiplex'], {
    env: { PATH: `${ssh.binDir}:${process.env.PATH}`, FAKE_SSH_LOG: sshLog },
  });
  assert.equal(result.code, 0, result.stderr);
  const log = await readFile(sshLog, 'utf8');
  assert.ok(!/ControlMaster/.test(log));
});
