/**
 * Probes: small read-only shell scripts the fleet commands run on hosts.
 *
 * A probe is one `.sh` file whose leading comment block is its metadata, so the
 * script stays readable and reviewable as a script:
 *
 *   #!/bin/sh
 *   # probe: pm2-exits
 *   # summary: pm2 process exits per hour
 *   # roles: node
 *   # mutates: false
 *   # timeout: 30s
 *   # param: app optional
 *
 * Rules the loader enforces, so a typo cannot become a surprise on a server:
 *   - `mutates: false` is required, and a conservative scan rejects scripts that
 *     visibly change state (rm, kill, pm2 restart, redirects to files, ...).
 *   - Unknown header keys are errors.
 *   - Parameters are validated and handed to the script as quoted environment
 *     variables (PROBE_<NAME>); user input is never spliced into the script.
 *   - `needs: sudo` probes are never run by the CLI; they are handed to the user.
 *
 * The script is sent as `sh -c '<script>'`, not on stdin: a command inside the
 * script that reads stdin (pm2, ssh, cat) could otherwise swallow the rest of it.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseDuration } from './config.js';
import { shellJoin } from './remote/host.js';
import { resolveHosts } from './inventory.js';

export const BUILTIN_PROBES_DIR = new URL('../probes/', import.meta.url);
export const PROBES_ENV = 'NODE_PROF_PROBES';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PARAM_NAME_PATTERN = /^[a-z][a-z0-9_]{0,24}$/;
/** Deliberately narrow: names, versions, paths without spaces or shell syntax. */
const PARAM_VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,63}$/;
const SHELLS = new Set(['sh', 'bash']);
const SINGLE_KEYS = new Set(['probe', 'summary', 'roles', 'mutates', 'timeout', 'shell', 'needs']);
const REPEATED_KEYS = new Set(['param']);
const MAX_SCRIPT_BYTES = 16 * 1024;
const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 256 * 1024;

/**
 * Commands and shapes that change state. A scan, not a sandbox: it catches the
 * mistakes, and a human still reads every probe before it ships.
 */
const MUTATION_PATTERNS = [
  [/\b(rm|rmdir|mv|cp|ln|chmod|chown|truncate|dd|tee|mkfs|mount|umount)\s/, 'modifies files'],
  [/\b(kill|killall|pkill|reboot|shutdown|halt|poweroff)\b/, 'signals or stops processes'],
  [
    /\bpm2\s+(restart|reload|stop|delete|start|scale|save|flush|kill|reset|update|startOrGracefulReload)\b/,
    'changes pm2',
  ],
  [
    /\bsystemctl\s+(restart|stop|start|reload|disable|enable|kill|mask|daemon-reload)\b/,
    'changes systemd',
  ],
  [
    /\b(apt|apt-get|dpkg|npm|pnpm|yarn)\s+(install|remove|purge|upgrade|update)\b/,
    'changes packages',
  ],
  [/\bsysctl\s+(-w|--write)\b/, 'writes kernel parameters'],
  [/\bcrontab\s+(-r|-e|-\s)/, 'edits the crontab'],
  // Output redirection to anything but /dev/null or a file descriptor.
  [/(?<![<>&])>>?\s*(?!&|\/dev\/null\b)\S/, 'redirects output to a file'],
];

/**
 * @typedef {object} ProbeParam
 * @property {string} name
 * @property {boolean} required
 *
 * @typedef {object} Probe
 * @property {string} id
 * @property {string} summary
 * @property {string[]} roles       Selector terms (role, group, host:x, all).
 * @property {number} timeoutMs
 * @property {'sh'|'bash'} shell
 * @property {'sudo'|undefined} needs
 * @property {ProbeParam[]} params
 * @property {string} script        The whole file.
 * @property {string} source        File it came from.
 */

/**
 * Drop heredoc bodies before scanning: they are data for another program (a
 * Node snippet with arrow functions, say), not shell. A reviewer still reads them.
 * @param {string} script
 */
function stripHeredocs(script) {
  return script.replace(/(<<-?\s*['"]?(\w+)['"]?[^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '$1');
}

/**
 * Parse and validate one probe file. Returns every problem found, not just the first.
 * @param {string} text
 * @param {string} [source]
 * @returns {{probe?: Probe, errors: string[]}}
 */
export function parseProbe(text, source = 'probe') {
  const errors = [];
  const fail = (message) => errors.push(`${source}: ${message}`);
  const header = new Map();
  const lines = text.split('\n');

  for (const [index, line] of lines.entries()) {
    if (index === 0 && line.startsWith('#!')) continue;
    if (line.trim() === '') continue;
    if (!line.startsWith('#')) break;
    const match = /^#\s*([a-z]+):\s*(.*?)\s*$/.exec(line);
    if (!match) continue; // an ordinary comment
    const [, key, value] = match;
    if (!SINGLE_KEYS.has(key) && !REPEATED_KEYS.has(key)) {
      fail(`unknown header key "${key}" on line ${index + 1}`);
      continue;
    }
    if (REPEATED_KEYS.has(key)) {
      header.set(key, [...(header.get(key) ?? []), value]);
    } else if (header.has(key)) {
      fail(`header key "${key}" given twice`);
    } else {
      header.set(key, value);
    }
  }

  const id = header.get('probe');
  if (!id) fail('missing "# probe: <id>"');
  else if (!ID_PATTERN.test(id)) fail(`id "${id}" must match ${ID_PATTERN}`);

  const summary = header.get('summary');
  if (!summary) fail('missing "# summary: ..."');

  if (header.get('mutates') !== 'false')
    fail('missing "# mutates: false" (probes must be read-only; anything else is refused)');

  const rolesRaw = header.get('roles');
  const roles = (rolesRaw ?? '')
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean);
  if (roles.length === 0) fail('missing "# roles: ..." (use "all" for every host)');

  let timeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  if (header.has('timeout')) {
    try {
      timeoutMs = parseDuration(header.get('timeout'));
    } catch {
      fail(`timeout "${header.get('timeout')}" is not a duration (try 30s)`);
    }
    if (timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS)
      fail(`timeout must be between 1ms and ${MAX_TIMEOUT_MS / 1000}s`);
  }

  const shell = header.get('shell') ?? 'sh';
  if (!SHELLS.has(shell)) fail(`shell must be one of ${[...SHELLS].join(', ')}`);

  const needs = header.get('needs');
  if (needs !== undefined && needs !== 'sudo') fail(`needs must be "sudo" when given`);

  const params = [];
  for (const spec of header.get('param') ?? []) {
    const [name, mode, ...extra] = spec.split(/\s+/);
    if (!PARAM_NAME_PATTERN.test(name ?? ''))
      fail(`param name "${name}" must match ${PARAM_NAME_PATTERN}`);
    else if (!['required', 'optional'].includes(mode) || extra.length > 0)
      fail(`param "${name}" must be "<name> required" or "<name> optional"`);
    else if (params.some((param) => param.name === name)) fail(`param "${name}" given twice`);
    else params.push({ name, required: mode === 'required' });
  }

  if (Buffer.byteLength(text) > MAX_SCRIPT_BYTES) fail(`larger than ${MAX_SCRIPT_BYTES} bytes`);

  const body = stripHeredocs(lines.filter((line) => !line.trimStart().startsWith('#')).join('\n'));
  for (const [pattern, why] of MUTATION_PATTERNS) {
    const hit = pattern.exec(body);
    if (hit) fail(`looks like it ${why} ("${hit[0].trim()}"); probes must be read-only`);
  }

  if (errors.length > 0) return { errors };
  return {
    errors,
    probe: {
      id,
      summary,
      roles,
      timeoutMs,
      shell: /** @type {'sh'|'bash'} */ (shell),
      needs: /** @type {'sudo'|undefined} */ (needs),
      params,
      script: text,
      source,
    },
  };
}

/**
 * Load every `*.sh` probe from the given directories. A later directory
 * overrides an earlier one with the same id (so a site can replace a built-in);
 * the same id twice in one directory is an error.
 *
 * @param {Array<string | URL>} dirs
 * @returns {Promise<Map<string, Probe>>}
 */
export async function loadProbes(dirs) {
  const probes = new Map();
  const errors = [];
  for (const dir of dirs) {
    let names;
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.sh')).sort();
    } catch (error) {
      if (error.code === 'ENOENT') {
        errors.push(`probe directory not found: ${dir instanceof URL ? dir.pathname : dir}`);
        continue;
      }
      throw error;
    }
    const seen = new Map();
    for (const name of names) {
      const file = path.join(dir instanceof URL ? dir.pathname : dir, name);
      const { probe, errors: problems } = parseProbe(await readFile(file, 'utf8'), file);
      errors.push(...problems);
      if (!probe) continue;
      if (seen.has(probe.id)) {
        errors.push(`${file}: probe id "${probe.id}" is also defined in ${seen.get(probe.id)}`);
        continue;
      }
      seen.set(probe.id, file);
      probes.set(probe.id, probe);
    }
  }
  if (errors.length > 0) throw new Error(`Invalid probes:\n  - ${errors.join('\n  - ')}`);
  return probes;
}

/**
 * Directories to load, lowest precedence first: built-ins, $NODE_PROF_PROBES
 * (colon separated), then --probes.
 * @param {{probes?: string[]}} values
 * @param {NodeJS.ProcessEnv} [env]
 */
export function probeDirs(values, env = process.env) {
  const fromEnv = (env[PROBES_ENV] ?? '').split(':').filter(Boolean);
  return [BUILTIN_PROBES_DIR, ...fromEnv, ...(values.probes ?? [])];
}

/**
 * Hosts a probe applies to, by its `roles` terms. A term that matches nothing in
 * this fleet (a probe for `logs` in a fleet with no such role) is simply no hosts.
 * A leading `-` removes hosts.
 *
 * @param {Probe} probe
 * @param {object} fleet
 * @returns {Set<string>}
 */
export function probeHosts(probe, fleet) {
  const include = new Set();
  const exclude = new Set();
  for (const term of probe.roles) {
    const negative = term.startsWith('-');
    let matched;
    try {
      matched = resolveHosts(fleet, negative ? term.slice(1) : term);
    } catch {
      matched = [];
    }
    for (const host of matched) (negative ? exclude : include).add(host.name);
  }
  for (const name of exclude) include.delete(name);
  return include;
}

/**
 * Check `--param name=value` pairs against the probe and return the values.
 * @param {Probe} probe
 * @param {string[]} pairs
 * @returns {Record<string, string>}
 */
export function resolveParams(probe, pairs = []) {
  const given = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new Error(`--param expects name=value, got "${pair}"`);
    given[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const known = new Set(probe.params.map((param) => param.name));
  for (const name of Object.keys(given)) {
    if (!known.has(name))
      throw new Error(
        `probe ${probe.id} has no parameter "${name}"` +
          (known.size > 0 ? ` (it takes: ${[...known].join(', ')})` : ' (it takes none)'),
      );
  }
  const values = {};
  for (const param of probe.params) {
    const value = given[param.name];
    if (value === undefined) {
      if (param.required) throw new Error(`probe ${probe.id} needs --param ${param.name}=<value>`);
      values[param.name] = '';
      continue;
    }
    if (!PARAM_VALUE_PATTERN.test(value))
      throw new Error(
        `--param ${param.name} "${value}" is not allowed (letters, digits and _ . : @ / - only, up to 64)`,
      );
    values[param.name] = value;
  }
  return values;
}

/**
 * The command a host runs: the shell, `-c`, and the script behind a small
 * preamble that fixes the locale and exports the parameters.
 *
 * @param {Probe} probe
 * @param {Record<string, string>} [params]
 * @returns {{cmd: string, args: string[]}}
 */
export function buildCommand(probe, params = {}) {
  const preamble = ['LC_ALL=C', 'export LC_ALL'];
  for (const param of probe.params) {
    const name = `PROBE_${param.name.toUpperCase()}`;
    preamble.push(`${name}=${shellJoin([params[param.name] ?? ''])}`, `export ${name}`);
  }
  return { cmd: probe.shell, args: ['-c', `${preamble.join('\n')}\n${probe.script}`] };
}
