/**
 * Minimal Chrome DevTools Protocol client over the global WebSocket (Node >= 22).
 *
 * Messages are `{id, method, params}` requests answered by `{id, result|error}`,
 * plus unsolicited `{method, params}` events. That is all the captures need,
 * so there is no dependency on a protocol library.
 */

import { DEFAULTS } from './config.js';

export class CdpSession {
  /**
   * @param {string} url  ws:// URL from `/json/list`, rewritten to the local endpoint.
   * @param {{timeoutMs?: number}} [options]
   */
  static async connect(url, { timeoutMs = 5_000 } = {}) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out connecting to ${url}`));
      }, timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`Cannot connect to inspector at ${url}`));
        },
        { once: true },
      );
    });
    return new CdpSession(ws);
  }

  /** @param {WebSocket} ws */
  constructor(ws) {
    this.ws = ws;
    this.closed = false;
    this.nextId = 1;
    /** @type {Map<number, {method: string, resolve: Function, reject: Function, cleanup: Function}>} */
    this.pending = new Map();
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();
    /** Resolves with `{code, reason}` when the socket closes for any reason. */
    this.disconnected = new Promise((resolve) => {
      this.resolveDisconnected = resolve;
    });
    ws.addEventListener('message', (event) => this.#onMessage(String(event.data)));
    ws.addEventListener('close', (event) => this.#onClose(event.code, event.reason));
    ws.addEventListener('error', () => this.#onClose(1006, 'socket error'));
  }

  /**
   * Subscribe to a protocol event. Returns an unsubscribe function.
   * @param {string} method
   * @param {(params: any) => void} handler
   */
  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  /**
   * Send a request.
   *
   * `timeoutMs` is absolute (0 disables). `inactivityMs` instead rejects only
   * when none of the `resetOn` events has arrived for that long, which is the
   * right shape for a heap snapshot that streams chunks for minutes.
   *
   * @param {string} method
   * @param {object} [params]
   * @param {{timeoutMs?: number, inactivityMs?: number, resetOn?: string[]}} [options]
   * @returns {Promise<any>}
   */
  call(
    method,
    params = {},
    { timeoutMs = DEFAULTS.callTimeoutMs, inactivityMs, resetOn = [] } = {},
  ) {
    if (this.closed) return Promise.reject(new Error(`Inspector disconnected before ${method}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer;
      const unsubscribers = [];
      const cleanup = () => {
        clearTimeout(timer);
        for (const off of unsubscribers) off();
        this.pending.delete(id);
      };
      const fail = (message) => {
        cleanup();
        reject(new Error(message));
      };
      if (inactivityMs) {
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => fail(`${method}: no activity for ${Math.round(inactivityMs / 1000)} s`),
            inactivityMs,
          );
        };
        for (const event of resetOn) unsubscribers.push(this.on(event, arm));
        arm();
      } else if (timeoutMs > 0) {
        timer = setTimeout(() => fail(`${method} timed out after ${timeoutMs} ms`), timeoutMs);
      }
      this.pending.set(id, { method, resolve, reject, cleanup });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      // already closing
    }
  }

  #onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      entry.cleanup();
      if (message.error) {
        entry.reject(new Error(`${entry.method}: ${message.error.message ?? 'protocol error'}`));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    const handlers = this.listeners.get(message.method);
    if (!handlers) return;
    for (const handler of handlers) handler(message.params ?? {});
  }

  #onClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(new Error(`Target disconnected during ${entry.method}`));
    }
    this.resolveDisconnected({ code, reason });
  }
}
