/**
 * Finding Node processes on a host: pm2's process list when pm2 is present,
 * otherwise `ps`. Also the per-pid check that gates every signal.
 */

const PM2_LOOKUP = 'command -v pm2 >/dev/null 2>&1 && pm2 jlist || "$HOME/n/bin/pm2" jlist';
const PS_COLUMNS = 'pid=,user=,rss=,etime=,comm=,args=';

/**
 * @typedef {object} ProcessRow
 * @property {'pm2'|'ps'} source
 * @property {number} pid
 * @property {string} [name]
 * @property {number} [pmId]
 * @property {string} [user]
 * @property {number} [rssBytes]
 * @property {string} [status]
 * @property {number} [uptimeMs]
 * @property {string} [execMode]
 * @property {number} [restarts]
 * @property {string} [args]
 * @property {boolean} [isPm2Daemon]
 */

/**
 * Parse `pm2 jlist` output, tolerating update banners before the JSON.
 * @param {string} text
 * @param {number} [now]
 * @returns {ProcessRow[]}
 */
export function parsePm2Jlist(text, now = Date.now()) {
  const start = text.indexOf('\n[') >= 0 ? text.indexOf('\n[') + 1 : text.indexOf('[');
  if (start < 0) throw new Error('pm2 jlist output contains no JSON array');
  const list = JSON.parse(text.slice(start));
  return list
    .filter((entry) => entry && typeof entry.pid === 'number')
    .map((entry) => ({
      source: 'pm2',
      pid: entry.pid,
      name: entry.name,
      pmId: entry.pm_id,
      rssBytes: entry.monit?.memory,
      status: entry.pm2_env?.status,
      uptimeMs:
        entry.pm2_env?.status === 'online' && entry.pm2_env?.pm_uptime
          ? now - entry.pm2_env.pm_uptime
          : undefined,
      execMode: entry.pm2_env?.exec_mode?.replace(/_mode$/, ''),
      restarts: entry.pm2_env?.restart_time,
    }));
}

/**
 * Parse `ps -o pid=,user=,rss=,etime=,comm=,args=` lines.
 * @param {string} text
 * @returns {ProcessRow[]}
 */
export function parsePs(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 5) continue;
    const [pid, user, rss, etime, comm, ...args] = parts;
    rows.push({
      source: 'ps',
      pid: Number(pid),
      user,
      rssBytes: Number(rss) * 1024,
      uptimeMs: parseEtime(etime),
      comm,
      args: args.join(' '),
    });
  }
  return rows;
}

/**
 * ps etime: "[[dd-]hh:]mm:ss"
 * @param {string} etime
 */
export function parseEtime(etime) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!match) return undefined;
  const [, d = 0, h = 0, m, s] = match;
  return ((Number(d) * 24 + Number(h)) * 3600 + Number(m) * 60 + Number(s)) * 1000;
}

const NODE_BINARY = /(^|\/)(node|nodejs)(\d+)?$/;

/**
 * Whether a ps row is a Node process, judged by the executable, not the
 * process title (pm2 rewrites titles).
 * @param {{comm?: string, args?: string}} row
 */
export function isNodeProcess(row) {
  if (row.comm && NODE_BINARY.test(row.comm)) return true;
  const first = row.args?.split(/\s+/)[0] ?? '';
  return NODE_BINARY.test(first);
}

/** @param {{args?: string, name?: string}} row */
export function isPm2Daemon(row) {
  return /PM2 v\d|God Daemon|pm2\/lib\/Daemon/i.test(row.args ?? '');
}

/**
 * Describe one pid. Throws when it does not exist.
 * @param {import('./remote/host.js').Remote} remote
 * @param {number} pid
 * @returns {Promise<ProcessRow & {isNode: boolean, comm: string}>}
 */
export async function describePid(remote, pid) {
  const { code, stdout } = await remote.exec('ps', ['-o', PS_COLUMNS, '-p', String(pid)]);
  const [row] = parsePs(stdout);
  if (code !== 0 || !row) throw new Error(`pid ${pid} not found on ${remote.label}`);
  return { ...row, isNode: isNodeProcess(row), isPm2Daemon: isPm2Daemon(row) };
}

/**
 * Refuse to touch anything that is not Node: SIGUSR1 terminates a process
 * that has no handler for it.
 * @param {import('./remote/host.js').Remote} remote
 * @param {number} pid
 */
export async function requireNodePid(remote, pid) {
  const info = await describePid(remote, pid);
  if (!info.isNode) {
    throw new Error(
      `pid ${pid} on ${remote.label} is "${info.comm}", not a Node process. ` +
        'Refusing to signal it (SIGUSR1 would terminate it).',
    );
  }
  if (info.isPm2Daemon) {
    throw new Error(`pid ${pid} is the pm2 daemon. Profile an app process instead (see ps).`);
  }
  return info;
}

/**
 * List Node processes: pm2's view first, `ps` for whatever pm2 does not know.
 * @param {import('./remote/host.js').Remote} remote
 * @returns {Promise<{rows: ProcessRow[], pm2: boolean}>}
 */
export async function listProcesses(remote) {
  let pm2Rows = [];
  let pm2 = false;
  try {
    const result = await remote.exec('sh', ['-c', PM2_LOOKUP]);
    if (result.code === 0 && result.stdout.includes('[')) {
      pm2Rows = parsePm2Jlist(result.stdout);
      pm2 = true;
    }
  } catch {
    // pm2 absent or not runnable as this user; fall through to ps
  }
  const ps = await remote.exec('ps', ['-eo', PS_COLUMNS]);
  const known = new Set(pm2Rows.map((row) => row.pid));
  const psRows = parsePs(ps.stdout)
    .filter((row) => isNodeProcess(row) && !known.has(row.pid))
    .map((row) => ({ ...row, isPm2Daemon: isPm2Daemon(row) }));
  const byPid = new Map(parsePs(ps.stdout).map((row) => [row.pid, row]));
  for (const row of pm2Rows) {
    const psRow = byPid.get(row.pid);
    if (psRow) {
      row.user = psRow.user;
      row.rssBytes ??= psRow.rssBytes;
      row.uptimeMs ??= psRow.uptimeMs;
    }
  }
  return { rows: [...pm2Rows, ...psRows].sort((a, b) => a.pid - b.pid), pm2 };
}
