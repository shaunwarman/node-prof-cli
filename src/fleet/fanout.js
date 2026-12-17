/**
 * Run the same work against many hosts at once.
 *
 * A fleet command is only as useful as its partial results: one unreachable
 * host must never sink the run, so every outcome is returned and a failing
 * worker never rejects the batch. Results keep input order so callers can pair
 * them back to the host that produced them.
 */

export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * @template T, R
 * @typedef {object} Outcome
 * @property {T} item
 * @property {boolean} ok
 * @property {R} [value]      Present when ok.
 * @property {Error} [error]  Present when not ok.
 * @property {number} elapsedMs
 */

/**
 * @template T, R
 * @param {T[]} items
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {object} [options]
 * @param {number} [options.concurrency]  Hosts worked on at once.
 * @param {number} [options.timeoutMs]    Wall clock allowed per item; 0 disables.
 * @param {(outcome: Outcome<T, R>) => void} [options.onSettled]  Progress, as each finishes.
 * @returns {Promise<Array<Outcome<T, R>>>}
 */
export async function fanout(
  items,
  worker,
  { concurrency = DEFAULT_CONCURRENCY, timeoutMs = DEFAULT_TIMEOUT_MS, onSettled } = {},
) {
  const results = new Array(items.length);
  const lanes = Math.max(1, Math.min(concurrency, items.length));
  let next = 0;

  const drain = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const started = Date.now();
      try {
        const value = await withTimeout(worker(items[index], index), timeoutMs);
        results[index] = { item: items[index], ok: true, value, elapsedMs: Date.now() - started };
      } catch (error) {
        results[index] = {
          item: items[index],
          ok: false,
          error: error instanceof Error ? error : new Error(String(error)),
          elapsedMs: Date.now() - started,
        };
      }
      onSettled?.(results[index]);
    }
  };

  await Promise.all(Array.from({ length: lanes }, drain));
  return results;
}

/**
 * Bound the wall clock for one item. The underlying ssh child has its own
 * timeout in `run()`, so this only caps a worker that makes several calls.
 */
function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
