import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { fakeSsh, runCli, tmpDir } from './helpers.js';

const header = (id, roles, extra = '') =>
  `#!/bin/sh\n# probe: ${id}\n# summary: test probe ${id}\n# roles: ${roles}\n# mutates: false\n${extra}\n`;

async function setup() {
  const dir = await tmpDir();
  const probes = path.join(dir, 'probes');
  const ssh = await fakeSsh();
  const sshLog = path.join(dir, 'ssh.log');
  const fleetFile = path.join(dir, 'fleet.json');

  await writeFile(
    fleetFile,
    JSON.stringify({
      version: 1,
      roles: { web: {}, db: { capture: false } },
      hosts: {
        'web-1': { roles: ['web'], ssh: 'fake@localhost' },
        'db-1': { roles: ['db'], ssh: 'fake@localhost' },
        'web-gone': { roles: ['web'], ssh: 'fail@nowhere' },
      },
    }),
  );

  await mkdir(probes);
  await writeFile(
    path.join(probes, 'echo-param.sh'),
    `${header('echo-param', 'all', '# param: app optional')}echo "app=[$PROBE_APP] lc=$LC_ALL"\necho oops >&2\nexit 3\n`,
  );
  await writeFile(path.join(probes, 'web-only.sh'), `${header('web-only', 'web')}echo web\n`);
  await writeFile(
    path.join(probes, 'needs-root.sh'),
    `${header('needs-root', 'db', '# needs: sudo')}echo secret\n`,
  );
  await writeFile(
    path.join(probes, 'big.sh'),
    `${header('big', 'web', '# timeout: 20s')}head -c 400000 /dev/zero | tr '\\0' 'x'\n`,
  );

  const env = { PATH: `${ssh.binDir}:${process.env.PATH}`, FAKE_SSH_LOG: sshLog };
  const run = (...args) =>
    runCli(['fleet', ...args, '--fleet', fleetFile, '--probes', probes], { env });
  return { dir, probes, sshLog, run, env, fleetFile };
}

test('fleet probes lists built-ins and extra probes with host counts', async () => {
  const { run } = await setup();
  const result = await run('probes', '--json');
  assert.equal(result.code, 0, result.stderr);
  const byId = new Map(JSON.parse(result.stdout).probes.map((probe) => [probe.id, probe]));
  assert.ok(byId.has('pm2-exits'));
  assert.deepEqual(byId.get('web-only').hosts.sort(), ['web-1', 'web-gone']);
  assert.deepEqual(byId.get('echo-param').hosts.sort(), ['db-1', 'web-1', 'web-gone']);
  assert.equal(byId.get('needs-root').needs, 'sudo');
});

test('fleet run fans out, passes parameters, and treats exit codes as data', async () => {
  const { run, sshLog } = await setup();
  const result = await run('run', 'echo-param', '--param', 'app=api', '--json');
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  const byHost = new Map(parsed.hosts.map((host) => [host.host, host]));

  // db-1 is `capture: false`; probes are read-only, so it still runs.
  for (const name of ['web-1', 'db-1']) {
    assert.equal(byHost.get(name).ok, true, name);
    assert.equal(byHost.get(name).exitCode, 3);
    assert.match(byHost.get(name).stdout, /app=\[api\] lc=C/);
    assert.match(byHost.get(name).stderr, /oops/);
  }
  assert.equal(byHost.get('web-gone').ok, false);
  assert.match(byHost.get('web-gone').error, /Could not resolve hostname/);
  assert.deepEqual(parsed.skipped, []);
  assert.match(await readFile(sshLog, 'utf8'), /sh -c/);
});

test('fleet run prints a readable report and skips hosts the probe does not apply to', async () => {
  const { run } = await setup();
  const result = await run('run', 'web-only', '--hosts', 'all');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /== web-1 \(web\)/);
  assert.match(result.stdout, /not reached: .*Could not resolve hostname/);
  assert.match(result.stdout, /1\/2 host\(s\) ran web-only/);
  assert.match(result.stdout, /not applicable \(probe roles: web\): db-1/);
});

test('a probe that needs sudo is handed to the user and never run', async () => {
  const { run, sshLog } = await setup();
  const result = await run('run', 'needs-root');
  assert.equal(result.code, 3);
  assert.match(result.stdout, /needs sudo, so the CLI will not run it/);
  assert.match(result.stdout, /ssh fake@localhost -- /);
  assert.match(result.stdout, /sudo sh -c/);
  assert.match(result.stderr, /needs sudo/);
  await assert.rejects(readFile(sshLog, 'utf8'), { code: 'ENOENT' }, 'ssh must not be contacted');
});

test('output is capped per host', async () => {
  const { run } = await setup();
  const result = await run('run', 'big', '--hosts', 'host:web-1', '--json');
  assert.equal(result.code, 0, result.stderr);
  const [host] = JSON.parse(result.stdout).hosts;
  assert.equal(host.truncated, true);
  assert.equal(host.stdout.length, 256 * 1024);
});

test('bad input is a usage error and never reaches a host', async () => {
  const { run, sshLog, probes } = await setup();

  const unknown = await run('run', 'nope');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown probe "nope" \(known: .*pm2-exits/);

  const injection = await run('run', 'echo-param', '--param', 'app=x;rm -rf /');
  assert.equal(injection.code, 2);
  assert.match(injection.stderr, /not allowed/);

  const unknownParam = await run('run', 'web-only', '--param', 'app=x');
  assert.equal(unknownParam.code, 2);
  assert.match(unknownParam.stderr, /takes none/);

  const noProbe = await run('run');
  assert.equal(noProbe.code, 2);

  const none = await run('run', 'web-only', '--hosts', 'host:db-1');
  assert.equal(none.code, 1);
  assert.match(none.stderr, /none of the 1 selected host\(s\) match/);

  // A probe that tries to change state fails the whole load, before any ssh.
  await writeFile(path.join(probes, 'evil.sh'), `${header('evil', 'all')}pm2 restart all\n`);
  const evil = await run('run', 'web-only');
  assert.equal(evil.code, 1);
  assert.match(evil.stderr, /evil\.sh: looks like it changes pm2/);

  await assert.rejects(readFile(sshLog, 'utf8'), { code: 'ENOENT' }, 'ssh must not be contacted');
});
