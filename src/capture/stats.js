/**
 * Quick numbers about a target, no files written.
 */

import { DEFAULTS } from '../config.js';
import { identify } from '../inspector.js';

/**
 * @param {import('../cdp.js').CdpSession} session
 * @param {{rssBytes?: number, threshold?: number}} [context]
 */
export async function heapStats(
  session,
  { rssBytes, threshold = DEFAULTS.heapThresholdBytes } = {},
) {
  const [{ usedSize, totalSize }, info] = await Promise.all([
    session.call('Runtime.getHeapUsage'),
    identify(session),
  ]);
  return {
    pid: info.pid,
    nodeVersion: info.version,
    title: info.title,
    uptimeSec: info.uptimeSec,
    heapUsedBytes: usedSize,
    heapTotalBytes: totalSize,
    rssBytes,
    estimatedSnapshotBytes: [usedSize, usedSize * 2],
    safeForFullSnapshot: usedSize <= threshold,
    thresholdBytes: threshold,
  };
}
