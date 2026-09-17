/**
 * Opening, identifying, and closing the inspector on a target process.
 *
 * SIGUSR1 makes any Node process start its inspector on 127.0.0.1:9229 (or
 * the port given with --inspect-port). The inspector then stays open until
 * told to close, which we do through the protocol itself at the end of every
 * run unless asked not to.
 */

import { CdpSession } from './cdp.js';
import { DEFAULTS } from './config.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{host: string, port: number}} endpoint
 * @param {number} [timeoutMs]
 * @returns {Promise<Array<{id: string, type: string, title: string, webSocketDebuggerUrl: string}> | null>}
 *   null when nothing answers (inspector closed, or tunnel not forwarding).
 */
export async function discover(endpoint, timeoutMs = DEFAULTS.discoverTimeoutMs) {
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const list = await response.json();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * Ask the target who it is. `process.title` from /json/list is not reliable
 * (pm2 rewrites it), so evaluate in the target instead.
 * @param {CdpSession} session
 * @returns {Promise<{pid: number, version: string, title: string, uptimeSec: number, platform: string}>}
 */
export async function identify(session) {
  const { result } = await session.call('Runtime.evaluate', {
    expression:
      'JSON.stringify({pid: process.pid, version: process.version, title: process.title, ' +
      'uptimeSec: process.uptime(), platform: process.platform})',
    returnByValue: true,
  });
  return JSON.parse(result.value);
}

/**
 * Rewrite the target's ws:// URL so it goes through our endpoint (a tunnel or
 * a different port) instead of the 127.0.0.1:9229 it advertises.
 * @param {string} url
 * @param {{host: string, port: number}} endpoint
 */
export function rewriteWsUrl(url, endpoint) {
  const parsed = new URL(url);
  parsed.hostname = endpoint.host;
  parsed.port = String(endpoint.port);
  return parsed.toString();
}

/**
 * Make sure pid's inspector is reachable and connect to it.
 *
 * @param {import('./remote/host.js').Remote} remote
 * @param {number} pid
 * @param {object} [options]
 * @param {number} [options.port]
 * @param {number} [options.openTimeoutMs]
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{session: CdpSession, endpoint: import('./remote/host.js').InspectorEndpoint, opened: boolean, info: Awaited<ReturnType<typeof identify>>}>}
 */
export async function ensureOpen(
  remote,
  pid,
  { port = DEFAULTS.port, openTimeoutMs = DEFAULTS.openTimeoutMs, log = () => {} } = {},
) {
  const endpoint = await remote.openInspectorPort(port);
  let session;
  try {
    let targets = await discover(endpoint);
    let opened = false;
    if (!targets) {
      log(`Sending SIGUSR1 to pid ${pid} on ${remote.label} to open the inspector`);
      await remote.signal(pid, 'SIGUSR1');
      opened = true;
      const started = Date.now();
      while (!targets && Date.now() - started < openTimeoutMs) {
        await sleep(200);
        targets = await discover(endpoint);
      }
      if (!targets) {
        throw new Error(
          `The inspector did not open on ${remote.label}:${port} within ${openTimeoutMs / 1000} s. ` +
            'Likely causes: the port is already used by another process (see `ps`), the process ' +
            'runs with --disable-sigusr1, or it uses a non-default --inspect-port (pass --port).',
        );
      }
    }
    const target = targets.find((t) => t.type === 'node') ?? targets[0];
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`No debuggable target on ${remote.label}:${port}`);
    }
    session = await CdpSession.connect(rewriteWsUrl(target.webSocketDebuggerUrl, endpoint));
    const info = await identify(session);
    if (info.pid !== pid) {
      throw new Error(
        `Inspector port ${port} on ${remote.label} belongs to pid ${info.pid} (${info.title}), ` +
          `not ${pid}. Run \`node-prof-cli detach ${info.pid}\` first, or start the target with ` +
          '--inspect-port and pass --port.',
      );
    }
    return { session, endpoint, opened, info };
  } catch (error) {
    session?.close();
    await endpoint.close();
    throw error;
  }
}

/**
 * Close the target's inspector from inside the target. The socket drops before
 * the reply arrives, which is expected. Never throws.
 *
 * @param {CdpSession} session
 * @param {{endpoint?: {host: string, port: number}, timeoutMs?: number}} [options]
 * @returns {Promise<{closed: boolean, detail: string}>}
 */
export async function closeInspector(session, { endpoint, timeoutMs = 3_000 } = {}) {
  if (!session.closed) {
    const evaluate = session
      .call(
        'Runtime.evaluate',
        {
          expression: "require('inspector').close(); 'closed'",
          includeCommandLineAPI: true,
          returnByValue: true,
        },
        { timeoutMs },
      )
      .then(
        () => 'reply',
        (error) => `error: ${error.message}`,
      );
    await Promise.race([evaluate, session.disconnected, sleep(timeoutMs)]);
    session.close();
  }
  if (!endpoint) return { closed: true, detail: 'assumed' };
  await sleep(300);
  const still = await discover(endpoint);
  return still
    ? { closed: false, detail: `inspector still listening on ${endpoint.host}:${endpoint.port}` }
    : { closed: true, detail: 'port no longer answers' };
}
