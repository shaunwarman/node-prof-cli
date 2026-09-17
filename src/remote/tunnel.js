/**
 * ssh port forward for the inspector.
 *
 *   ssh -N -o ExitOnForwardFailure=yes -o Compression=yes -L 127.0.0.1:<local>:127.0.0.1:<remote> host
 *
 * Compression is on because the payload is JSON: a heap snapshot shrinks
 * several-fold, and the target stays paused for as long as the transfer takes.
 *
 * ssh binds the local port only after authentication, so "local port accepts
 * a connection" is the readiness signal. Every tunnel is tracked so a crash or
 * Ctrl-C never leaves an `ssh -N` behind.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';

import { DEFAULTS } from '../config.js';

/** @type {Set<import('node:child_process').ChildProcess>} */
const live = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const child of live) child.kill('SIGTERM');
  });
}

/** @returns {Promise<number>} a free local TCP port */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * @param {number} port
 * @returns {Promise<boolean>} whether something accepted on 127.0.0.1:port
 */
export function portAccepts(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * @param {object} options
 * @param {string} options.host
 * @param {number} options.remotePort
 * @param {string[]} [options.args]
 * @param {string} [options.sshBinary]
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.compress]  ssh compression on the forward (default on).
 * @returns {Promise<import('./host.js').InspectorEndpoint>}
 */
export async function openTunnel({
  host,
  remotePort,
  args = [],
  sshBinary = 'ssh',
  timeoutMs = DEFAULTS.tunnelTimeoutMs,
  compress = true,
}) {
  installExitHook();
  const localPort = await freePort();
  const child = spawn(
    sshBinary,
    [
      '-N',
      '-o',
      'ExitOnForwardFailure=yes',
      ...(compress ? ['-o', 'Compression=yes'] : []),
      ...args,
      '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      host,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  live.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let exited = false;
  child.on('exit', () => {
    exited = true;
    live.delete(child);
  });

  const close = () =>
    new Promise((resolve) => {
      if (exited) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!exited) child.kill('SIGKILL');
      }, 2_000).unref();
    });

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (exited) {
      throw new Error(`ssh tunnel to ${host} failed: ${lastLines(stderr) || 'ssh exited'}`);
    }
    if (await portAccepts(localPort)) {
      return { host: '127.0.0.1', port: localPort, close };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await close();
  throw new Error(
    `ssh tunnel to ${host} did not come up within ${timeoutMs / 1000} s` +
      (stderr.trim() ? `: ${lastLines(stderr)}` : ''),
  );
}

function lastLines(text, count = 3) {
  return text.trim().split('\n').slice(-count).join(' | ');
}
