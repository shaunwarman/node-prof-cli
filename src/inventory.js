/**
 * Fleet inventory: which hosts exist, what they run, and how to select them.
 *
 * Connectivity is deliberately NOT described here. Hostnames, users, ports,
 * keys and jump hosts stay in ~/.ssh/config, and a host's key in this file is
 * the ssh destination, so the two cannot drift apart. The fleet file adds only
 * what ssh cannot express: roles, the processes a role is expected to run, and
 * which hosts must never be signalled.
 */

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const FLEET_VERSION = 1;
export const FLEET_FILENAME = 'fleet.json';
export const FLEET_ENV = 'NODE_PROF_FLEET';

/** Roles the ansible playbooks define; used to infer a role from an ssh alias. */
export const KNOWN_ROLES = Object.freeze([
  'api',
  'bree',
  'caldav',
  'carddav',
  'imap',
  'logs',
  'mongo',
  'mx1',
  'mx2',
  'pop3',
  'redis',
  'smtp',
  'sqlite',
  'web',
]);

/** Roles that do not run Node: in the fleet for correlation, never a capture target. */
const NON_NODE_ROLES = new Set(['mongo', 'redis', 'logs']);

/** The `node.yml` target list, scaffolded as a group by `fleet init`. */
const NODE_GROUP = Object.freeze(['imap', 'pop3', 'smtp', 'api', 'bree', 'sqlite', 'mx1', 'mx2']);

const DEFAULT_INSPECTOR_PORT = 9229;
const DEFAULT_CONCURRENCY = 8;
const TOP_LEVEL_KEYS = new Set(['version', 'defaults', 'roles', 'hosts', 'groups', 'safety']);

const unique = (values) => [...new Set(values)];

/* -------------------------------------------------------------- loading -- */

/**
 * @param {string} text
 * @param {string} [source] Path used in error messages.
 * @returns {object}
 */
export function parseFleet(text, source = FLEET_FILENAME) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${source} is not valid JSON: ${error.message}`, { cause: error });
  }
}

/**
 * Find and read the fleet file. First hit wins; locations are never merged,
 * because a merged inventory makes "which hosts will this touch?" unanswerable.
 *
 * @param {object} [options]
 * @param {string} [options.file]  Explicit path (--fleet); missing is an error.
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.cwd]
 * @param {string} [options.home]
 * @returns {Promise<{fleet: object, source: string}>}
 */
export async function loadFleet({
  file,
  env = process.env,
  cwd = process.cwd(),
  home = os.homedir(),
} = {}) {
  const candidates = file
    ? [file]
    : [
        env[FLEET_ENV],
        path.join(cwd, FLEET_FILENAME),
        path.join(home, '.config', 'node-prof-cli', FLEET_FILENAME),
      ].filter(Boolean);

  for (const candidate of candidates) {
    let text;
    try {
      text = await readFile(candidate, 'utf8');
    } catch (error) {
      if (file) throw new Error(`Cannot read ${candidate}: ${error.message}`, { cause: error });
      continue;
    }
    return { fleet: parseFleet(text, candidate), source: candidate };
  }

  throw new Error(
    `No ${FLEET_FILENAME} found (looked in ${candidates.join(', ')}). ` +
      'Run `node-prof-cli fleet init` to scaffold one from your ~/.ssh/config.',
  );
}

/* ----------------------------------------------------------- validation -- */

/**
 * Static checks only: nothing here touches the network.
 *
 * @param {object} fleet
 * @param {{sshAliases?: Set<string>}} [options] When given, hosts whose ssh
 *   destination is not an alias in ~/.ssh/config are reported.
 * @returns {{errors: string[], warnings: string[]}}
 */
export function validateFleet(fleet, { sshAliases } = {}) {
  const errors = [];
  const warnings = [];

  if (!fleet || typeof fleet !== 'object' || Array.isArray(fleet)) {
    return { errors: ['fleet file must be a JSON object'], warnings };
  }
  if (fleet.version === undefined) errors.push('missing "version"');
  else if (fleet.version !== FLEET_VERSION)
    errors.push(`unsupported version ${fleet.version} (this build reads version ${FLEET_VERSION})`);

  for (const key of Object.keys(fleet)) {
    if (!TOP_LEVEL_KEYS.has(key)) warnings.push(`unknown top-level key "${key}" is ignored`);
  }

  const hosts = fleet.hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) {
    errors.push('"hosts" must be an object keyed by ssh destination');
    return { errors, warnings };
  }
  if (Object.keys(hosts).length === 0) errors.push('"hosts" is empty');

  const declaredRoles = new Set(Object.keys(fleet.roles ?? {}));
  const usedRoles = new Set();

  for (const [name, entry] of Object.entries(hosts)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`host "${name}" must be an object`);
      continue;
    }
    if (entry.ssh !== undefined && typeof entry.ssh !== 'string')
      errors.push(`host "${name}": "ssh" must be a string`);
    const roles = entry.roles;
    if (roles !== undefined && !Array.isArray(roles)) {
      errors.push(`host "${name}": "roles" must be an array`);
      continue;
    }
    if (!roles || roles.length === 0) {
      warnings.push(`host "${name}" has no roles; it will only match "all" and host:${name}`);
      continue;
    }
    for (const role of roles) {
      usedRoles.add(role);
      if (!declaredRoles.has(role))
        warnings.push(
          `host "${name}" uses role "${role}", which has no entry under "roles" ` +
            '(no expected apps, capture defaults to true)',
        );
    }
  }

  for (const role of declaredRoles) {
    if (!usedRoles.has(role)) warnings.push(`role "${role}" is declared but no host uses it`);
  }

  const groups = fleet.groups ?? {};
  for (const [group, members] of Object.entries(groups)) {
    if (!Array.isArray(members)) {
      errors.push(`group "${group}" must be an array of role, host or group names`);
      continue;
    }
    for (const member of members) {
      const known =
        declaredRoles.has(member) ||
        usedRoles.has(member) ||
        Object.hasOwn(hosts, member) ||
        Object.hasOwn(groups, member);
      if (!known) errors.push(`group "${group}" references unknown member "${member}"`);
    }
  }

  for (const name of new Set([...Object.keys(groups), ...declaredRoles, ...usedRoles])) {
    const spaces = [
      Object.hasOwn(groups, name) ? 'group' : null,
      declaredRoles.has(name) || usedRoles.has(name) ? 'role' : null,
      Object.hasOwn(hosts, name) ? 'host' : null,
    ].filter(Boolean);
    if (spaces.length > 1)
      warnings.push(
        `"${name}" is both a ${spaces.join(' and a ')}; select it with ${spaces[0]}:${name}`,
      );
  }

  if (sshAliases) {
    for (const [name, entry] of Object.entries(hosts)) {
      const destination = entry?.ssh ?? name;
      if (destination.includes('@') || destination.includes('.')) continue;
      if (!sshAliases.has(destination))
        warnings.push(`host "${name}" is not an alias in ~/.ssh/config and has no "ssh" override`);
    }
  }

  return { errors, warnings };
}

/* ------------------------------------------------------------ selection -- */

/** @param {object} fleet */
export function hostNames(fleet) {
  return Object.keys(fleet.hosts ?? {});
}

/**
 * Merge a host with its roles and the file defaults. Precedence is
 * host -> role (in listed order) -> defaults; arrays are unioned.
 *
 * @param {object} fleet
 * @param {string} name
 */
export function describeHost(fleet, name) {
  const entry = fleet.hosts?.[name];
  if (!entry) throw new Error(`Unknown host "${name}" in fleet`);
  const defaults = fleet.defaults ?? {};
  const roles = entry.roles ?? [];
  const roleDefs = roles.map((role) => fleet.roles?.[role] ?? {});

  const firstDefined = (key) => {
    if (entry[key] !== undefined) return entry[key];
    for (const def of roleDefs) if (def[key] !== undefined) return def[key];
    return undefined;
  };

  return {
    name,
    ssh: entry.ssh ?? name,
    roles,
    dc: entry.dc,
    capture: firstDefined('capture') ?? true,
    apps: unique([...roleDefs.flatMap((def) => def.apps ?? []), ...(entry.apps ?? [])]),
    ecosystem: firstDefined('ecosystem'),
    user: firstDefined('user') ?? defaults.user,
    inspectorPort:
      firstDefined('inspectorPort') ?? defaults.inspectorPort ?? DEFAULT_INSPECTOR_PORT,
    sshOpts: unique([...(defaults.sshOpts ?? []), ...(entry.sshOpts ?? [])]),
  };
}

function hostsWithRole(fleet, role) {
  return new Set(
    hostNames(fleet).filter((name) => (fleet.hosts[name]?.roles ?? []).includes(role)),
  );
}

function hostsInGroup(fleet, group, seen = new Set()) {
  if (seen.has(group)) throw new Error(`Group "${group}" refers to itself`);
  seen.add(group);
  const members = fleet.groups?.[group];
  if (!Array.isArray(members)) throw new Error(`Unknown group "${group}"`);
  const names = new Set();
  for (const member of members) {
    if (fleet.groups && Object.hasOwn(fleet.groups, member)) {
      for (const name of hostsInGroup(fleet, member, seen)) names.add(name);
    } else if (fleet.hosts && Object.hasOwn(fleet.hosts, member)) {
      names.add(member);
    } else {
      for (const name of hostsWithRole(fleet, member)) names.add(name);
    }
  }
  return names;
}

function roleExists(fleet, role) {
  return Object.hasOwn(fleet.roles ?? {}, role) || hostsWithRole(fleet, role).size > 0;
}

function matchTerm(fleet, term) {
  const colon = term.indexOf(':');
  if (colon > 0) {
    const kind = term.slice(0, colon).toLowerCase();
    const value = term.slice(colon + 1);
    if (kind === 'host') {
      if (!fleet.hosts?.[value]) throw new Error(`Unknown host "${value}" in fleet`);
      return new Set([value]);
    }
    if (kind === 'role') {
      if (!roleExists(fleet, value)) throw new Error(`Unknown role "${value}" in fleet`);
      return hostsWithRole(fleet, value);
    }
    if (kind === 'group') return hostsInGroup(fleet, value);
    if (kind === 'dc')
      return new Set(hostNames(fleet).filter((name) => fleet.hosts[name]?.dc === value));
    throw new Error(`Unknown selector prefix "${kind}:" (use host:, role:, group: or dc:)`);
  }

  if (term === 'all') return new Set(hostNames(fleet));

  const spaces = [
    fleet.groups && Object.hasOwn(fleet.groups, term) ? 'group' : null,
    roleExists(fleet, term) ? 'role' : null,
    fleet.hosts && Object.hasOwn(fleet.hosts, term) ? 'host' : null,
  ].filter(Boolean);

  if (spaces.length === 0) {
    const known = [
      ...Object.keys(fleet.groups ?? {}),
      ...new Set(hostNames(fleet).flatMap((name) => fleet.hosts[name]?.roles ?? [])),
    ].sort();
    throw new Error(
      `"${term}" is not a group, role or host in the fleet. ` +
        `Known groups and roles: ${known.join(', ') || 'none'}.`,
    );
  }
  if (spaces.length > 1)
    throw new Error(
      `"${term}" is ambiguous (matches a ${spaces.join(' and a ')}); ` +
        `use ${spaces[0]}:${term} to disambiguate.`,
    );

  if (spaces[0] === 'group') return hostsInGroup(fleet, term);
  if (spaces[0] === 'role') return hostsWithRole(fleet, term);
  return new Set([term]);
}

/**
 * Resolve a selector to host descriptors, sorted by name.
 *
 * Terms are comma separated and unioned; a term prefixed with `-` is removed
 * from the result. A selector of only exclusions starts from every host.
 *
 * @param {object} fleet
 * @param {string} [selector]
 * @returns {Array<ReturnType<typeof describeHost>>}
 */
export function resolveHosts(fleet, selector = 'all') {
  const terms = String(selector)
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean);
  if (terms.length === 0) throw new Error('--hosts needs at least one selector term');

  const include = new Set();
  const exclude = new Set();
  let sawInclude = false;

  for (const term of terms) {
    const negated = term.startsWith('-');
    const body = negated ? term.slice(1) : term;
    if (!body) throw new Error(`Invalid selector term "${term}"`);
    const matched = matchTerm(fleet, body);
    for (const name of matched) (negated ? exclude : include).add(name);
    if (!negated) sawInclude = true;
  }

  if (!sawInclude) for (const name of hostNames(fleet)) include.add(name);

  return [...include]
    .filter((name) => !exclude.has(name))
    .sort()
    .map((name) => describeHost(fleet, name));
}

/* ---------------------------------------------------- ssh config / init -- */

/** @param {string} [home] */
export function sshConfigPath(home = os.homedir()) {
  return path.join(home, '.ssh', 'config');
}

/**
 * Enough of the ssh_config grammar to list real destinations: `Host` blocks,
 * their `HostName` and `User`. Patterns, negations and `Match` blocks are
 * skipped rather than guessed at.
 *
 * @param {string} text
 * @returns {Array<{alias: string, hostname?: string, user?: string}>}
 */
export function parseSshConfig(text) {
  const blocks = [];
  let current = null;

  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [keyword, ...words] = line.split(/[\s=]+/);
    const key = keyword.toLowerCase();

    if (key === 'match') {
      current = null;
      continue;
    }
    if (key === 'host') {
      const aliases = words.filter(
        (word) => !word.includes('*') && !word.includes('?') && !word.startsWith('!'),
      );
      current = aliases.length > 0 ? { aliases, hostname: undefined, user: undefined } : null;
      if (current) blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (key === 'hostname') current.hostname = words[0];
    else if (key === 'user') current.user = words[0];
  }

  return blocks.flatMap(({ aliases, hostname, user }) =>
    aliases.map((alias) => ({ alias, hostname, user })),
  );
}

/**
 * Role from an ssh alias like `imap-dp-dv-co`. Longest known role wins so a
 * role that prefixes another cannot shadow it.
 *
 * @param {string} alias
 * @returns {string | undefined}
 */
export function inferRole(alias) {
  const lower = String(alias).toLowerCase();
  const byLength = [...KNOWN_ROLES].sort((a, b) => b.length - a.length);
  return byLength.find((role) => lower === role || lower.startsWith(`${role}-`));
}

/**
 * Datacenter from the remainder of an alias, with a trailing instance index
 * dropped: `smtp-dp-dv-co-3` -> `dp-dv-co`.
 *
 * @param {string} alias
 * @param {string} role
 * @returns {string | undefined}
 */
export function inferDc(alias, role) {
  const rest = String(alias)
    .slice(role.length + 1)
    .replace(/-\d+$/, '');
  return rest || undefined;
}

/**
 * Scaffold a fleet from ssh config entries. Roles are inferred but never
 * applied silently: hosts whose alias does not match a known role are written
 * with an empty `roles` array for a human to classify, and reported back.
 *
 * @param {Array<{alias: string, hostname?: string, user?: string}>} entries
 * @returns {{fleet: object, unassigned: string[], skipped: string[]}}
 */
export function buildFleet(entries) {
  const usable = [];
  const skipped = [];
  for (const entry of entries) {
    if (!entry.hostname && !entry.user) skipped.push(entry.alias);
    else usable.push(entry);
  }

  const users = usable.map((entry) => entry.user).filter(Boolean);
  const tally = new Map();
  for (const user of users) tally.set(user, (tally.get(user) ?? 0) + 1);
  const commonUser = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

  const hosts = {};
  const unassigned = [];
  const rolesUsed = new Set();

  for (const { alias, user } of [...usable].sort((a, b) => a.alias.localeCompare(b.alias))) {
    const role = inferRole(alias);
    const entry = {};
    if (role) {
      entry.roles = [role];
      rolesUsed.add(role);
      const dc = inferDc(alias, role);
      if (dc) entry.dc = dc;
    } else {
      entry.roles = [];
      unassigned.push(alias);
    }
    if (user && commonUser && user !== commonUser) entry.user = user;
    hosts[alias] = entry;
  }

  const roles = {};
  for (const role of [...rolesUsed].sort()) {
    roles[role] = NON_NODE_ROLES.has(role) ? { capture: false } : { apps: [] };
  }

  const nodeMembers = NODE_GROUP.filter((role) => rolesUsed.has(role));

  const fleet = {
    version: FLEET_VERSION,
    defaults: {
      ...(commonUser ? { user: commonUser } : {}),
      concurrency: DEFAULT_CONCURRENCY,
      inspectorPort: DEFAULT_INSPECTOR_PORT,
    },
    roles,
    hosts,
    ...(nodeMembers.length > 0 ? { groups: { node: nodeMembers } } : {}),
  };

  return { fleet, unassigned, skipped };
}
