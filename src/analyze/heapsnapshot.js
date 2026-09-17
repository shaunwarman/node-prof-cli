/**
 * Streaming summary of a .heapsnapshot.
 *
 * Snapshots of production heaps run to gigabytes, past what `JSON.parse` (or a
 * single string) can hold, so this is a purpose-built scanner. It reads the
 * file once, parses the small `snapshot` object for the field layout, folds
 * the flat `nodes` array into per-class counts and self sizes as the ints go
 * by, skips `edges` and the trace tables, and keeps only the `strings`
 * entries that name a class we saw. Memory is proportional to the number of
 * distinct classes, not the number of objects.
 *
 * What it reports matches DevTools' Memory > Summary "Shallow Size" view.
 * Retained sizes need the dominator tree and stay with DevTools.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const NAMED_TYPES = new Set(['object', 'closure', 'native', 'regexp', 'synthetic']);
const TYPE_LABELS = {
  string: '(string)',
  'concatenated string': '(string)',
  'sliced string': '(string)',
  array: '(array)',
  code: '(compiled code)',
  hidden: '(system)',
  'object shape': '(object shape)',
  number: '(number)',
  symbol: '(symbol)',
  bigint: '(bigint)',
  'wasm object': '(wasm)',
};
const UNNAMED = 2 ** 32 - 1;

const S = {
  START: 0,
  KEY: 1,
  KEYNAME: 2,
  COLON: 3,
  CAPTURE: 4,
  SKIP: 5,
  INTS_OPEN: 6,
  INTS: 7,
  STRINGS_OPEN: 8,
  STRINGS: 9,
  STRLIT: 10,
  AFTER: 11,
  DONE: 12,
};

const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9;

export class SnapshotParser {
  constructor() {
    this.state = S.START;
    this.key = '';
    this.buf = '';
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.primitive = false;
    this.meta = null;
    this.fieldCount = 0;
    this.typeAt = -1;
    this.nameAt = -1;
    this.sizeAt = -1;
    this.fieldIndex = 0;
    this.curType = 0;
    this.curName = 0;
    this.curSize = 0;
    this.numBuf = '';
    this.nodeCount = 0;
    this.totalSelfSize = 0;
    /** @type {Map<number, {type: number, name: number, count: number, size: number}>} */
    this.agg = new Map();
    /** @type {Set<number> | null} */
    this.neededNames = null;
    /** @type {Map<number, string>} */
    this.names = new Map();
    this.stringIndex = 0;
  }

  /** @param {string} text */
  push(text) {
    const len = text.length;
    let i = 0;
    while (i < len) {
      const c = text.charCodeAt(i);
      switch (this.state) {
        case S.START:
          if (c === 123) this.state = S.KEY;
          else if (!isWs(c)) throw new Error('Not a heap snapshot: expected "{"');
          i++;
          break;
        case S.KEY:
          if (c === 34) {
            this.buf = '';
            this.state = S.KEYNAME;
          } else if (c === 125) this.state = S.DONE;
          else if (!isWs(c) && c !== 44) throw new Error('Malformed snapshot: expected key');
          i++;
          break;
        case S.KEYNAME: {
          const end = text.indexOf('"', i);
          if (end < 0) {
            this.buf += text.slice(i);
            i = len;
          } else {
            this.key = this.buf + text.slice(i, end);
            this.buf = '';
            this.state = S.COLON;
            i = end + 1;
          }
          break;
        }
        case S.COLON:
          if (c === 58) {
            this.#beginValue();
          } else if (!isWs(c)) throw new Error('Malformed snapshot: expected ":"');
          i++;
          break;
        case S.CAPTURE:
        case S.SKIP:
          i = this.#scanValue(text, i, this.state === S.CAPTURE);
          break;
        case S.INTS_OPEN:
          if (c === 91) this.state = S.INTS;
          else if (!isWs(c)) throw new Error('Malformed snapshot: "nodes" is not an array');
          i++;
          break;
        case S.INTS:
          i = this.#scanInts(text, i);
          break;
        case S.STRINGS_OPEN:
          if (c === 91) this.state = S.STRINGS;
          else if (!isWs(c)) throw new Error('Malformed snapshot: "strings" is not an array');
          i++;
          break;
        case S.STRINGS:
          if (c === 34) {
            this.buf = '"';
            this.escaped = false;
            this.state = S.STRLIT;
          } else if (c === 93) this.state = S.AFTER;
          i++;
          break;
        case S.STRLIT:
          i = this.#scanStringLiteral(text, i);
          break;
        case S.AFTER:
          if (c === 44) this.state = S.KEY;
          else if (c === 125) this.state = S.DONE;
          else if (!isWs(c)) throw new Error('Malformed snapshot: expected "," or "}"');
          i++;
          break;
        case S.DONE:
          i = len;
          break;
        default:
          throw new Error(`Bad parser state ${this.state}`);
      }
    }
  }

  #beginValue() {
    switch (this.key) {
      case 'snapshot':
        this.buf = '';
        this.depth = 0;
        this.inString = false;
        this.primitive = false;
        this.state = S.CAPTURE;
        break;
      case 'nodes':
        if (!this.meta) throw new Error('Not a heap snapshot: "nodes" appears before "snapshot"');
        this.state = S.INTS_OPEN;
        break;
      case 'strings':
        this.#finishNodes();
        this.state = S.STRINGS_OPEN;
        break;
      default:
        this.depth = 0;
        this.inString = false;
        this.primitive = false;
        this.state = S.SKIP;
    }
  }

  /** Generic JSON value scanner used for capture and skip. */
  #scanValue(text, i, capture) {
    const len = text.length;
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === 92) this.escaped = true;
        else if (c === 34) this.inString = false;
        i++;
        if (this.depth === 0 && !this.inString && !this.primitive) {
          // A bare string value at the top of the value: complete.
          return this.#endValue(text, start, i, capture);
        }
        continue;
      }
      if (this.primitive) {
        if (c === 44 || c === 125 || isWs(c)) return this.#endValue(text, start, i, capture);
        i++;
        continue;
      }
      if (c === 34) {
        this.inString = true;
        this.escaped = false;
        i++;
      } else if (c === 123 || c === 91) {
        this.depth++;
        i++;
      } else if (c === 125 || c === 93) {
        this.depth--;
        i++;
        if (this.depth === 0) return this.#endValue(text, start, i, capture);
      } else if (isWs(c) || c === 44) {
        i++;
      } else if (this.depth === 0) {
        this.primitive = true;
        i++;
      } else {
        i++;
      }
    }
    if (capture) this.buf += text.slice(start, i);
    return i;
  }

  #endValue(text, start, i, capture) {
    if (capture) {
      this.buf += text.slice(start, i);
      this.#setMeta(JSON.parse(this.buf));
      this.buf = '';
    }
    this.state = S.AFTER;
    return i;
  }

  #setMeta(snapshot) {
    const meta = snapshot?.meta;
    if (!meta?.node_fields || !meta?.node_types) {
      throw new Error('Not a heap snapshot: "snapshot.meta" is missing');
    }
    this.meta = { ...meta, node_count: snapshot.node_count, edge_count: snapshot.edge_count };
    this.fieldCount = meta.node_fields.length;
    this.typeAt = meta.node_fields.indexOf('type');
    this.nameAt = meta.node_fields.indexOf('name');
    this.sizeAt = meta.node_fields.indexOf('self_size');
    this.typeNames = meta.node_types[0];
    this.namedTypeIdx = new Set(
      this.typeNames.map((t, idx) => (NAMED_TYPES.has(t) ? idx : -1)).filter((idx) => idx >= 0),
    );
  }

  #scanInts(text, i) {
    const len = text.length;
    while (i < len) {
      const c = text.charCodeAt(i);
      if ((c >= 48 && c <= 57) || c === 45) {
        this.numBuf += text[i];
      } else {
        if (this.numBuf) this.#onInt(Number(this.numBuf));
        this.numBuf = '';
        if (c === 93) {
          this.state = S.AFTER;
          return i + 1;
        }
      }
      i++;
    }
    return i;
  }

  #onInt(value) {
    const f = this.fieldIndex;
    if (f === this.typeAt) this.curType = value;
    else if (f === this.nameAt) this.curName = value;
    else if (f === this.sizeAt) this.curSize = value;
    if (++this.fieldIndex === this.fieldCount) {
      this.fieldIndex = 0;
      this.nodeCount++;
      this.totalSelfSize += this.curSize;
      const name = this.namedTypeIdx.has(this.curType) ? this.curName : UNNAMED;
      const key = this.curType * 2 ** 32 + name;
      const entry = this.agg.get(key);
      if (entry) {
        entry.count++;
        entry.size += this.curSize;
      } else {
        this.agg.set(key, { type: this.curType, name, count: 1, size: this.curSize });
      }
    }
  }

  #finishNodes() {
    if (this.neededNames) return;
    this.neededNames = new Set();
    for (const entry of this.agg.values()) {
      if (entry.name !== UNNAMED) this.neededNames.add(entry.name);
    }
  }

  #scanStringLiteral(text, i) {
    const len = text.length;
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (this.escaped) {
        this.escaped = false;
      } else if (c === 92) {
        this.escaped = true;
      } else if (c === 34) {
        this.buf += text.slice(start, i + 1);
        if (this.neededNames.has(this.stringIndex)) {
          this.names.set(this.stringIndex, JSON.parse(this.buf));
        }
        this.stringIndex++;
        this.buf = '';
        this.state = S.STRINGS;
        return i + 1;
      }
      i++;
    }
    this.buf += text.slice(start, i);
    return i;
  }

  /**
   * @param {{fileBytes?: number}} [extra]
   * @returns {HeapSummary}
   */
  finish(extra = {}) {
    if (!this.meta) throw new Error('Not a heap snapshot: no "snapshot" section found');
    this.#finishNodes();
    /** @type {Map<string, {name: string, count: number, selfSize: number}>} */
    const byLabel = new Map();
    for (const entry of this.agg.values()) {
      const typeName = this.typeNames[entry.type];
      const label =
        entry.name === UNNAMED
          ? (TYPE_LABELS[typeName] ?? `(${typeName})`)
          : (this.names.get(entry.name) ?? `(string #${entry.name})`) +
            (typeName === 'closure' ? '()' : '');
      const row = byLabel.get(label);
      if (row) {
        row.count += entry.count;
        row.selfSize += entry.size;
      } else {
        byLabel.set(label, { name: label, count: entry.count, selfSize: entry.size });
      }
    }
    const classes = [...byLabel.values()].sort(
      (a, b) => b.selfSize - a.selfSize || b.count - a.count,
    );
    return {
      nodeCount: this.nodeCount,
      totalSelfSize: this.totalSelfSize,
      classCount: classes.length,
      classes,
      nodeFields: this.meta.node_fields,
      ...extra,
    };
  }
}

/**
 * @typedef {object} HeapSummary
 * @property {number} nodeCount
 * @property {number} totalSelfSize
 * @property {number} classCount
 * @property {Array<{name: string, count: number, selfSize: number}>} classes  sorted by self size
 * @property {string[]} nodeFields
 * @property {number} [fileBytes]
 */

/**
 * @param {string} file
 * @param {{readChunkSize?: number, onProgress?: (read: number, total: number) => void}} [options]
 * @returns {Promise<HeapSummary>}
 */
export async function aggregateHeapSnapshot(file, { readChunkSize = 1 << 20, onProgress } = {}) {
  const { size } = await stat(file);
  const parser = new SnapshotParser();
  const decoder = new StringDecoder('utf8');
  let read = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: readChunkSize })) {
    read += chunk.length;
    parser.push(decoder.write(chunk));
    onProgress?.(read, size);
  }
  parser.push(decoder.end());
  return parser.finish({ fileBytes: size });
}

/**
 * @param {string} file
 * @param {{top?: number, onProgress?: Function}} [options]
 */
export async function summarizeHeapSnapshot(file, { top = 30, onProgress } = {}) {
  const summary = await aggregateHeapSnapshot(file, { onProgress });
  return { kind: 'heapsnapshot', file, ...summary, classes: summary.classes.slice(0, top) };
}

/**
 * Compare two snapshots class by class.
 * @param {string} fileA
 * @param {string} fileB
 * @param {{top?: number, onProgress?: Function}} [options]
 */
export async function diffHeapSnapshots(fileA, fileB, { top = 30, onProgress } = {}) {
  const a = await aggregateHeapSnapshot(fileA, { onProgress });
  const b = await aggregateHeapSnapshot(fileB, { onProgress });
  const byName = new Map();
  for (const row of a.classes)
    byName.set(row.name, {
      name: row.name,
      countA: row.count,
      sizeA: row.selfSize,
      countB: 0,
      sizeB: 0,
    });
  for (const row of b.classes) {
    const entry = byName.get(row.name) ?? {
      name: row.name,
      countA: 0,
      sizeA: 0,
      countB: 0,
      sizeB: 0,
    };
    entry.countB = row.count;
    entry.sizeB = row.selfSize;
    byName.set(row.name, entry);
  }
  const rows = [...byName.values()]
    .map((r) => ({ ...r, countDelta: r.countB - r.countA, sizeDelta: r.sizeB - r.sizeA }))
    .filter((r) => r.countDelta !== 0 || r.sizeDelta !== 0)
    .sort((x, y) => Math.abs(y.sizeDelta) - Math.abs(x.sizeDelta));
  return {
    kind: 'heapdiff',
    fileA,
    fileB,
    nodeCountA: a.nodeCount,
    nodeCountB: b.nodeCount,
    totalSelfSizeA: a.totalSelfSize,
    totalSelfSizeB: b.totalSelfSize,
    changedClasses: rows.length,
    rows: rows.slice(0, top),
  };
}
