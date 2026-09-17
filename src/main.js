/**
 * Command dispatch. Kept separate from cli.js so the Node version check runs
 * before anything that needs newer syntax or globals is loaded.
 */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { summarizeCpuProfile, summarizeHeapProfile } from './analyze/cpuprofile.js';
import { diffHeapSnapshots, summarizeHeapSnapshot } from './analyze/heapsnapshot.js';
import { cpuProfile } from './capture/cpu.js';
import { takeHeapSnapshot } from './capture/heap.js';
import { allocationSample } from './capture/sample.js';
import { heapStats } from './capture/stats.js';
import { DEFAULTS, outputName, parseBytes, parseDuration } from './config.js';
import { emit, formatBytes, formatMs, formatUptime, log, table } from './format.js';
import { GUIDE } from './guide.js';
import { CdpSession } from './cdp.js';
import { closeInspector, discover, ensureOpen, identify, rewriteWsUrl } from './inspector.js';
import { listProcesses, requireNodePid } from './procs.js';
import { createHost } from './remote/host.js';

export const USAGE = `node-prof-cli <command> [options]

Capture (needs a pid; add --host for a remote server)
  stats <pid>              Heap used/total, rss, uptime; says whether a full snapshot is safe
  heap <pid>               Full heap snapshot -> .heapsnapshot (pauses the process)
  cpu <pid>                Sampling CPU profile over a window -> .cpuprofile
  heap-sample <pid>        Allocation sampling over a window -> .heapprofile
  detach <pid>             Close the inspector on a process
  ps                       List Node processes (pm2 view when available)

Analyse (local files, no process needed)
  summarize <file>         Top classes (.heapsnapshot), functions (.cpuprofile, .heapprofile)
  diff <a> <b>             What grew between two .heapsnapshot files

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
    } else {
      throw new UsageError(
        `Unknown file type "${ext}"; expected .heapsnapshot, .cpuprofile or .heapprofile`,
      );
    }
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
