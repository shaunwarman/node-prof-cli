import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { resolveHosts } from '../src/inventory.js';
import {
  BUILTIN_PROBES_DIR,
  buildCommand,
  loadProbes,
  parseProbe,
  probeDirs,
  probeHosts,
  resolveParams,
} from '../src/probes.js';
import { run } from '../src/remote/host.js';
import { tmpDir } from './helpers.js';

const HEADER = (extra = '') =>
  `#!/bin/sh\n# probe: sample\n# summary: a sample\n# roles: node\n# mutates: false\n${extra}`;

const parse = (text) => parseProbe(text, 'sample.sh');

test('a minimal probe parses, with defaults', () => {
  const { probe, errors } = parse(`${HEADER()}\necho hi\n`);
  assert.deepEqual(errors, []);
  assert.equal(probe.id, 'sample');
  assert.deepEqual(probe.roles, ['node']);
  assert.equal(probe.timeoutMs, 30_000);
  assert.equal(probe.shell, 'sh');
  assert.equal(probe.needs, undefined);
  assert.deepEqual(probe.params, []);
});

test('header options are read: timeout, shell, needs and params', () => {
  const { probe, errors } = parse(
    `${HEADER('# timeout: 45s\n# shell: bash\n# needs: sudo\n# param: app optional\n# param: pid required\n')}\ntrue\n`,
  );
  assert.deepEqual(errors, []);
  assert.equal(probe.timeoutMs, 45_000);
  assert.equal(probe.shell, 'bash');
  assert.equal(probe.needs, 'sudo');
  assert.deepEqual(probe.params, [
    { name: 'app', required: false },
    { name: 'pid', required: true },
  ]);
});

test('ordinary comments in the header block are ignored', () => {
  const { errors } = parse(`${HEADER('# Reads the pm2 log, nothing else.\n')}\ntrue\n`);
  assert.deepEqual(errors, []);
});

test('a probe that does not say it is read-only is refused', () => {
  for (const text of [
    '#!/bin/sh\n# probe: x\n# summary: s\n# roles: all\n\ntrue\n',
    '#!/bin/sh\n# probe: x\n# summary: s\n# roles: all\n# mutates: true\n\ntrue\n',
  ]) {
    const { probe, errors } = parse(text);
    assert.equal(probe, undefined);
    assert.match(errors.join('\n'), /mutates: false/);
  }
});

test('every header mistake is reported at once', () => {
  const { errors } = parse(
    [
      '#!/bin/sh',
      '# probe: Bad Id',
      '# probe: again',
      '# colour: red',
      '# roles: ',
      '# mutates: false',
      '# timeout: soon',
      '# param: app maybe',
      '',
      'true',
    ].join('\n'),
  );
  const joined = errors.join('\n');
  assert.match(joined, /unknown header key "colour"/);
  assert.match(joined, /"probe" given twice/);
  assert.match(joined, /missing "# summary/);
  assert.match(joined, /missing "# roles/);
  assert.match(joined, /timeout "soon"/);
  assert.match(joined, /param "app" must be/);
});

test('scripts that visibly change state are refused', () => {
  const cases = {
    'rm -rf /tmp/x': /modifies files/,
    'echo hi > /tmp/out': /redirects output to a file/,
    'echo hi >> out.log': /redirects output to a file/,
    'ls 2> errors.txt': /redirects output to a file/,
    'pm2 reload all': /changes pm2/,
    'pm2 restart api': /changes pm2/,
    'kill -USR1 123': /signals or stops processes/,
    'systemctl restart nginx': /changes systemd/,
    'sysctl -w vm.swappiness=1': /writes kernel parameters/,
    'crontab -r': /edits the crontab/,
    'apt-get install htop': /changes packages/,
  };
  for (const [line, expected] of Object.entries(cases)) {
    const { probe, errors } = parse(`${HEADER()}\n${line}\n`);
    assert.equal(probe, undefined, line);
    assert.match(errors.join('\n'), expected, line);
  }
});

test('read-only redirects and heredoc data are not mistaken for writes', () => {
  const script = [
    HEADER(),
    'crontab -l 2>/dev/null | grep -i pm2 || echo none',
    'echo warning >&2',
    'ls /nope >/dev/null 2>&1',
    "JS=$(cat <<'SNIPPET'",
    'const f = (x) => x > 1 ? 2 : 3;',
    'SNIPPET',
    ')',
    '# rm -rf is only a comment here',
  ].join('\n');
  const { errors } = parse(script);
  assert.deepEqual(errors, []);
});

test('the built-in probes all load and are read-only', async () => {
  const probes = await loadProbes([BUILTIN_PROBES_DIR]);
  assert.ok(probes.size >= 5);
  for (const id of ['pm2-exits', 'host-memory', 'cron-pm2', 'node-limits', 'kernel-oom']) {
    assert.ok(probes.has(id), `missing built-in probe ${id}`);
  }
  assert.equal(probes.get('kernel-oom').needs, 'sudo');
});

test('loading: a later directory overrides, a duplicate in one directory is an error', async () => {
  const base = await tmpDir();
  const site = await tmpDir();
  const dup = await tmpDir();
  await writeFile(path.join(base, 'a.sh'), `${HEADER()}\necho base\n`);
  await writeFile(path.join(site, 'a.sh'), `${HEADER()}\necho site\n`);
  await writeFile(path.join(dup, 'one.sh'), `${HEADER()}\ntrue\n`);
  await writeFile(path.join(dup, 'two.sh'), `${HEADER()}\ntrue\n`);

  const probes = await loadProbes([base, site]);
  assert.match(probes.get('sample').script, /echo site/);

  await assert.rejects(loadProbes([dup]), /probe id "sample" is also defined/);
  await assert.rejects(loadProbes([path.join(base, 'missing')]), /probe directory not found/);
});

test('probeDirs lists built-ins, then the environment, then the flag', () => {
  const dirs = probeDirs({ probes: ['/c'] }, { NODE_PROF_PROBES: '/a:/b' });
  assert.equal(dirs[0], BUILTIN_PROBES_DIR);
  assert.deepEqual(dirs.slice(1), ['/a', '/b', '/c']);
});

const fleet = {
  version: 1,
  roles: { web: {}, db: {}, logs: {} },
  hosts: {
    'web-1': { roles: ['web'] },
    'web-2': { roles: ['web'] },
    'db-1': { roles: ['db'] },
  },
  groups: { node: ['web'] },
};

test('a probe applies to the hosts its roles select', () => {
  const probe = (roles) => ({ roles });
  assert.deepEqual([...probeHosts(probe(['all']), fleet)].sort(), ['db-1', 'web-1', 'web-2']);
  assert.deepEqual([...probeHosts(probe(['node']), fleet)].sort(), ['web-1', 'web-2']);
  assert.deepEqual([...probeHosts(probe(['web', 'db']), fleet)].sort(), ['db-1', 'web-1', 'web-2']);
  assert.deepEqual([...probeHosts(probe(['all', '-host:db-1']), fleet)].sort(), ['web-1', 'web-2']);
  // A role with no hosts, or one this fleet does not have, is no hosts, not an error.
  assert.deepEqual([...probeHosts(probe(['logs']), fleet)], []);
  assert.deepEqual([...probeHosts(probe(['nonexistent']), fleet)], []);
  // Sanity: the selector machinery this builds on.
  assert.equal(resolveHosts(fleet, 'all').length, 3);
});

test('parameters are checked before they reach a script', () => {
  const { probe } = parse(`${HEADER('# param: app optional\n# param: pid required\n')}\ntrue\n`);
  assert.deepEqual(resolveParams(probe, ['pid=42', 'app=imap-993']), {
    app: 'imap-993',
    pid: '42',
  });
  assert.deepEqual(resolveParams(probe, ['pid=42']), { app: '', pid: '42' });
  assert.throws(() => resolveParams(probe, []), /needs --param pid=/);
  assert.throws(() => resolveParams(probe, ['pid=1', 'colour=red']), /no parameter "colour"/);
  assert.throws(() => resolveParams(probe, ['pid=1', 'app']), /name=value/);
  for (const bad of ['a b', 'x;rm -rf /', '$(id)', '`id`', "it's", 'a\nb', '-flag', '']) {
    assert.throws(() => resolveParams(probe, ['pid=1', `app=${bad}`]), /not allowed/, bad);
  }
});

test('the command is sh -c with a preamble; parameters are quoted exports', () => {
  const { probe } = parse(`${HEADER('# param: app optional\n')}\necho "$PROBE_APP"\n`);
  const given = buildCommand(probe, { app: 'my/app-1' });
  assert.equal(given.cmd, 'sh');
  assert.equal(given.args[0], '-c');
  assert.match(
    given.args[1],
    /^LC_ALL=C\nexport LC_ALL\nPROBE_APP=my\/app-1\nexport PROBE_APP\n#!\/bin\/sh/,
  );
  // An absent optional parameter is exported empty, so the script never sees it unset.
  const absent = buildCommand(probe, {});
  assert.match(absent.args[1], /PROBE_APP=''\nexport PROBE_APP/);
});

test('a directory of probes with a problem fails loudly and names the file', async () => {
  const dir = await tmpDir();
  await mkdir(path.join(dir, 'sub'));
  await writeFile(path.join(dir, 'bad.sh'), `${HEADER()}\nrm -rf /\n`);
  await assert.rejects(loadProbes([dir]), (error) => {
    assert.match(error.message, /Invalid probes/);
    assert.match(error.message, /bad\.sh/);
    assert.match(error.message, /modifies files/);
    return true;
  });
});

// Lines as the pm2 daemon wrote them during the Nov 4 2026 API crash loop.
const PM2_LOG = [
  '2026-11-04T13:45:55: PM2 log: App [api:4] exited with code [0] via signal [SIGABRT]',
  '2026-11-04T13:46:06: PM2 log: App [api:1] exited with code [0] via signal [SIGTRAP]',
  '2026-11-04T13:46:26: PM2 log: App [api:6] exited with code [0] via signal [SIGABRT]',
  '2026-11-04T13:46:27: PM2 log: App [api:6] starting in -cluster mode-',
  '2026-11-04T14:00:33: PM2 log: App [imap-993:4] exited with code [0] via signal [SIGABRT]',
].join('\n');

async function runBuiltin(id, { home, params = {} }) {
  const probes = await loadProbes([BUILTIN_PROBES_DIR]);
  const { cmd, args } = buildCommand(probes.get(id), params);
  return run(cmd, args, { timeoutMs: 20_000, env: { HOME: home, PATH: process.env.PATH } });
}

test('pm2-exits counts exits per hour and signal across rotated logs', async () => {
  const home = await tmpDir();
  await mkdir(path.join(home, '.pm2'));
  await writeFile(path.join(home, '.pm2', 'pm2.log'), PM2_LOG);
  // A rotated, compressed log from the day before is read too.
  await writeFile(
    path.join(home, '.pm2', 'pm2.log-20261103.gz'),
    gzipSync(
      '2026-11-03T21:14:48: PM2 log: App [api:3] exited with code [0] via signal [SIGABRT]\n',
    ),
  );

  const all = await runBuiltin('pm2-exits', { home });
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /\s1 2026-11-03T21/);
  assert.match(all.stdout, /\s3 2026-11-04T13/);
  assert.match(all.stdout, /\s1 2026-11-04T14/);
  assert.match(all.stdout, /\s4 via signal \[SIGABRT\]/);
  assert.match(all.stdout, /\s1 via signal \[SIGTRAP\]/);
  // Starts are not exits.
  assert.ok(!/starting/.test(all.stdout));

  const onlyApi = await runBuiltin('pm2-exits', { home, params: { app: 'api' } });
  assert.match(onlyApi.stdout, /\s3 2026-11-04T13/);
  assert.ok(!/2026-11-04T14/.test(onlyApi.stdout), onlyApi.stdout);
});

test('pm2-exits says so when there is nothing to read', async () => {
  const home = await tmpDir();
  const result = await runBuiltin('pm2-exits', { home });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /no pm2\.log under/);

  await mkdir(path.join(home, '.pm2'));
  await writeFile(path.join(home, '.pm2', 'pm2.log'), 'nothing relevant\n');
  const empty = await runBuiltin('pm2-exits', { home });
  assert.match(empty.stdout, /no exits recorded/);
});
