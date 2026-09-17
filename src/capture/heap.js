/**
 * Full heap snapshot, streamed to disk as the target serialises it.
 *
 * V8 sends the file as a series of `addHeapSnapshotChunk` events and answers
 * the request only after the last chunk, so nothing is buffered here beyond
 * the file stream's own buffer. Disk is normally faster than an ssh tunnel;
 * if the buffer still grows past `writeBufferWarnBytes` we say so.
 */

import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';

import { DEFAULTS } from '../config.js';

/**
 * @param {import('../cdp.js').CdpSession} session
 * @param {object} options
 * @param {string} options.outFile
 * @param {(done: number, total: number) => void} [options.onProgress]
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.inactivityMs]
 * @param {boolean} [options.keepPartial]
 * @returns {Promise<{bytes: number, elapsedMs: number}>}
 */
export async function takeHeapSnapshot(
  session,
  {
    outFile,
    onProgress,
    log = () => {},
    inactivityMs = DEFAULTS.snapshotInactivityMs,
    keepPartial = false,
  },
) {
  await session.call('HeapProfiler.enable');
  const stream = createWriteStream(outFile);
  let bytes = 0;
  let warned = false;
  const started = Date.now();
  const offChunk = session.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => {
    bytes += Buffer.byteLength(chunk);
    stream.write(chunk);
    if (!warned && stream.writableLength > DEFAULTS.writeBufferWarnBytes) {
      warned = true;
      log('warning: disk is slower than the incoming snapshot; buffering in memory');
    }
  });
  const offProgress = session.on('HeapProfiler.reportHeapSnapshotProgress', ({ done, total }) =>
    onProgress?.(done, total),
  );
  try {
    await session.call(
      'HeapProfiler.takeHeapSnapshot',
      { reportProgress: true },
      {
        inactivityMs,
        resetOn: ['HeapProfiler.addHeapSnapshotChunk', 'HeapProfiler.reportHeapSnapshotProgress'],
      },
    );
  } catch (error) {
    stream.destroy();
    if (!keepPartial) await rm(outFile, { force: true });
    throw error;
  } finally {
    offChunk();
    offProgress();
  }
  await new Promise((resolve, reject) =>
    stream.end((error) => (error ? reject(error) : resolve())),
  );
  return { bytes, elapsedMs: Date.now() - started };
}
