/**
 * Summaries for Node.js diagnostic reports (`report.<date>.<time>.<pid>.<n>.json`),
 * which Node writes on a fatal error such as a full heap when started with
 * `--report-on-fatalerror`.
 *
 * A report also carries the process's environment variables and network
 * details. They are deliberately never read into the summary: only the fields
 * below are copied out, and NODE_OPTIONS is the one environment value looked at.
 */

import { readFile } from 'node:fs/promises';

const LARGE_SPACES = new Set([
  'large_object_space',
  'new_large_object_space',
  'code_large_object_space',
]);
/** Frames that are Node reporting the failure, not the work that caused it. */
const HANDLER_FRAME =
  /TriggerNodeReport|OOMErrorHandler|ReportOOMFailure|FatalProcessOutOfMemory|node::Abort|FatalError/;
const MAX_NATIVE_FRAMES = 10;

/**
 * @param {unknown} data
 * @returns {boolean}
 */
export function looksLikeReport(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    data.header &&
    typeof data.header === 'object' &&
    typeof data.header.reportVersion === 'number' &&
    typeof data.header.event === 'string',
  );
}

const mb = (bytes) => Math.round(bytes / 2 ** 20);

/** `v8::internal::JsonParser<unsigned short>::ParseJson() [node /path/api.js]` -> without the suffix. */
function cleanSymbol(symbol) {
  return String(symbol ?? '')
    .replace(/\s*\[node [^\]]*\]\s*$/, '')
    .replace(/\s+/g, ' ')
    .slice(0, 110);
}

/**
 * @param {any} data  Parsed report.
 * @param {string} [file]
 */
export function summarizeReportData(data, file = '') {
  if (!looksLikeReport(data))
    throw new Error(`${file || 'input'} is not a Node.js diagnostic report`);
  const header = data.header;
  const heap = data.javascriptHeap ?? {};
  const usage = data.resourceUsage ?? {};

  const used = heap.usedMemory;
  const limit = heap.memoryLimit;
  const spaces = Object.entries(heap.heapSpaces ?? {})
    .map(([name, space]) => ({ name, usedBytes: space?.used ?? 0 }))
    .filter((space) => space.usedBytes > 0)
    .sort((a, b) => b.usedBytes - a.usedBytes)
    .map((space) => ({
      ...space,
      percent: used > 0 ? (space.usedBytes / used) * 100 : 0,
    }));

  const commandLine = Array.isArray(header.commandLine) ? header.commandLine : [];
  const nodeOptions = data.environmentVariables?.NODE_OPTIONS;
  const flagSources = [
    ...commandLine,
    ...(typeof nodeOptions === 'string' ? nodeOptions.split(/\s+/) : []),
  ];
  const heapFlag = flagSources.map((arg) => /^--max-old-space-size=(\d+)$/.exec(arg)).find(Boolean);

  const stack = data.javascriptStack ?? {};
  const frames = Array.isArray(stack.stack)
    ? stack.stack.filter((line) => line !== 'Unavailable.')
    : [];
  const hasJsStack = frames.length > 0;

  const nativeSymbols = (Array.isArray(data.nativeStack) ? data.nativeStack : [])
    .map((frame) => cleanSymbol(frame?.symbol))
    .filter(Boolean);
  const nativeFrames = nativeSymbols
    .filter((symbol) => !HANDLER_FRAME.test(symbol))
    .slice(0, MAX_NATIVE_FRAMES);

  const isOom =
    /heap out of memory|Allocation failed/i.test(header.event) || header.trigger === 'OOMError';
  const largeBytes = spaces
    .filter((space) => LARGE_SPACES.has(space.name))
    .reduce((sum, space) => sum + space.usedBytes, 0);

  const notes = [];
  if (isOom && used > 0 && largeBytes / used >= 0.4) {
    notes.push(
      `${Math.round((largeBytes / used) * 100)}% of the used heap (${mb(largeBytes)} MB) is in large-object space: ` +
        'a few very large strings or arrays (a big JSON.parse, a long string, a Buffer turned into numbers), ' +
        'not many small objects. Look for what builds or parses very large values.',
    );
  } else if (isOom && spaces[0]?.name === 'old_space') {
    notes.push(
      'Most of the heap is old space: many live objects. `heap-sample` on a sibling worker shows who allocates; ' +
        'a full snapshot is only safe on a process well under its limit.',
    );
  }
  if (!hasJsStack) {
    const json = nativeFrames.some((symbol) => /JsonParse/.test(symbol));
    notes.push(
      'No JavaScript stack: the process died inside native code' +
        (json
          ? ', and the native frames show JSON.parse building the value that did not fit'
          : '') +
        '. The native frames above name the builtin; the caller is unknown.',
    );
  }
  if (isOom && !heapFlag && limit > 0) {
    notes.push(
      `No --max-old-space-size in the command line or NODE_OPTIONS: the default limit (${mb(limit)} MB) applied.`,
    );
  }
  if (
    usage.free_memory !== undefined &&
    usage.total_memory > 0 &&
    usage.free_memory / usage.total_memory < 0.1
  ) {
    notes.push(
      `The host had ${mb(usage.free_memory)} MB free of ${mb(usage.total_memory)} MB: little headroom was left for anything else on the host.`,
    );
  }

  return {
    file,
    event: header.event,
    trigger: header.trigger,
    time: header.dumpEventTime,
    pid: header.processId,
    nodeVersion: header.nodejsVersion,
    cwd: header.cwd,
    commandLine,
    heapLimitFlagMb: heapFlag ? Number(heapFlag[1]) : undefined,
    heap: {
      usedBytes: used,
      limitBytes: limit,
      totalBytes: heap.totalMemory,
      committedBytes: heap.totalCommittedMemory,
      availableBytes: heap.availableMemory,
      externalBytes: heap.externalMemory,
      usedPercent: limit > 0 ? (used / limit) * 100 : undefined,
      spaces,
    },
    rssBytes: usage.rss,
    systemFreeBytes: usage.free_memory,
    systemTotalBytes: usage.total_memory,
    cpuSeconds:
      usage.userCpuSeconds !== undefined || usage.kernelCpuSeconds !== undefined
        ? (usage.userCpuSeconds ?? 0) + (usage.kernelCpuSeconds ?? 0)
        : undefined,
    jsStack: { message: stack.message, frames, available: hasJsStack },
    nativeFrames,
    notes,
  };
}

/**
 * @param {string} file
 */
export async function summarizeReport(file) {
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not readable JSON: ${error.message}`, { cause: error });
  }
  return summarizeReportData(data, file);
}
