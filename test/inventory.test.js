import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import {
  buildFleet,
  describeHost,
  inferDc,
  inferRole,
  loadFleet,
  parseSshConfig,
  resolveHosts,
  validateFleet,
} from '../src/inventory.js';
import { runCli, tmpDir } from './helpers.js';

const SSH_CONFIG = `# comment
Host github.com
  IdentityFile ~/.ssh/id_ed25519

Host imap-dp-dv-co
  Hostname 121.127.44.70
  User deploy

Host sqlite-dp-dv-co
  Hostname 121.127.44.61
  User deploy

Host smtp-dp-dv-co-3
  Hostname 121.127.44.73
  User deploy

Host mongo-dp-dv-co
  Hostname 121.127.44.86
  User deploy

Host fe-selfhosted-do
  Hostname 137.184.117.229
  User root

Host bastion-a bastion-b
  Hostname 10.0.0.1
  User ops

Host *.internal
  User nobody

Match host anything
  User ignored
`;

const FLEET = {
  version: 1,
  defaults: { user: 'deploy', inspectorPort: 9229, sshOpts: ['ConnectTimeout=10'] },
  roles: {
    imap: { apps: ['imap-993', 'imap-2993'], ecosystem: 'ecosystem-imap.json' },
    sqlite: { apps: ['sqlite', 'sqlite-bree'] },
    mongo: { capture: false },
  },
  hosts: {
    'imap-dp-dv-co': { roles: ['imap'], dc: 'dp-dv-co' },
    'sqlite-dp-dv-co': { roles: ['sqlite'], dc: 'dp-dv-co' },
    'mongo-dp-dv-co': { roles: ['mongo'], dc: 'dp-dv-co' },
    'imap-eu-1': { roles: ['imap'], dc: 'eu-1', ssh: 'deploy@10.1.2.3', apps: ['imap-993-eu'] },
  },
  groups: { node: ['imap', 'sqlite'], storage: ['sqlite', 'mongo'] },
};

test('parseSshConfig reads aliases and skips patterns and Match blocks', () => {
  const entries = parseSshConfig(SSH_CONFIG);
  const byAlias = new Map(entries.map((entry) => [entry.alias, entry]));
  assert.equal(byAlias.get('imap-dp-dv-co').hostname, '121.127.44.70');
  assert.equal(byAlias.get('imap-dp-dv-co').user, 'deploy');
  assert.equal(byAlias.get('fe-selfhosted-do').user, 'root');
  // One Host line may declare several aliases.
  assert.equal(byAlias.get('bastion-a').hostname, '10.0.0.1');
  assert.equal(byAlias.get('bastion-b').hostname, '10.0.0.1');
  // Wildcards are not destinations, and Match blocks are not Host blocks.
  assert.ok(!byAlias.has('*.internal'));
  assert.ok(!entries.some((entry) => entry.user === 'ignored'));
});

test('role and datacenter inference', () => {
  assert.equal(inferRole('imap-dp-dv-co'), 'imap');
  assert.equal(inferRole('mx1-do-sf-ca'), 'mx1');
  assert.equal(inferRole('sqlite-dp-dv-co'), 'sqlite');
  assert.equal(inferRole('fe-selfhosted-do'), undefined);
  assert.equal(inferRole('github.com'), undefined);
  assert.equal(inferDc('imap-dp-dv-co', 'imap'), 'dp-dv-co');
  // A trailing instance index is not part of the datacenter.
  assert.equal(inferDc('smtp-dp-dv-co-3', 'smtp'), 'dp-dv-co');
});

test('buildFleet infers roles, flags the rest, and never guesses silently', () => {
  const { fleet, unassigned, skipped } = buildFleet(parseSshConfig(SSH_CONFIG));
  assert.equal(fleet.version, 1);
  assert.equal(fleet.defaults.user, 'deploy');
  assert.deepEqual(fleet.hosts['imap-dp-dv-co'], { roles: ['imap'], dc: 'dp-dv-co' });
  // Non-Node infrastructure is in the fleet but is not a capture target.
  assert.equal(fleet.roles.mongo.capture, false);
  assert.deepEqual(fleet.roles.imap, { apps: [] });
  // A host whose user differs from the fleet default keeps its own.
  assert.equal(fleet.hosts['fe-selfhosted-do'].user, 'root');
  assert.deepEqual(fleet.hosts['fe-selfhosted-do'].roles, []);
  assert.ok(unassigned.includes('fe-selfhosted-do'));
  assert.ok(unassigned.includes('bastion-a'));
  // github.com has neither HostName nor User, so it is not a fleet host.
  assert.ok(skipped.includes('github.com'));
  assert.ok(!Object.hasOwn(fleet.hosts, 'github.com'));
  assert.deepEqual(fleet.groups.node, ['imap', 'smtp', 'sqlite']);
});

test('describeHost merges host over role over defaults', () => {
  const imap = describeHost(FLEET, 'imap-dp-dv-co');
  assert.equal(imap.ssh, 'imap-dp-dv-co');
  assert.equal(imap.user, 'deploy');
  assert.equal(imap.capture, true);
  assert.equal(imap.ecosystem, 'ecosystem-imap.json');
  assert.deepEqual(imap.apps, ['imap-993', 'imap-2993']);
  assert.deepEqual(imap.sshOpts, ['ConnectTimeout=10']);

  // Host-level apps union with the role's; an ssh override replaces the key.
  const eu = describeHost(FLEET, 'imap-eu-1');
  assert.equal(eu.ssh, 'deploy@10.1.2.3');
  assert.deepEqual(eu.apps, ['imap-993', 'imap-2993', 'imap-993-eu']);

  // capture: false comes from the role.
  assert.equal(describeHost(FLEET, 'mongo-dp-dv-co').capture, false);
});

test('resolveHosts handles roles, groups, prefixes, unions and exclusions', () => {
  const names = (selector) => resolveHosts(FLEET, selector).map((host) => host.name);

  assert.deepEqual(names('imap'), ['imap-dp-dv-co', 'imap-eu-1']);
  assert.deepEqual(names('node'), ['imap-dp-dv-co', 'imap-eu-1', 'sqlite-dp-dv-co']);
  assert.deepEqual(names('host:imap-eu-1'), ['imap-eu-1']);
  assert.deepEqual(names('role:sqlite'), ['sqlite-dp-dv-co']);
  assert.deepEqual(names('group:storage'), ['mongo-dp-dv-co', 'sqlite-dp-dv-co']);
  assert.deepEqual(names('dc:eu-1'), ['imap-eu-1']);
  assert.deepEqual(names('imap,sqlite'), ['imap-dp-dv-co', 'imap-eu-1', 'sqlite-dp-dv-co']);
  assert.deepEqual(names('node,-imap-eu-1'), ['imap-dp-dv-co', 'sqlite-dp-dv-co']);
  assert.deepEqual(names('all').length, 4);
  // Exclusions alone start from every host.
  assert.deepEqual(names('-mongo-dp-dv-co'), ['imap-dp-dv-co', 'imap-eu-1', 'sqlite-dp-dv-co']);
});

test('resolveHosts refuses to guess', () => {
  assert.throws(() => resolveHosts(FLEET, 'imap-993'), /not a group, role or host/);
  assert.throws(() => resolveHosts(FLEET, 'bogus:x'), /Unknown selector prefix/);
  assert.throws(() => resolveHosts(FLEET, 'host:nope'), /Unknown host/);

  const ambiguous = { ...FLEET, groups: { ...FLEET.groups, imap: ['sqlite'] } };
  assert.throws(() => resolveHosts(ambiguous, 'imap'), /ambiguous/);

  const cyclic = { ...FLEET, groups: { a: ['b'], b: ['a'] } };
  assert.throws(() => resolveHosts(cyclic, 'a'), /refers to itself/);
});

test('validateFleet separates errors from warnings', () => {
  assert.deepEqual(validateFleet(FLEET).errors, []);

  const broken = {
    version: 2,
    hosts: { a: { roles: ['ghost'] }, b: {} },
    roles: { unused: { apps: [] } },
    groups: { g: ['nowhere'] },
    extra: true,
  };
  const { errors, warnings } = validateFleet(broken);
  assert.ok(errors.some((message) => /unsupported version 2/.test(message)));
  assert.ok(errors.some((message) => /unknown member "nowhere"/.test(message)));
  assert.ok(warnings.some((message) => /role "ghost"/.test(message)));
  assert.ok(warnings.some((message) => /host "b" has no roles/.test(message)));
  assert.ok(
    warnings.some((message) => /role "unused" is declared but no host uses it/.test(message)),
  );
  assert.ok(warnings.some((message) => /unknown top-level key "extra"/.test(message)));

  // Hosts that are neither an ssh alias nor an explicit destination are flagged.
  const aliasCheck = validateFleet(FLEET, { sshAliases: new Set(['imap-dp-dv-co']) });
  assert.ok(
    aliasCheck.warnings.some((message) => /"sqlite-dp-dv-co" is not an alias/.test(message)),
  );
  assert.ok(!aliasCheck.warnings.some((message) => /"imap-eu-1"/.test(message)));
});

test('loadFleet follows the discovery chain and never merges', async () => {
  const dir = await tmpDir();
  const explicit = path.join(dir, 'custom.json');
  await writeFile(explicit, JSON.stringify(FLEET));
  assert.equal((await loadFleet({ file: explicit })).source, explicit);

  const cwdFile = path.join(dir, 'fleet.json');
  await writeFile(cwdFile, JSON.stringify({ ...FLEET, defaults: { user: 'cwd' } }));
  const found = await loadFleet({ cwd: dir, env: {}, home: dir });
  assert.equal(found.source, cwdFile);
  assert.equal(found.fleet.defaults.user, 'cwd');

  // The env var wins over the working directory, and nothing is combined.
  const envFile = path.join(dir, 'env.json');
  await writeFile(envFile, JSON.stringify({ ...FLEET, defaults: { user: 'env' } }));
  const viaEnv = await loadFleet({ cwd: dir, env: { NODE_PROF_FLEET: envFile }, home: dir });
  assert.equal(viaEnv.fleet.defaults.user, 'env');

  await assert.rejects(
    loadFleet({ cwd: path.join(dir, 'empty'), env: {}, home: path.join(dir, 'empty') }),
    /fleet init/,
  );
  await assert.rejects(loadFleet({ file: path.join(dir, 'missing.json') }), /Cannot read/);
});

test('fleet init, hosts and lint end to end', async () => {
  const dir = await tmpDir();
  const sshConfig = path.join(dir, 'ssh_config');
  const fleetFile = path.join(dir, 'fleet.json');
  await writeFile(sshConfig, SSH_CONFIG);

  const init = await runCli([
    'fleet',
    'init',
    '--ssh-config',
    sshConfig,
    '--fleet',
    fleetFile,
    '--json',
  ]);
  assert.equal(init.code, 0, init.stderr);
  const created = JSON.parse(init.stdout);
  assert.equal(created.file, fleetFile);
  assert.ok(created.unassigned.includes('fe-selfhosted-do'));

  // Existing files are never clobbered without --force.
  const again = await runCli(['fleet', 'init', '--ssh-config', sshConfig, '--fleet', fleetFile]);
  assert.equal(again.code, 3);
  assert.match(again.stderr, /already exists/);

  await writeFile(fleetFile, JSON.stringify(FLEET));

  const hosts = await runCli(['fleet', 'hosts', '--fleet', fleetFile, '--hosts', 'node', '--json']);
  assert.equal(hosts.code, 0, hosts.stderr);
  assert.deepEqual(
    JSON.parse(hosts.stdout).hosts.map((host) => host.name),
    ['imap-dp-dv-co', 'imap-eu-1', 'sqlite-dp-dv-co'],
  );

  const text = await runCli(['fleet', 'hosts', '--fleet', fleetFile, '--hosts', 'storage']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /HOST\s+ROLES\s+DC\s+CAPTURE/);
  assert.match(text.stdout, /2 host\(s\)/);

  const lint = await runCli(['fleet', 'lint', '--fleet', fleetFile, '--ssh-config', sshConfig]);
  assert.equal(lint.code, 0, lint.stderr);
  assert.match(lint.stdout, /ok \(4 hosts, 3 roles/);

  const badFile = path.join(dir, 'bad.json');
  await writeFile(
    badFile,
    JSON.stringify({ version: 1, hosts: { a: { roles: ['x'] } }, groups: { g: ['nope'] } }),
  );
  const badLint = await runCli(['fleet', 'lint', '--fleet', badFile, '--json']);
  assert.equal(badLint.code, 1);
  assert.equal(JSON.parse(badLint.stdout).ok, false);

  const usage = await runCli(['fleet']);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /fleet needs a subcommand/);
});
