/**
 * Defaults and value parsing shared by every command.
 */

export const DEFAULTS = Object.freeze({
  /** Inspector port on the target host. */
  port: 9229,
  /** HTTP timeout for `/json/list`. */
  discoverTimeoutMs: 2_000,
  /** How long to wait for the inspector to appear after SIGUSR1. */
  openTimeoutMs: 5_000,
  /** Default per-call protocol timeout. */
  callTimeoutMs: 30_000,
  /** A heap snapshot call is abandoned if no chunk or progress event arrives for this long. */
  snapshotInactivityMs: 60_000,
  /** How long to wait for an ssh tunnel to accept connections. */
  tunnelTimeoutMs: 15_000,
  /** Refuse a full heap snapshot above this used-heap size unless --force. */
  heapThresholdBytes: 2 * 1024 ** 3,
  /** Warn when the snapshot write buffer grows past this (disk slower than the tunnel). */
  writeBufferWarnBytes: 64 * 1024 ** 2,
  cpuDurationMs: 30_000,
  cpuIntervalUs: 1_000,
  sampleDurationMs: 60_000,
  samplingIntervalBytes: 32_768,
  top: 30,
  outDir: '.',
});

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const BYTE_UNITS = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

/**
 * "30s", "2m", "1500ms", "0.5h"; a bare number is seconds.
 * @param {string | number} input
 * @returns {number} milliseconds
 */
export function parseDuration(input) {
  if (typeof input === 'number') return input * 1000;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(String(input));
  if (!match) throw new Error(`Invalid duration "${input}" (examples: 30s, 2m, 1500ms)`);
  return Math.round(Number(match[1]) * DURATION_UNITS[(match[2] ?? 's').toLowerCase()]);
}

/**
 * "2G", "512M", "32768", "1.5gb".
 * @param {string | number} input
 * @returns {number} bytes
 */
export function parseBytes(input) {
  if (typeof input === 'number') return input;
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*$/i.exec(String(input));
  if (!match) throw new Error(`Invalid size "${input}" (examples: 2G, 512M, 32768)`);
  return Math.round(Number(match[1]) * BYTE_UNITS[match[2].toLowerCase()]);
}

/**
 * Filename-safe host label: "local" for no host, otherwise the host with any
 * user@ prefix removed and unsafe characters replaced.
 * @param {string | undefined} host
 */
export function hostLabel(host) {
  if (!host) return 'local';
  return host.replace(/^.*@/, '').replace(/[^A-Za-z0-9.-]/g, '_') || 'remote';
}

/**
 * `<host>-<pid>-<YYYY-MM-DDTHH-mm-ss>.<ext>`
 * @param {string | undefined} host
 * @param {number} pid
 * @param {string} ext
 * @param {Date} [date]
 */
export function outputName(host, pid, ext, date = new Date()) {
  const stamp = date.toISOString().slice(0, 19).replace(/:/g, '-');
  return `${hostLabel(host)}-${pid}-${stamp}.${ext}`;
}
