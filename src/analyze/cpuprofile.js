/**
 * Summaries for .cpuprofile (sampling CPU profile) and .heapprofile
 * (allocation sampling) files. Both are small enough for JSON.parse.
 */

import { readFile } from 'node:fs/promises';

const frameKey = (frame) =>
  `${frame.functionName || '(anonymous)'}|${frame.url || ''}|${frame.lineNumber ?? -1}`;

const frameLabel = (frame) => {
  const name = frame.functionName || '(anonymous)';
  if (!frame.url) return name;
  const line = frame.lineNumber >= 0 ? `:${frame.lineNumber + 1}` : '';
  return `${name} ${shortUrl(frame.url)}${line}`;
};

function shortUrl(url) {
  const cleaned = url.replace(/^file:\/\//, '');
  const parts = cleaned.split('/');
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : cleaned;
}

/**
 * @param {string} file
 * @param {{top?: number}} [options]
 */
export async function summarizeCpuProfile(file, { top = 30 } = {}) {
  const profile = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(profile.nodes)) throw new Error(`${file} is not a .cpuprofile`);
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const selfUs = new Map();
  const durationUs = (profile.endTime ?? 0) - (profile.startTime ?? 0);

  if (profile.samples?.length && profile.timeDeltas?.length) {
    let clock = profile.startTime;
    for (let i = 0; i < profile.samples.length; i++) {
      clock += profile.timeDeltas[i] ?? 0;
      const next =
        i + 1 < profile.timeDeltas.length ? profile.timeDeltas[i + 1] : profile.endTime - clock;
      const id = profile.samples[i];
      selfUs.set(id, (selfUs.get(id) ?? 0) + Math.max(next, 0));
    }
  } else {
    const hits = profile.nodes.reduce((sum, node) => sum + (node.hitCount ?? 0), 0) || 1;
    for (const node of profile.nodes)
      selfUs.set(node.id, ((node.hitCount ?? 0) / hits) * durationUs);
  }

  const totalUs = new Map();
  const total = (id) => {
    if (totalUs.has(id)) return totalUs.get(id);
    const node = nodes.get(id);
    let sum = selfUs.get(id) ?? 0;
    for (const child of node?.children ?? []) sum += total(child);
    totalUs.set(id, sum);
    return sum;
  };
  for (const node of profile.nodes) total(node.id);

  const byFrame = new Map();
  for (const node of profile.nodes) {
    const key = frameKey(node.callFrame);
    const row = byFrame.get(key) ?? {
      name: frameLabel(node.callFrame),
      url: node.callFrame.url || '',
      selfUs: 0,
      totalUs: 0,
    };
    row.selfUs += selfUs.get(node.id) ?? 0;
    row.totalUs += totalUs.get(node.id) ?? 0;
    byFrame.set(key, row);
  }
  const rows = [...byFrame.values()]
    .sort((a, b) => b.selfUs - a.selfUs)
    .map((row) => ({
      ...row,
      selfMs: row.selfUs / 1000,
      totalMs: row.totalUs / 1000,
      selfPercent: durationUs > 0 ? (row.selfUs / durationUs) * 100 : 0,
    }));
  return {
    kind: 'cpuprofile',
    file,
    durationMs: durationUs / 1000,
    samples: profile.samples?.length ?? 0,
    functions: byFrame.size,
    rows: rows.slice(0, top),
  };
}

/**
 * @param {string} file
 * @param {{top?: number}} [options]
 */
export async function summarizeHeapProfile(file, { top = 30 } = {}) {
  const profile = JSON.parse(await readFile(file, 'utf8'));
  if (!profile.head?.callFrame) throw new Error(`${file} is not a .heapprofile`);
  const byFrame = new Map();
  let totalBytes = 0;
  const walk = (node) => {
    const bytes = node.selfSize ?? 0;
    totalBytes += bytes;
    const key = frameKey(node.callFrame);
    const row = byFrame.get(key) ?? { name: frameLabel(node.callFrame), selfBytes: 0 };
    row.selfBytes += bytes;
    byFrame.set(key, row);
    for (const child of node.children ?? []) walk(child);
  };
  walk(profile.head);
  const rows = [...byFrame.values()]
    .filter((row) => row.selfBytes > 0)
    .sort((a, b) => b.selfBytes - a.selfBytes)
    .map((row) => ({ ...row, percent: totalBytes > 0 ? (row.selfBytes / totalBytes) * 100 : 0 }));
  return {
    kind: 'heapprofile',
    file,
    sampledBytes: totalBytes,
    samples: profile.samples?.length ?? 0,
    functions: byFrame.size,
    rows: rows.slice(0, top),
  };
}
