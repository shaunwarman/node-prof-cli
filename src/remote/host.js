/**
 * The Remote interface: everything the captures need from a host.
 *
 * @typedef {object} InspectorEndpoint
 * @property {string} host   Address to reach the inspector from this machine.
 * @property {number} port
 * @property {() => Promise<void>} close
 *
 * @typedef {object} Remote
 * @property {string} label              "local" or the ssh destination.
 * @property {string | undefined} user   The user commands run as, when known.
 * @property {boolean} isLocal
 * @property {(cmd: string, args?: string[], options?: {timeoutMs?: number, maxBytes?: number}) => Promise<{code: number, stdout: string, stderr: string, truncated?: boolean}>} exec
 * @property {(pid: number, signal: string) => Promise<void>} signal
 * @property {(port: number) => Promise<InspectorEndpoint>} openInspectorPort
 * @property {() => Promise<void>} close  Release any shared ssh connection.
 */

import { spawn } from 'node:child_process';

import { LocalHost } from './local.js';
import { SshHost } from './ssh.js';

/**
 * @param {object} options
 * @param {string} [options.host]       user@host or an ssh config alias. Omit for local.
 * @param {string[]} [options.sshOpts]  Extra `-o` options.
 * @param {string} [options.sshBinary]
 * @param {boolean} [options.compress]  Compress the inspector tunnel (default on).
 * @param {boolean} [options.multiplex]  Share one ssh connection across execs.
 * @returns {Remote}
 */
export function createHost({
  host,
  sshOpts = [],
  sshBinary = 'ssh',
  compress = true,
  multiplex = false,
} = {}) {
  return host ? new SshHost({ host, sshOpts, sshBinary, compress, multiplex }) : new LocalHost();
}

/**
 * Run a local command and collect its output.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{timeoutMs?: number, env?: NodeJS.ProcessEnv, maxBytes?: number}} [options]
 *   `maxBytes` caps each of stdout and stderr; `truncated` is set on the result when it bites.
 * @returns {Promise<{code: number, stdout: string, stderr: string, truncated?: boolean}>}
 */
export function run(cmd, args = [], { timeoutMs = 30_000, env, maxBytes } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    const append = (current, chunk) => {
      if (maxBytes === undefined) return current + chunk;
      const room = maxBytes - current.length;
      if (room <= 0) {
        truncated = true;
        return current;
      }
      const text = String(chunk);
      if (text.length > room) truncated = true;
      return current + text.slice(0, room);
    };
    child.stdout.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Cannot run ${cmd}: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, ...(truncated ? { truncated } : {}) });
    });
  });
}

/**
 * Quote for a POSIX shell so a command survives ssh's remote shell.
 * @param {string[]} words
 */
export function shellJoin(words) {
  return words
    .map((word) =>
      /^[A-Za-z0-9_./=:@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`,
    )
    .join(' ');
}

/**
 * Classify a `kill` failure into a friendlier error.
 * @param {string} text
 * @param {number} pid
 * @param {string} where
 */
export function signalError(text, pid, where) {
  if (/not permitted|permission denied/i.test(text)) {
    return new Error(
      `Permission denied signalling pid ${pid} on ${where}. ` +
        'Signals must come from the user that owns the process (for example --host deploy@host).',
    );
  }
  if (/no such process/i.test(text)) return new Error(`pid ${pid} not found on ${where}`);
  return new Error(`kill failed on ${where}: ${text.trim() || 'unknown error'}`);
}
