/**
 * Command dispatch. Kept separate from cli.js so the Node version check runs
 * before anything that needs newer syntax or globals is loaded.
 */

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { summarizeCpuProfile, summarizeHeapProfile } from './analyze/cpuprofile.js';
import { looksLikeReport, summarizeReport } from './analyze/report.js';
import { diffHeapSnapshots, summarizeHeapSnapshot } from './analyze/heapsnapshot.js';
import { cpuProfile } from './capture/cpu.js';
import { takeHeapSnapshot } from './capture/heap.js';
import { DEFAULT_REPORT_DIR, fetchReports, validateReportDir } from './capture/reports.js';
import { allocationSample } from './capture/sample.js';
import { heapStats } from './capture/stats.js';
import { DEFAULTS, outputName, parseBytes, parseDuration } from './config.js';
import { DEFAULT_CONCURRENCY, DEFAULT_TIMEOUT_MS, fanout } from './fleet/fanout.js';
import { emit, formatBytes, formatMs, formatUptime, log, table } from './format.js';
import { GUIDE } from './guide.js';
import { CdpSession } from './cdp.js';
import { closeInspector, discover, ensureOpen, identify, rewriteWsUrl } from './inspector.js';
import {
  FLEET_FILENAME,
  buildFleet,
  loadFleet,
  parseSshConfig,
  resolveHosts,
  sshConfigPath,
  validateFleet,
} from './inventory.js';
import { listProcesses, requireNodePid } from './procs.js';
import {
  MAX_OUTPUT_BYTES,
  buildCommand,
  loadProbes,
  probeDirs,
  probeHosts,
  resolveParams,
} from './probes.js';
import { createHost, shellJoin } from './remote/host.js';

export const USAGE = `node-prof-cli <command> [options]

Capture (needs a pid; add --host for a remote server)
  stats <pid>              Heap used/total, rss, uptime; says whether a full snapshot is safe
  heap <pid>               Full heap snapshot -> .heapsnapshot (pauses the process)
  cpu <pid>                Sampling CPU profile over a window -> .cpuprofile
  heap-sample <pid>        Allocation sampling over a window -> .heapprofile
  detach <pid>             Close the inspector on a process
  ps                       List Node processes (pm2 view when available)

Analyse (local files, no process needed)
  summarize <file>         Top classes (.heapsnapshot), functions (.cpuprofile, .heapprofile),
                           crash analysis (Node diagnostic report, report.*.json)
  diff <a> <b>             What grew between two .heapsnapshot files

Reports (Node diagnostic reports written on a fatal error such as a full heap)
  fetch reports            Copy the newest report.*.json files from --host or --hosts to --out

Fleet (many hosts in one inventory; read-only)
  fleet init               Scaffold fleet.json from your ~/.ssh/config, for review
  fleet hosts              Show exactly which hosts a selector resolves to
  fleet lint               Check fleet.json for errors and warnings
  fleet ps                 Processes across a host set, in one table
  fleet probes             List the read-only probes and how many hosts each applies to
  fleet run <probe>        Run one probe across a host set; raw output per host

Other
  guide                    How to prepare, which capture to use, what is safe

Global options
  --host <user@host>       Remote host or ssh config alias (uses your ssh and ~/.ssh/config)
  --port <n>               Inspector port on the target (default: ${DEFAULTS.port})
  --ssh-opt <opt>          Extra ssh -o option; repeatable
  --no-compress            Do not compress the ssh tunnel (on by default; snapshots are JSON)
  --json                   One JSON object on stdout; progress on stderr
  --yes, -y                Skip confirmations
  --verbose                More progress output
  --help, -h

Capture options
  --out <dir>              Output directory (default: current directory)
  --keep-open              Leave the inspector open after the run
  --force                  heap: snapshot even above the size threshold
  --threshold <size>       heap: refuse above this used heap (default: 2G)
  --keep-partial           heap: keep a partial file if the target dies mid-capture
  --duration <time>        cpu (default: 30s), heap-sample (default: 60s); e.g. 45s, 2m
  --interval <us>          cpu: sampling interval in microseconds (default: ${DEFAULTS.cpuIntervalUs})
  --sampling-interval <b>  heap-sample: average bytes between samples (default: ${DEFAULTS.samplingIntervalBytes})
  --no-probe               ps: do not check which pid holds the inspector port

Analyse options
  --top <n>                Rows to show (default: ${DEFAULTS.top})

Fleet options
  --fleet <path>           Fleet file (default: $NODE_PROF_FLEET, ./${FLEET_FILENAME}, then
                           ~/.config/node-prof-cli/${FLEET_FILENAME})
  --hosts <selector>       all | <group> | <role> | host:x | role:x | group:x | dc:x
                           Comma separated to union; a leading - excludes (node,-mongo-1)
  --ssh-config <path>      ssh config read by fleet init and lint (default: ~/.ssh/config)
  --concurrency <n>        Hosts worked on at once (default: fleet defaults, else ${DEFAULT_CONCURRENCY})
  --timeout <time>         Wall clock allowed per host (default: 60s)
  --no-multiplex           Do not share one ssh connection per host
  --probes <dir>           Extra directory of probe .sh files; repeatable
                           (also $NODE_PROF_PROBES, colon separated; later overrides built-ins)
  --param <name=value>     fleet run: a probe parameter; repeatable

Fetch options
  --last <n>               fetch reports: newest n per host (default: 3)
  --remote-dir <path>      fetch reports: directory on the host (default: ${DEFAULT_REPORT_DIR})
`;

const OPTION_SPEC = {
  host: { type: 'string' },
  port: { type: 'string' },
  'ssh-opt': { type: 'string', multiple: true },
  compress: { type: 'boolean', default: true },
  json: { type: 'boolean', default: false },
  yes: { type: 'boolean', short: 'y', default: false },
  verbose: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  out: { type: 'string' },
  'keep-open': { type: 'boolean', default: false },
  force: { type: 'boolean', default: false },
  threshold: { type: 'string' },
  'keep-partial': { type: 'boolean', default: false },
  duration: { type: 'string' },
  interval: { type: 'string' },
  'sampling-interval': { type: 'string' },
  probe: { type: 'boolean', default: true },
  top: { type: 'string' },
  fleet: { type: 'string' },
  hosts: { type: 'string' },
  'ssh-config': { type: 'string' },
  concurrency: { type: 'string' },
  timeout: { type: 'string' },
  multiplex: { type: 'boolean', default: true },
  probes: { type: 'string', multiple: true },
  param: { type: 'string', multiple: true },
  last: { type: 'string' },
  'remote-dir': { type: 'string' },
};

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, REFUSED: 3 };

class UsageError extends Error {
  code = EXIT.USAGE;
}
class RefusedError extends Error {
  code = EXIT.REFUSED;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function main(argv) {
  let values;
  let positionals;
  let tokens;
  try {
    ({ values, positionals, tokens } = parseArgs({
      args: argv,
      options: OPTION_SPEC,
      allowPositionals: true,
      allowNegative: true,
      tokens: true,
    }));
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return values.help ? EXIT.OK : EXIT.USAGE;
  }
  const ctx = makeContext(values);
  try {
    const handler = COMMANDS[command];
    if (!handler) throw new UsageError(`Unknown command "${command}"\n\n${USAGE}`);
    warnIgnoredOptions(command, tokens, ctx);
    await handler(rest, ctx);
    return EXIT.OK;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    if (ctx.verbose && error.stack) process.stderr.write(`${error.stack}\n`);
    return error.code ?? EXIT.ERROR;
  }
}

const COMMON_OPTIONS = ['json', 'yes', 'verbose', 'help'];
const REMOTE_OPTIONS = ['host', 'port', 'ssh-opt', 'compress'];
const TARGET_OPTIONS = [...REMOTE_OPTIONS, 'keep-open'];
/** Which options each command reads. Anything else given is ignored, and we say so. */
const COMMAND_OPTIONS = {
  guide: [],
  ps: [...REMOTE_OPTIONS, 'probe'],
  stats: [...TARGET_OPTIONS, 'threshold'],
  heap: [...TARGET_OPTIONS, 'out', 'force', 'threshold', 'keep-partial'],
  cpu: [...TARGET_OPTIONS, 'out', 'duration', 'interval'],
  'heap-sample': [...TARGET_OPTIONS, 'out', 'duration', 'sampling-interval'],
  detach: REMOTE_OPTIONS,
  summarize: ['top'],
  diff: ['top'],
  fetch: [
    ...REMOTE_OPTIONS,
    'fleet',
    'hosts',
    'concurrency',
    'timeout',
    'multiplex',
    'out',
    'last',
    'remote-dir',
  ],
  fleet: [
    'fleet',
    'hosts',
    'ssh-config',
    'force',
    'concurrency',
    'timeout',
    'multiplex',
    'probes',
    'param',
  ],
};

/**
 * Warn about options the command does not use, such as `heap --duration`.
 * @param {string} command
 * @param {Array<{kind: string, name?: string}>} tokens
 * @param {{log: Function}} ctx
 */
function warnIgnoredOptions(command, tokens, ctx) {
  const allowed = new Set([...COMMON_OPTIONS, ...(COMMAND_OPTIONS[command] ?? [])]);
  const given = new Set(
    tokens.filter((token) => token.kind === 'option').map((token) => token.name),
  );
  const ignored = [...given].filter((name) => !allowed.has(name));
  if (ignored.length > 0) {
    ctx.log(`note: ${ignored.map((name) => `--${name}`).join(', ')} ignored by ${command}`);
  }
}

function makeContext(values) {
  const port = values.port === undefined ? DEFAULTS.port : Number(values.port);
  if (!Number.isInteger(port) || port <= 0) throw new UsageError(`--port must be a port number`);
  return {
    values,
    json: values.json,
    yes: values.yes,
    verbose: values.verbose,
    host: values.host,
    port,
    sshOpts: values['ssh-opt'] ?? [],
    compress: values.compress,
    outDir: values.out ?? DEFAULTS.outDir,
    top: values.top === undefined ? DEFAULTS.top : positiveInt(values.top, '--top'),
    fleetPath: values.fleet,
    concurrency:
      values.concurrency === undefined
        ? undefined
        : positiveInt(values.concurrency, '--concurrency'),
    timeoutMs: values.timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration(values.timeout),
    log,
    debug: values.verbose ? log : () => {},
  };
}

function positiveInt(raw, flag) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0)
    throw new UsageError(`${flag} must be a positive integer`);
  return value;
}

function pidArg(rest, command) {
  const pid = Number(rest[0]);
  if (!Number.isInteger(pid) || pid <= 0) throw new UsageError(`${command} needs a pid`);
  return pid;
}

function assertCaptureSupported() {
  if (process.platform === 'win32') {
    throw new Error(
      'Capture commands need SIGUSR1, which Windows does not have. Use --host to reach a Unix host.',
    );
  }
}

/**
 * Shared flow for every per-pid command: verify the pid is Node, open or find
 * the inspector, run the work, then close the inspector unless told not to.
 */
async function withTarget(pid, ctx, work) {
  assertCaptureSupported();
  const remote = createHost({ host: ctx.host, sshOpts: ctx.sshOpts, compress: ctx.compress });
  const proc = await requireNodePid(remote, pid);
  if (remote.user && proc.user && proc.user !== remote.user) {
    ctx.log(
      `warning: pid ${pid} is owned by ${proc.user} and you are ${remote.user}; ` +
        'signals may be denied.',
    );
  }
  const { session, endpoint, opened, info } = await ensureOpen(remote, pid, {
    port: ctx.port,
    log: ctx.debug,
  });
  let inspector = { opened, closed: false, detail: 'left open' };
  let result;
  try {
    result = await work({ session, remote, proc, info, endpoint });
  } finally {
    if (opened && !ctx.values['keep-open']) {
      const closed = await closeInspector(session, { endpoint });
      inspector = { opened, ...closed };
      if (!closed.closed) {
        ctx.log(
          `warning: ${closed.detail}; run \`node-prof-cli detach ${pid}${hostFlag(ctx)}\` later`,
        );
      }
    } else {
      session.close();
      if (!opened) inspector = { opened, closed: false, detail: 'was already open; left open' };
    }
    await endpoint.close();
  }
  return { ...result, inspector };
}

const hostFlag = (ctx) => (ctx.host ? ` --host ${ctx.host}` : '');

async function confirm(question, ctx) {
  if (ctx.yes) return true;
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new RefusedError(`${question} Re-run with --yes to confirm non-interactively.`);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function outputPath(ctx, pid, ext) {
  await mkdir(ctx.outDir, { recursive: true });
  return path.resolve(ctx.outDir, outputName(ctx.host, pid, ext));
}

/**
 * Ctrl-C during a timed capture ends the window early; a second Ctrl-C exits.
 */
function abortOnSigint(ctx) {
  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(130);
    ctx.log('\nStopping early (press Ctrl-C again to abort without saving)');
    controller.abort();
  };
  process.on('SIGINT', onSigint);
  return { signal: controller.signal, release: () => process.off('SIGINT', onSigint) };
}

const COMMANDS = {
  async guide() {
    process.stdout.write(GUIDE);
  },

  async fleet(rest, ctx) {
    const [sub, ...args] = rest;
    const known = Object.keys(FLEET_COMMANDS).join(', ');
    if (!sub) throw new UsageError(`fleet needs a subcommand: ${known}`);
    const handler = FLEET_COMMANDS[sub];
    if (!handler) throw new UsageError(`Unknown fleet subcommand "${sub}" (expected ${known})`);
    await handler(args, ctx);
  },

  async ps(_rest, ctx) {
    const remote = createHost({ host: ctx.host, sshOpts: ctx.sshOpts, compress: ctx.compress });
    const { rows, pm2 } = await listProcesses(remote);
    let holder;
    if (ctx.values.probe && rows.length > 0) {
      const endpoint = await remote.openInspectorPort(ctx.port);
      try {
        const targets = await discover(endpoint);
        const target = targets?.find((t) => t.type === 'node') ?? targets?.[0];
        if (target?.webSocketDebuggerUrl) {
          const session = await CdpSession.connect(
            rewriteWsUrl(target.webSocketDebuggerUrl, endpoint),
          );
          try {
            holder = (await identify(session)).pid;
          } finally {
            session.close();
          }
        }
      } catch (error) {
        ctx.debug(`probe skipped: ${error.message}`);
      } finally {
        await endpoint.close();
      }
    }
    const result = {
      host: remote.label,
      pm2,
      inspectorPort: ctx.port,
      inspectorHeldBy: holder ?? null,
      processes: rows.map((row) => ({ ...row, inspector: row.pid === holder })),
    };
    emit({
      json: ctx.json,
      result,
      text: () => {
        if (rows.length === 0) return `No Node processes found on ${remote.label}.`;
        const lines = table(
          result.processes.map((row) => ({
            src: row.source,
            name: row.isPm2Daemon ? '(pm2 daemon)' : (row.name ?? ''),
            id: row.pmId ?? '',
            pid: row.pid,
            user: row.user ?? '',
            rss: row.rssBytes ? formatBytes(row.rssBytes) : '',
            status: row.status ?? '',
            restarts: row.restarts ?? '',
            uptime: formatUptime(row.uptimeMs),
            inspector: row.inspector ? `open :${ctx.port}` : '',
          })),
          [
            { key: 'src', label: 'SRC' },
            { key: 'name', label: 'NAME' },
            { key: 'id', label: 'ID', align: 'right' },
            { key: 'pid', label: 'PID', align: 'right' },
            { key: 'user', label: 'USER' },
            { key: 'rss', label: 'RSS', align: 'right' },
            { key: 'status', label: 'STATUS' },
            { key: 'restarts', label: 'RESTARTS', align: 'right' },
            { key: 'uptime', label: 'UPTIME', align: 'right' },
            { key: 'inspector', label: 'INSPECTOR' },
          ],
        );
        const restarted = result.processes.filter((row) => row.restarts > 0).length;
        const note = pm2
          ? 'pm2 cluster apps list one row per instance; profile one pid at a time.' +
            (restarted > 0
              ? ` ${restarted} instance(s) have restarted; a young pid with growing RSS suggests max_memory_restart or crashes.`
              : '')
          : 'pm2 not found; showing every node process from ps.';
        return `${lines}\n\n${note}`;
      },
    });
  },

  async stats(rest, ctx) {
    const pid = pidArg(rest, 'stats');
    const threshold = ctx.values.threshold
      ? parseBytes(ctx.values.threshold)
      : DEFAULTS.heapThresholdBytes;
    const result = await withTarget(pid, ctx, async ({ session, proc, remote }) => ({
      host: remote.label,
      ...(await heapStats(session, { rssBytes: proc.rssBytes, threshold })),
    }));
    emit({
      json: ctx.json,
      result,
      text: () =>
        [
          `pid ${result.pid} on ${result.host}  (${result.nodeVersion}, up ${formatUptime(result.uptimeSec * 1000)})`,
          `heap used   ${formatBytes(result.heapUsedBytes)}`,
          `heap total  ${formatBytes(result.heapTotalBytes)}`,
          `rss         ${result.rssBytes ? formatBytes(result.rssBytes) : '-'}`,
          `full snapshot: ${
            result.safeForFullSnapshot
              ? `ok (under the ${formatBytes(result.thresholdBytes)} threshold); expect a ${formatBytes(result.estimatedSnapshotBytes[0])} to ${formatBytes(result.estimatedSnapshotBytes[1])} file`
              : `NOT recommended (used heap above ${formatBytes(result.thresholdBytes)}); use heap-sample or cpu, or --force`
          }`,
          `inspector: ${describeInspector(result.inspector)}`,
        ].join('\n'),
    });
  },

  async heap(rest, ctx) {
    const pid = pidArg(rest, 'heap');
    const threshold = ctx.values.threshold
      ? parseBytes(ctx.values.threshold)
      : DEFAULTS.heapThresholdBytes;
    const outFile = await outputPath(ctx, pid, 'heapsnapshot');
    const result = await withTarget(pid, ctx, async ({ session, remote }) => {
      const { usedSize } = await session.call('Runtime.getHeapUsage');
      if (usedSize > threshold && !ctx.values.force) {
        throw new RefusedError(
          `Used heap is ${formatBytes(usedSize)}, above the ${formatBytes(threshold)} threshold. ` +
            `A full snapshot would pause pid ${pid} and roughly double its memory. ` +
            'Prefer `heap-sample` or `cpu`; use --force (and --threshold) to proceed anyway.',
        );
      }
      if (!remote.isLocal) {
        const ok = await confirm(
          `Take a full heap snapshot of pid ${pid} on ${remote.label} (heap ${formatBytes(usedSize)})? ` +
            'The process pauses and its memory roughly doubles while serialising.',
          ctx,
        );
        if (!ok) throw new RefusedError('Cancelled.');
      }
      let lastReport = 0;
      const capture = await takeHeapSnapshot(session, {
        outFile,
        keepPartial: ctx.values['keep-partial'],
        log: ctx.log,
        onProgress: (done, total) => {
          if (!ctx.json && Date.now() - lastReport > 1000) {
            lastReport = Date.now();
            process.stderr.write(`\r  snapshot ${Math.round((done / total) * 100)}%`);
          }
        },
      });
      if (!ctx.json && lastReport) process.stderr.write('\r\x1b[2K');
      return { host: remote.label, pid, file: outFile, heapUsedBytes: usedSize, ...capture };
    });
    emit({
      json: ctx.json,
      result,
      text: () =>
        [
          `Heap snapshot of pid ${pid} on ${result.host} written`,
          `  file      ${result.file}`,
          `  size      ${formatBytes(result.bytes)} (heap used ${formatBytes(result.heapUsedBytes)})`,
          `  elapsed   ${formatMs(result.elapsedMs)}`,
          `  inspector ${describeInspector(result.inspector)}`,
          '',
          `Next: node-prof-cli summarize ${quote(result.file)}`,
          '      or Chrome DevTools > Memory > Load',
        ].join('\n'),
    });
  },

  async cpu(rest, ctx) {
    const pid = pidArg(rest, 'cpu');
    const durationMs = parseDuration(ctx.values.duration ?? DEFAULTS.cpuDurationMs / 1000);
    const intervalUs = ctx.values.interval
      ? positiveInt(ctx.values.interval, '--interval')
      : DEFAULTS.cpuIntervalUs;
    const outFile = await outputPath(ctx, pid, 'cpuprofile');
    const { signal, release } = abortOnSigint(ctx);
    let result;
    try {
      result = await withTarget(pid, ctx, async ({ session, remote }) => {
        ctx.log(
          `Profiling pid ${pid} on ${remote.label} for ${formatMs(durationMs)} (Ctrl-C to stop early)`,
        );
        const capture = await cpuProfile(session, { outFile, durationMs, intervalUs, signal });
        return { host: remote.label, pid, file: outFile, durationMs, intervalUs, ...capture };
      });
    } finally {
      release();
    }
    emit({
      json: ctx.json,
      result,
      text: () =>
        [
          `CPU profile of pid ${pid} on ${result.host} written${result.stoppedEarly ? ' (stopped early)' : ''}`,
          `  file      ${result.file}`,
          `  samples   ${result.samples} over ${formatMs(result.elapsedMs)}`,
          `  size      ${formatBytes(result.bytes)}`,
          `  inspector ${describeInspector(result.inspector)}`,
          '',
          `Next: node-prof-cli summarize ${quote(result.file)}`,
          '      or Chrome DevTools > Performance > Load, VS Code, speedscope.app',
        ].join('\n'),
    });
  },

  async 'heap-sample'(rest, ctx) {
    const pid = pidArg(rest, 'heap-sample');
    const durationMs = parseDuration(ctx.values.duration ?? DEFAULTS.sampleDurationMs / 1000);
    const samplingIntervalBytes = ctx.values['sampling-interval']
      ? parseBytes(ctx.values['sampling-interval'])
      : DEFAULTS.samplingIntervalBytes;
    const outFile = await outputPath(ctx, pid, 'heapprofile');
    const { signal, release } = abortOnSigint(ctx);
    let result;
    try {
      result = await withTarget(pid, ctx, async ({ session, remote }) => {
        ctx.log(
          `Sampling allocations of pid ${pid} on ${remote.label} for ${formatMs(durationMs)} (Ctrl-C to stop early)`,
        );
        const capture = await allocationSample(session, {
          outFile,
          durationMs,
          samplingIntervalBytes,
          signal,
        });
        return {
          host: remote.label,
          pid,
          file: outFile,
          durationMs,
          samplingIntervalBytes,
          ...capture,
        };
      });
    } finally {
      release();
    }
    emit({
      json: ctx.json,
      result,
      text: () =>
        [
          `Allocation profile of pid ${pid} on ${result.host} written${result.stoppedEarly ? ' (stopped early)' : ''}`,
          `  file      ${result.file}`,
          `  sampled   ${formatBytes(result.sampledBytes)} allocated over ${formatMs(result.elapsedMs)}`,
          `  size      ${formatBytes(result.bytes)}`,
          `  inspector ${describeInspector(result.inspector)}`,
          '',
          `Next: node-prof-cli summarize ${quote(result.file)}`,
          '      or Chrome DevTools > Memory > Load',
        ].join('\n'),
    });
  },

  async detach(rest, ctx) {
    const pid = pidArg(rest, 'detach');
    assertCaptureSupported();
    const remote = createHost({ host: ctx.host, sshOpts: ctx.sshOpts, compress: ctx.compress });
    const endpoint = await remote.openInspectorPort(ctx.port);
    let result;
    try {
      const targets = await discover(endpoint);
      const target = targets?.find((t) => t.type === 'node') ?? targets?.[0];
      if (!target?.webSocketDebuggerUrl) {
        result = {
          host: remote.label,
          pid,
          closed: true,
          detail: `no inspector on port ${ctx.port}`,
        };
      } else {
        const session = await CdpSession.connect(
          rewriteWsUrl(target.webSocketDebuggerUrl, endpoint),
        );
        const info = await identify(session);
        if (info.pid !== pid) {
          session.close();
          throw new Error(
            `Inspector port ${ctx.port} on ${remote.label} belongs to pid ${info.pid}, not ${pid}.`,
          );
        }
        result = { host: remote.label, pid, ...(await closeInspector(session, { endpoint })) };
      }
    } finally {
      await endpoint.close();
    }
    emit({
      json: ctx.json,
      result,
      text: () =>
        result.closed
          ? `Inspector on pid ${pid} (${result.host}) closed: ${result.detail}`
          : `Could not close the inspector on pid ${pid} (${result.host}): ${result.detail}`,
    });
  },

  async summarize(rest, ctx) {
    const file = rest[0];
    if (!file) throw new UsageError('summarize needs a file');
    const ext = path.extname(file).toLowerCase();
    let result;
    if (ext === '.heapsnapshot') {
      result = await summarizeHeapSnapshot(file, { top: ctx.top, onProgress: progressBar(ctx) });
      finishProgress(ctx);
      emit({ json: ctx.json, result, text: () => renderHeapSummary(result) });
    } else if (ext === '.cpuprofile') {
      result = await summarizeCpuProfile(file, { top: ctx.top });
      emit({ json: ctx.json, result, text: () => renderCpuSummary(result) });
    } else if (ext === '.heapprofile') {
      result = await summarizeHeapProfile(file, { top: ctx.top });
      emit({ json: ctx.json, result, text: () => renderHeapProfileSummary(result) });
    } else if (ext === '.json' && looksLikeReport(await readJsonOrNull(file))) {
      result = await summarizeReport(file);
      emit({ json: ctx.json, result, text: () => renderReportSummary(result) });
    } else {
      throw new UsageError(
        `Unknown file type "${ext}"; expected .heapsnapshot, .cpuprofile, .heapprofile or a Node diagnostic report (.json)`,
      );
    }
  },

  /** Copy diagnostic reports from hosts. Read-only on the host; the copy is mode 0600. */
  async fetch(rest, ctx) {
    const [what, ...extra] = rest;
    if (what !== 'reports') throw new UsageError('fetch needs what to fetch: reports');
    if (extra.length > 0)
      throw new UsageError(`fetch reports takes no arguments, got: ${extra.join(' ')}`);
    const last = ctx.values.last === undefined ? 3 : positiveInt(ctx.values.last, '--last');
    let dir;
    try {
      dir = validateReportDir(ctx.values['remote-dir'] ?? DEFAULT_REPORT_DIR);
    } catch (error) {
      throw new UsageError(error.message);
    }
    const outDir = path.resolve(ctx.values.out ?? 'reports');

    let targets;
    let source;
    if (ctx.host) {
      targets = [{ name: ctx.host.replace(/^.*@/, ''), ssh: ctx.host, sshOpts: ctx.sshOpts }];
      source = '--host';
    } else {
      const loaded = await loadFleet({ file: ctx.fleetPath });
      source = loaded.source;
      const selector = ctx.values.hosts ?? 'all';
      targets = resolveHosts(loaded.fleet, selector);
      if (targets.length === 0) throw new Error(`No hosts match "${selector}" in ${source}`);
    }

    const hosts = targets.map((descriptor) => ({
      descriptor,
      remote: createHost({
        host: descriptor.ssh,
        sshOpts: descriptor.sshOpts,
        multiplex: ctx.values.multiplex,
      }),
    }));

    let outcomes;
    try {
      outcomes = await fanout(
        hosts,
        ({ descriptor, remote }) =>
          fetchReports(remote, { label: descriptor.name, dir, last, outDir }),
        {
          concurrency: ctx.concurrency ?? 8,
          timeoutMs: Math.max(ctx.timeoutMs, 120_000),
          onSettled: ({ item, ok, value, error }) =>
            ctx.debug(
              `${item.descriptor.name}: ${ok ? `${value.length} report(s)` : error.message}`,
            ),
        },
      );
    } finally {
      await Promise.all(hosts.map(({ remote }) => remote.close()));
    }

    const results = outcomes.map(({ item, ok, value, error }) => ({
      host: item.descriptor.name,
      ok,
      error: ok ? undefined : error.message,
      reports: ok ? value : [],
    }));

    emit({
      json: ctx.json,
      result: { source, remoteDir: dir, outDir, hosts: results },
      text: () => {
        const rows = results.flatMap((entry) =>
          entry.reports.map((report) => ({
            host: entry.host,
            time: report.summary?.time ?? '',
            event: report.summary?.event ?? (report.status === 'failed' ? report.error : ''),
            heap: report.summary?.heapUsedBytes
              ? `${formatBytes(report.summary.heapUsedBytes)} / ${formatBytes(report.summary.heapLimitBytes)}`
              : '',
            stack: report.summary ? (report.summary.hasJsStack ? 'yes' : 'no') : '',
            status: report.status,
            file: path.relative(process.cwd(), report.file) || report.file,
          })),
        );
        const lines = [];
        if (rows.length > 0)
          lines.push(
            table(rows, [
              { key: 'host', label: 'HOST' },
              { key: 'time', label: 'TIME' },
              { key: 'event', label: 'EVENT' },
              { key: 'heap', label: 'HEAP USED / LIMIT', align: 'right' },
              { key: 'stack', label: 'JS STACK' },
              { key: 'status', label: 'STATUS' },
              { key: 'file', label: 'FILE' },
            ]),
            '',
          );
        const reached = results.filter((entry) => entry.ok).length;
        lines.push(
          `${reached}/${results.length} host(s) reached, ${rows.length} report(s) in ${dir}`,
        );
        if (rows.length === 0 && reached > 0)
          lines.push(
            `No reports found. They exist only where node ran with --report-on-fatalerror.`,
          );
        const failed = results.filter((entry) => !entry.ok);
        if (failed.length > 0)
          lines.push(
            '',
            'not reached:',
            ...failed.map((entry) => `  ${entry.host}: ${entry.error}`),
          );
        if (rows.length > 0)
          lines.push(
            '',
            'Reports contain the process environment (secrets included); copies are mode 0600. Do not share them.',
            `Next: node-prof-cli summarize ${quote(rows[0].file)}`,
          );
        return lines.join('\n');
      },
    });
  },

  async diff(rest, ctx) {
    const [a, b] = rest;
    if (!a || !b) throw new UsageError('diff needs two .heapsnapshot files');
    const result = await diffHeapSnapshots(a, b, { top: ctx.top, onProgress: progressBar(ctx) });
    finishProgress(ctx);
    emit({ json: ctx.json, result, text: () => renderHeapDiff(result) });
  },
};

function progressBar(ctx) {
  let last = 0;
  return (read, total) => {
    if (ctx.json || total < 64 * 1024 ** 2) return;
    if (Date.now() - last < 500 && read < total) return;
    last = Date.now();
    process.stderr.write(
      `\r  reading ${Math.round((read / total) * 100)}% of ${formatBytes(total)}`,
    );
  };
}

function finishProgress(ctx) {
  if (!ctx.json) process.stderr.write('\r\x1b[2K');
}

function describeInspector(inspector) {
  if (!inspector) return '-';
  if (!inspector.opened) return 'was already open; left open';
  return inspector.closed ? 'closed' : `still open (${inspector.detail})`;
}

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function renderReportSummary(result) {
  const { heap } = result;
  const lines = [
    result.file,
    `${result.event}${result.trigger ? ` (${result.trigger})` : ''}`,
    `${result.time ?? ''}  pid ${result.pid}  node ${result.nodeVersion}  cwd ${result.cwd}`,
    `command: ${result.commandLine.join(' ')}`,
    '',
    `heap used   ${formatBytes(heap.usedBytes)} of a ${formatBytes(heap.limitBytes)} limit` +
      (heap.usedPercent === undefined ? '' : ` (${heap.usedPercent.toFixed(0)}%)`) +
      (result.heapLimitFlagMb
        ? `  [--max-old-space-size=${result.heapLimitFlagMb}]`
        : '  [default limit]'),
    `rss         ${formatBytes(result.rssBytes)}` +
      (result.systemFreeBytes === undefined
        ? ''
        : `   host free ${formatBytes(result.systemFreeBytes)} of ${formatBytes(result.systemTotalBytes)}`),
    `external    ${formatBytes(heap.externalBytes)}` +
      (result.cpuSeconds === undefined
        ? ''
        : `   cpu ${result.cpuSeconds.toFixed(0)} s over the process lifetime`),
    '',
    table(
      heap.spaces.map((space) => ({
        space: space.name,
        used: formatBytes(space.usedBytes),
        pct: `${space.percent.toFixed(1)}%`,
      })),
      [
        { key: 'space', label: 'HEAP SPACE' },
        { key: 'used', label: 'USED', align: 'right' },
        { key: 'pct', label: '%', align: 'right' },
      ],
    ),
    '',
  ];
  if (result.jsStack.available) {
    lines.push(
      'JavaScript stack:',
      ...result.jsStack.frames.slice(0, 15).map((frame) => `  ${frame}`),
    );
  } else {
    lines.push('JavaScript stack: none');
  }
  if (result.nativeFrames.length > 0)
    lines.push(
      '',
      'native frames (after the failure handler):',
      ...result.nativeFrames.map((frame) => `  ${frame}`),
    );
  if (result.notes.length > 0) lines.push('', ...result.notes.map((note) => `- ${note}`));
  return lines.join('\n');
}

const quote = (file) => (/[\s'"]/.test(file) ? JSON.stringify(file) : file);

function renderHeapSummary(result) {
  const rows = result.classes.map((row) => ({
    name: row.name,
    count: row.count.toLocaleString(),
    size: formatBytes(row.selfSize),
    pct: `${((row.selfSize / result.totalSelfSize) * 100).toFixed(1)}%`,
  }));
  return [
    `${result.file}`,
    `${result.nodeCount.toLocaleString()} objects, ${formatBytes(result.totalSelfSize)} shallow, ${result.classCount.toLocaleString()} classes, file ${formatBytes(result.fileBytes)}`,
    '',
    table(rows, [
      { key: 'name', label: 'CLASS' },
      { key: 'count', label: 'COUNT', align: 'right' },
      { key: 'size', label: 'SHALLOW', align: 'right' },
      { key: 'pct', label: '%', align: 'right' },
    ]),
    '',
    'Shallow sizes only (what DevTools Memory > Summary shows). Retained sizes and retainer paths need Chrome DevTools > Memory > Load.',
  ].join('\n');
}

function renderHeapDiff(result) {
  const signed = (n, fmt = (v) => v.toLocaleString()) => (n > 0 ? `+${fmt(n)}` : fmt(n));
  const rows = result.rows.map((row) => ({
    name: row.name,
    countA: row.countA.toLocaleString(),
    countB: row.countB.toLocaleString(),
    countDelta: signed(row.countDelta),
    sizeDelta: signed(row.sizeDelta, (v) => (v < 0 ? `-${formatBytes(-v)}` : formatBytes(v))),
  }));
  return [
    `A: ${result.fileA}  (${result.nodeCountA.toLocaleString()} objects, ${formatBytes(result.totalSelfSizeA)})`,
    `B: ${result.fileB}  (${result.nodeCountB.toLocaleString()} objects, ${formatBytes(result.totalSelfSizeB)})`,
    `${result.changedClasses.toLocaleString()} classes changed; sorted by absolute shallow-size change`,
    '',
    table(rows, [
      { key: 'name', label: 'CLASS' },
      { key: 'countA', label: 'COUNT A', align: 'right' },
      { key: 'countB', label: 'COUNT B', align: 'right' },
      { key: 'countDelta', label: 'DELTA', align: 'right' },
      { key: 'sizeDelta', label: 'SHALLOW DELTA', align: 'right' },
    ]),
  ].join('\n');
}

function renderCpuSummary(result) {
  const rows = result.rows.map((row) => ({
    name: row.name,
    self: formatMs(row.selfMs),
    pct: `${row.selfPercent.toFixed(1)}%`,
    total: formatMs(row.totalMs),
  }));
  return [
    `${result.file}`,
    `${formatMs(result.durationMs)} profiled, ${result.samples.toLocaleString()} samples, ${result.functions.toLocaleString()} functions`,
    '',
    table(rows, [
      { key: 'name', label: 'FUNCTION' },
      { key: 'self', label: 'SELF', align: 'right' },
      { key: 'pct', label: '%', align: 'right' },
      { key: 'total', label: 'TOTAL', align: 'right' },
    ]),
    '',
    '(program), (idle) and (garbage collector) are V8 bookkeeping rows. Open the file in Chrome DevTools or speedscope.app for the flame chart.',
  ].join('\n');
}

function renderHeapProfileSummary(result) {
  const rows = result.rows.map((row) => ({
    name: row.name,
    bytes: formatBytes(row.selfBytes),
    pct: `${row.percent.toFixed(1)}%`,
  }));
  return [
    `${result.file}`,
    `${formatBytes(result.sampledBytes)} sampled across ${result.functions.toLocaleString()} functions`,
    '',
    table(rows, [
      { key: 'name', label: 'FUNCTION' },
      { key: 'bytes', label: 'ALLOCATED', align: 'right' },
      { key: 'pct', label: '%', align: 'right' },
    ]),
    '',
    'Allocations attributed to the function that made them, sampled. Open in Chrome DevTools > Memory for the call tree.',
  ].join('\n');
}

/* ---------------------------------------------------------------- fleet -- */

async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readSshConfig(ctx) {
  const file = ctx.values['ssh-config'] ?? sshConfigPath();
  return { file, entries: parseSshConfig(await readFile(file, 'utf8')) };
}

const FLEET_COMMANDS = {
  /** Scaffold a fleet file from ssh config. Writes for review; infers nothing at run time. */
  /**
   * Processes across a host set. Read-only by construction: no signals, no
   * tunnels and no inspector probe, so it is safe to point at the whole fleet.
   */
  async ps(_rest, ctx) {
    const { fleet, source } = await loadFleet({ file: ctx.fleetPath });
    const selector = ctx.values.hosts ?? 'all';
    const selected = resolveHosts(fleet, selector);
    if (selected.length === 0) throw new Error(`No hosts match "${selector}" in ${source}`);

    const targets = selected.map((descriptor) => ({
      descriptor,
      remote: createHost({
        host: descriptor.ssh,
        sshOpts: descriptor.sshOpts,
        multiplex: ctx.values.multiplex,
      }),
    }));

    let outcomes;
    try {
      outcomes = await fanout(targets, ({ remote }) => listProcesses(remote), {
        concurrency: ctx.concurrency ?? fleet.defaults?.concurrency ?? DEFAULT_CONCURRENCY,
        timeoutMs: ctx.timeoutMs,
        onSettled: ({ item, ok, value, error, elapsedMs }) =>
          ctx.debug(
            `${item.descriptor.name}: ` +
              `${ok ? `${value.rows.length} process(es)` : error.message} ` +
              `(${formatMs(elapsedMs)})`,
          ),
      });
    } finally {
      await Promise.all(targets.map(({ remote }) => remote.close()));
    }

    const hosts = outcomes.map(({ item, ok, value, error, elapsedMs }) => {
      const processes = ok ? value.rows : [];
      const running = new Set(processes.filter((row) => !row.isPm2Daemon).map((row) => row.name));
      return {
        host: item.descriptor.name,
        roles: item.descriptor.roles,
        ok,
        error: ok ? undefined : error.message,
        pm2: ok ? value.pm2 : undefined,
        elapsedMs,
        // Only claim an app is missing on a host we actually reached; an
        // unreachable host tells us nothing about what is running on it.
        missing: ok ? item.descriptor.apps.filter((app) => !running.has(app)) : [],
        processes,
      };
    });

    emit({
      json: ctx.json,
      result: { fleet: source, selector, hosts },
      text: () => {
        const rows = hosts.flatMap((entry) =>
          entry.processes.map((row) => ({
            host: entry.host,
            name: row.isPm2Daemon ? '(pm2 daemon)' : (row.name ?? ''),
            id: row.pmId ?? '',
            pid: row.pid,
            rss: row.rssBytes ? formatBytes(row.rssBytes) : '',
            status: row.status ?? '',
            restarts: row.restarts ?? '',
            uptime: formatUptime(row.uptimeMs),
          })),
        );

        const lines = [];
        if (rows.length > 0)
          lines.push(
            table(rows, [
              { key: 'host', label: 'HOST' },
              { key: 'name', label: 'NAME' },
              { key: 'id', label: 'ID', align: 'right' },
              { key: 'pid', label: 'PID', align: 'right' },
              { key: 'rss', label: 'RSS', align: 'right' },
              { key: 'status', label: 'STATUS' },
              { key: 'restarts', label: 'RESTARTS', align: 'right' },
              { key: 'uptime', label: 'UPTIME', align: 'right' },
            ]),
            '',
          );

        const reached = hosts.filter((entry) => entry.ok).length;
        lines.push(`${reached}/${hosts.length} host(s) reached, ${rows.length} process(es)`);

        const churn = hosts
          .flatMap((entry) =>
            entry.processes
              .filter((row) => (row.restarts ?? 0) > 0)
              .map((row) => ({ host: entry.host, name: row.name, restarts: row.restarts })),
          )
          .sort((a, b) => b.restarts - a.restarts)
          .slice(0, 5);
        if (churn.length > 0)
          lines.push(
            '',
            'most restarts:',
            ...churn.map((row) => `  ${row.host}/${row.name} ${row.restarts}`),
          );

        const missing = hosts.filter((entry) => entry.missing.length > 0);
        if (missing.length > 0)
          lines.push(
            '',
            'expected by the fleet file but not running:',
            ...missing.map((entry) => `  ${entry.host}: ${entry.missing.join(', ')}`),
          );

        const failed = hosts.filter((entry) => !entry.ok);
        if (failed.length > 0)
          lines.push(
            '',
            'not reached:',
            ...failed.map((entry) => `  ${entry.host}: ${entry.error}`),
          );

        return lines.join('\n');
      },
    });
  },

  /** The probes available, and how many hosts of the fleet each applies to. */
  async probes(_rest, ctx) {
    const probes = await loadProbes(probeDirs(ctx.values));
    let fleet;
    try {
      ({ fleet } = await loadFleet({ file: ctx.fleetPath }));
    } catch (error) {
      ctx.debug(`no fleet loaded (${error.message}); not counting hosts`);
    }

    const list = [...probes.values()].map((probe) => ({
      id: probe.id,
      summary: probe.summary,
      roles: probe.roles,
      needs: probe.needs,
      timeoutMs: probe.timeoutMs,
      params: probe.params,
      hosts: fleet ? [...probeHosts(probe, fleet)] : undefined,
      source: probe.source,
    }));

    emit({
      json: ctx.json,
      result: { probes: list },
      text: () => {
        const rows = list.map((probe) => ({
          id: probe.id,
          roles: probe.roles.join(','),
          hosts: probe.hosts ? probe.hosts.length : '-',
          flags: [
            probe.needs ? `needs ${probe.needs}` : '',
            ...probe.params.map((param) => `${param.name}${param.required ? '!' : '?'}`),
          ]
            .filter(Boolean)
            .join(' '),
          summary: probe.summary,
        }));
        return [
          table(rows, [
            { key: 'id', label: 'PROBE' },
            { key: 'roles', label: 'ROLES' },
            { key: 'hosts', label: 'HOSTS', align: 'right' },
            { key: 'flags', label: 'NOTES' },
            { key: 'summary', label: 'SUMMARY' },
          ]),
          '',
          `${list.length} probe(s). All are read-only; "needs sudo" probes are printed for you to run, never run by the CLI.`,
          'Notes: name! = required parameter, name? = optional (--param name=value).',
        ].join('\n');
      },
    });
  },

  /**
   * Run one probe on every applicable host of a selection. Read-only by
   * construction (see probes.js); a probe that needs sudo is handed to the user.
   */
  async run(rest, ctx) {
    const [id, ...extra] = rest;
    if (!id) throw new UsageError('fleet run needs a probe id (see `node-prof-cli fleet probes`)');
    if (extra.length > 0) throw new UsageError(`fleet run takes one probe, got: ${rest.join(' ')}`);

    const probes = await loadProbes(probeDirs(ctx.values));
    const probe = probes.get(id);
    if (!probe)
      throw new UsageError(`Unknown probe "${id}" (known: ${[...probes.keys()].join(', ')})`);
    let params;
    try {
      params = resolveParams(probe, ctx.values.param);
    } catch (error) {
      throw new UsageError(error.message);
    }

    const { fleet, source } = await loadFleet({ file: ctx.fleetPath });
    const selector = ctx.values.hosts ?? 'all';
    const selected = resolveHosts(fleet, selector);
    if (selected.length === 0) throw new Error(`No hosts match "${selector}" in ${source}`);

    // Probes are read-only, so unlike captures they may run on hosts marked
    // `capture: false` (mongo, redis): that flag is about signalling processes.
    const applicable = probeHosts(probe, fleet);
    const targets = selected.filter((host) => applicable.has(host.name));
    const skipped = selected.filter((host) => !applicable.has(host.name)).map((host) => host.name);
    if (targets.length === 0)
      throw new Error(
        `probe ${id} applies to ${probe.roles.join(', ')}; none of the ${selected.length} selected host(s) match`,
      );

    const { cmd, args } = buildCommand(probe, params);

    if (probe.needs === 'sudo') {
      const lines = [
        `probe ${id} needs sudo, so the CLI will not run it. Run it yourself on each host:`,
        '',
        ...targets.map(
          (host) =>
            `  ${host.name}\n    ssh ${host.ssh} -- ${shellJoin([shellJoin(['sudo', cmd, ...args])])}`,
        ),
      ];
      emit({
        json: ctx.json,
        result: {
          probe: id,
          handoff: targets.map((host) => ({
            host: host.name,
            ssh: host.ssh,
            command: shellJoin(['sudo', cmd, ...args]),
          })),
        },
        text: () => lines.join('\n'),
      });
      throw new RefusedError(`probe ${id} needs sudo; commands printed above for you to run`);
    }

    const timeoutMs = ctx.values.timeout !== undefined ? ctx.timeoutMs : probe.timeoutMs;
    const hosts = targets.map((descriptor) => ({
      descriptor,
      remote: createHost({
        host: descriptor.ssh,
        sshOpts: descriptor.sshOpts,
        multiplex: ctx.values.multiplex,
      }),
    }));

    let outcomes;
    try {
      outcomes = await fanout(
        hosts,
        ({ remote }) => remote.exec(cmd, args, { timeoutMs, maxBytes: MAX_OUTPUT_BYTES }),
        {
          concurrency: ctx.concurrency ?? fleet.defaults?.concurrency ?? DEFAULT_CONCURRENCY,
          // The exec has its own timeout and kills ssh; this is only the backstop.
          timeoutMs: timeoutMs + 5000,
          onSettled: ({ item, ok, value, error, elapsedMs }) =>
            ctx.debug(
              `${item.descriptor.name}: ${ok ? `exit ${value.code}` : error.message} (${formatMs(elapsedMs)})`,
            ),
        },
      );
    } finally {
      await Promise.all(hosts.map(({ remote }) => remote.close()));
    }

    const results = outcomes.map(({ item, ok, value, error, elapsedMs }) => ({
      host: item.descriptor.name,
      roles: item.descriptor.roles,
      ok,
      error: ok ? undefined : error.message,
      // A non-zero exit is data, not failure: `grep` exits 1 when it finds nothing.
      exitCode: ok ? value.code : undefined,
      stdout: ok ? value.stdout : '',
      stderr: ok ? value.stderr : '',
      truncated: ok ? Boolean(value.truncated) : false,
      elapsedMs,
    }));

    emit({
      json: ctx.json,
      result: { fleet: source, probe: id, selector, params, hosts: results, skipped },
      text: () => {
        const lines = [];
        for (const entry of results) {
          lines.push(
            `== ${entry.host} (${entry.roles.join(',') || '-'}) ${formatMs(entry.elapsedMs)} ==`,
          );
          if (!entry.ok) {
            lines.push(`  not reached: ${entry.error}`, '');
            continue;
          }
          const out = entry.stdout.replace(/\s+$/, '');
          if (out) lines.push(out);
          const err = entry.stderr.replace(/\s+$/, '');
          if (err) lines.push('-- stderr --', err);
          if (entry.exitCode !== 0) lines.push(`(exit ${entry.exitCode})`);
          if (entry.truncated)
            lines.push(`(output cut at ${formatBytes(MAX_OUTPUT_BYTES)} per stream)`);
          lines.push('');
        }
        const reached = results.filter((entry) => entry.ok).length;
        lines.push(`${reached}/${results.length} host(s) ran ${id}`);
        if (skipped.length > 0)
          lines.push(
            `not applicable (probe roles: ${probe.roles.join(',')}): ${skipped.join(', ')}`,
          );
        return lines.join('\n');
      },
    });
  },

  async init(_rest, ctx) {
    const target = path.resolve(ctx.fleetPath ?? FLEET_FILENAME);
    if (!ctx.values.force && (await fileExists(target)))
      throw new RefusedError(`${target} already exists; re-run with --force to overwrite it`);

    let source;
    let entries;
    try {
      ({ file: source, entries } = await readSshConfig(ctx));
    } catch (error) {
      throw new Error(`Cannot read ssh config: ${error.message}`, { cause: error });
    }

    const { fleet, unassigned, skipped } = buildFleet(entries);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(fleet, null, 2)}\n`);

    const hosts = Object.keys(fleet.hosts).length;
    const roles = Object.keys(fleet.roles).length;
    emit({
      json: ctx.json,
      result: { file: target, source, hosts, roles, unassigned, skipped },
      text: () => {
        const lines = [`Wrote ${target} from ${source}: ${hosts} hosts, ${roles} roles.`];
        if (unassigned.length > 0)
          lines.push(
            '',
            `${unassigned.length} host(s) need a role (written with "roles": []):`,
            ...unassigned.map((name) => `  ${name}`),
          );
        if (skipped.length > 0)
          lines.push('', `Skipped (no HostName or User): ${skipped.join(', ')}`);
        lines.push('', 'Next: fill in roles[].apps, then run `node-prof-cli fleet lint`.');
        return lines.join('\n');
      },
    });
  },

  /** Resolve a selector and show the blast radius before anything touches a host. */
  async hosts(_rest, ctx) {
    const { fleet, source } = await loadFleet({ file: ctx.fleetPath });
    const selector = ctx.values.hosts ?? 'all';
    const selected = resolveHosts(fleet, selector);
    const expected = selected.reduce((sum, host) => sum + host.apps.length, 0);
    const noCapture = selected.filter((host) => !host.capture).length;

    emit({
      json: ctx.json,
      result: { fleet: source, selector, hosts: selected },
      text: () => {
        if (selected.length === 0) return `No hosts match "${selector}" in ${source}.`;
        const rows = table(
          selected.map((host) => ({
            host: host.name,
            roles: host.roles.join(',') || '-',
            dc: host.dc ?? '',
            capture: host.capture ? 'yes' : 'no',
            apps: host.apps.length,
            ssh: host.ssh === host.name ? '' : host.ssh,
          })),
          [
            { key: 'host', label: 'HOST' },
            { key: 'roles', label: 'ROLES' },
            { key: 'dc', label: 'DC' },
            { key: 'capture', label: 'CAPTURE' },
            { key: 'apps', label: 'APPS', align: 'right' },
            { key: 'ssh', label: 'SSH' },
          ],
        );
        const summary = [`${selected.length} host(s)`, `${expected} expected process(es)`];
        if (noCapture > 0) summary.push(`${noCapture} not a capture target`);
        return `${rows}\n${summary.join(', ')}`;
      },
    });
  },

  /** Static checks only; never touches the network. Exits 1 when there are errors. */
  async lint(_rest, ctx) {
    const { fleet, source } = await loadFleet({ file: ctx.fleetPath });
    let sshAliases;
    try {
      const { entries } = await readSshConfig(ctx);
      sshAliases = new Set(entries.map((entry) => entry.alias));
    } catch {
      ctx.debug('ssh config not readable; skipping alias checks');
    }

    const { errors, warnings } = validateFleet(fleet, { sshAliases });
    const hosts = Object.keys(fleet.hosts ?? {}).length;
    const roles = Object.keys(fleet.roles ?? {}).length;

    emit({
      json: ctx.json,
      result: { fleet: source, ok: errors.length === 0, hosts, roles, errors, warnings },
      text: () => {
        const lines = [];
        if (errors.length > 0)
          lines.push(`errors (${errors.length})`, ...errors.map((message) => `  - ${message}`));
        if (warnings.length > 0) {
          if (lines.length > 0) lines.push('');
          lines.push(
            `warnings (${warnings.length})`,
            ...warnings.map((message) => `  - ${message}`),
          );
        }
        if (lines.length > 0) lines.push('');
        lines.push(
          errors.length === 0
            ? `${source}: ok (${hosts} hosts, ${roles} roles, ${warnings.length} warning(s))`
            : `${source}: ${errors.length} error(s), ${warnings.length} warning(s)`,
        );
        return lines.join('\n');
      },
    });

    if (errors.length > 0)
      throw Object.assign(new Error(`${source} has ${errors.length} error(s)`), {
        code: EXIT.ERROR,
      });
  },
};
