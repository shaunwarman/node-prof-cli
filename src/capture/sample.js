/**
 * Allocation sampling profile: which functions allocate how much over a
 * window. Cheap enough to run for minutes on a large heap, which makes it the
 * first tool for a suspected leak when a full snapshot is too heavy.
 */

import { writeFile } from 'node:fs/promises';

import { sleepUntil } from './wait.js';

/**
 * @param {import('../cdp.js').CdpSession} session
 * @param {object} options
 * @param {string} options.outFile
 * @param {number} options.durationMs
 * @param {number} options.samplingIntervalBytes
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{bytes: number, sampledBytes: number, elapsedMs: number, stoppedEarly: boolean}>}
 */
export async function allocationSample(
  session,
  { outFile, durationMs, samplingIntervalBytes, signal },
) {
  await session.call('HeapProfiler.enable');
  await session.call('HeapProfiler.startSampling', { samplingInterval: samplingIntervalBytes });
  const started = Date.now();
  const stoppedEarly = await sleepUntil(durationMs, signal);
  const { profile } = await session.call('HeapProfiler.stopSampling');
  const text = JSON.stringify(profile);
  await writeFile(outFile, text);
  return {
    bytes: Buffer.byteLength(text),
    sampledBytes: sumSelfSize(profile.head),
    elapsedMs: Date.now() - started,
    stoppedEarly,
  };
}

function sumSelfSize(node) {
  if (!node) return 0;
  let total = node.selfSize ?? 0;
  for (const child of node.children ?? []) total += sumSelfSize(child);
  return total;
}
