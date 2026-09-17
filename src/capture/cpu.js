/**
 * Sampling CPU profile over a time window. Low overhead; the target keeps
 * serving while it runs. Ctrl-C during the window stops early and still
 * writes what was collected.
 */

import { writeFile } from 'node:fs/promises';

import { sleepUntil } from './wait.js';

/**
 * @param {import('../cdp.js').CdpSession} session
 * @param {object} options
 * @param {string} options.outFile
 * @param {number} options.durationMs
 * @param {number} options.intervalUs
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{bytes: number, samples: number, elapsedMs: number, stoppedEarly: boolean}>}
 */
export async function cpuProfile(session, { outFile, durationMs, intervalUs, signal }) {
  await session.call('Profiler.enable');
  await session.call('Profiler.setSamplingInterval', { interval: intervalUs });
  await session.call('Profiler.start');
  const started = Date.now();
  const stoppedEarly = await sleepUntil(durationMs, signal);
  const { profile } = await session.call('Profiler.stop');
  await session.call('Profiler.disable').catch(() => {});
  const text = JSON.stringify(profile);
  await writeFile(outFile, text);
  return {
    bytes: Buffer.byteLength(text),
    samples: profile.samples?.length ?? 0,
    elapsedMs: Date.now() - started,
    stoppedEarly,
  };
}
