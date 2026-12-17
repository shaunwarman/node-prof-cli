/**
 * Fetching Node.js diagnostic reports from a host.
 *
 * Nothing is written on the host: the listing is an `ls`, and each report is
 * streamed back with `cat`. Reports are small JSON files (typically well under
 * a few MB), so they come back through ssh's stdout rather than a separate scp.
 */

import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { summarizeReportData } from '../analyze/report.js';

export const DEFAULT_REPORT_DIR = '/var/tmp/node-reports';
export const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const DIR_PATTERN = /^\/[A-Za-z0-9_./-]{1,200}$/;
const NAME_PATTERN = /^report\.[A-Za-z0-9._-]+\.json$/;

/**
 * @param {string} dir
 * @returns {string}
 */
export function validateReportDir(dir) {
  if (!DIR_PATTERN.test(dir) || dir.split('/').includes('..'))
    throw new Error(`--remote-dir must be an absolute path without spaces or "..", got "${dir}"`);
  return dir;
}

/**
 * Newest-first report file names in a directory on the host.
 * @param {import('../remote/host.js').Remote} remote
 * @param {string} dir
 * @param {number} last
 * @returns {Promise<string[]>}
 */
export async function listReports(remote, dir, last) {
  const { code, stdout, stderr } = await remote.exec(
    'sh',
    [
      '-c',
      'ls -1t "$1" 2>/dev/null | grep -E "^report\\..*\\.json$" | head -n "$2"',
      'sh',
      dir,
      String(last),
    ],
    { timeoutMs: 20_000 },
  );
  // grep exits 1 when nothing matches: an empty (or missing) directory is not an error.
  if (code > 1) throw new Error(`could not list ${dir}: ${stderr.trim() || `exit ${code}`}`);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => NAME_PATTERN.test(line));
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );

/**
 * Fetch the newest reports of one host into `outDir`.
 *
 * @param {import('../remote/host.js').Remote} remote
 * @param {object} options
 * @param {string} options.label      Prefix for local file names (the host name).
 * @param {string} options.dir        Remote directory.
 * @param {number} options.last       How many of the newest to consider.
 * @param {string} options.outDir
 * @returns {Promise<Array<{name: string, file: string, status: 'saved'|'have'|'failed', bytes?: number, error?: string, summary?: object}>>}
 */
export async function fetchReports(remote, { label, dir, last, outDir }) {
  const names = await listReports(remote, dir, last);
  if (names.length === 0) return [];
  await mkdir(outDir, { recursive: true });

  const results = [];
  for (const name of names) {
    const file = path.resolve(outDir, `${label}-${name}`);
    // Names carry the pid and a timestamp, so an existing file is the same report.
    if (await exists(file)) {
      results.push({ name, file, status: 'have' });
      continue;
    }
    try {
      const { code, stdout, stderr, truncated } = await remote.exec(
        'cat',
        ['--', `${dir}/${name}`],
        {
          timeoutMs: 60_000,
          maxBytes: MAX_REPORT_BYTES,
        },
      );
      if (code !== 0) throw new Error(stderr.trim() || `cat exited ${code}`);
      if (truncated) throw new Error(`larger than ${MAX_REPORT_BYTES} bytes; not saved`);
      // Reports hold the process environment, so only the owner may read the copy.
      await writeFile(file, stdout, { mode: 0o600 });
      let summary;
      try {
        const s = summarizeReportData(JSON.parse(stdout), file);
        summary = {
          event: s.event,
          time: s.time,
          pid: s.pid,
          heapUsedBytes: s.heap.usedBytes,
          heapLimitBytes: s.heap.limitBytes,
          hasJsStack: s.jsStack.available,
        };
      } catch {
        // Saved anyway: a half-written report is still evidence.
      }
      results.push({ name, file, status: 'saved', bytes: stdout.length, summary });
    } catch (error) {
      results.push({ name, file, status: 'failed', error: error.message });
    }
  }
  return results;
}
