/**
 * Human and machine output helpers.
 *
 * In `--json` mode exactly one JSON document goes to stdout; everything else
 * (progress, warnings) goes to stderr so pipelines stay clean.
 */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${UNITS[unit]}`;
}

/** @param {number} ms */
export function formatMs(ms) {
  if (!Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Elapsed-time style uptime: "3d 4h", "2h 05m", "12m 30s".
 * @param {number} ms
 */
export function formatUptime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

/**
 * Fixed-width text table.
 * @param {Array<Record<string, unknown>>} rows
 * @param {Array<{key: string, label: string, align?: 'left'|'right'}>} columns
 * @returns {string}
 */
export function table(rows, columns) {
  const cells = rows.map((row) => columns.map((c) => String(row[c.key] ?? '')));
  const widths = columns.map((c, i) =>
    Math.max(c.label.length, ...cells.map((line) => line[i].length)),
  );
  const pad = (text, i) =>
    columns[i].align === 'right' ? text.padStart(widths[i]) : text.padEnd(widths[i]);
  const header = columns.map((c, i) => pad(c.label, i)).join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  const body = cells.map((line) => line.map(pad).join('  ').trimEnd());
  return [header.trimEnd(), rule, ...body].join('\n');
}

/**
 * Print a command result. `text` is used unless `json` is set.
 * @param {object} args
 * @param {boolean} args.json
 * @param {unknown} args.result
 * @param {string | (() => string)} args.text
 */
export function emit({ json, result, text }) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  process.stdout.write(`${typeof text === 'function' ? text() : text}\n`);
}

/**
 * Progress and warnings always go to stderr.
 * @param {string} message
 */
export function log(message) {
  process.stderr.write(`${message}\n`);
}
