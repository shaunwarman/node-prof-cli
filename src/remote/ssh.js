/**
 * Remote implementation over the system `ssh` binary.
 *
 * Using the installed client means ~/.ssh/config, agents, keys, jump hosts
 * and MFA prompts all behave exactly as they do in a terminal. Nothing is
 * ever written on the remote host: commands are one-liners and the inspector
 * traffic comes back through a port forward.
 *
 * With `multiplex`, every exec to a host shares one connection, so a fleet
 * command pays one handshake and one MFA prompt per host instead of one per
 * call. It is off by default: the capture path opens a long-lived `-L` tunnel
 * over the same connection, and `close()` would tear that down with it.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { run, shellJoin, signalError } from './host.js';
import { openTunnel } from './tunnel.js';

/** How long an idle shared connection lingers before ssh drops it. */
const CONTROL_PERSIST_SECONDS = 60;

/**
 * A unix socket path has a hard length limit (104 bytes on macOS), and the
 * temp directory is already long there, so the destination is hashed short and
 * multiplexing is declined rather than half-configured if it still will not fit.
 * @param {string} host
 * @returns {string | undefined}
 */
function controlPathFor(host) {
  try {
    const dir = path.join(os.tmpdir(), `node-prof-cli-${process.getuid?.() ?? 'user'}`);
    const file = path.join(dir, createHash('sha256').update(host).digest('hex').slice(0, 12));
    if (file.length > 90) return undefined;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return file;
  } catch {
    return undefined;
  }
}

export class SshHost {
  /**
   * @param {object} options
   * @param {string} options.host
   * @param {string[]} [options.sshOpts]
   * @param {string} [options.sshBinary]
   * @param {boolean} [options.multiplex]  Share one connection across execs.
   */
  constructor({ host, sshOpts = [], sshBinary = 'ssh', compress = true, multiplex = false }) {
    this.label = host;
    this.compress = compress;
    this.isLocal = false;
    this.user = host.includes('@') ? host.split('@')[0] : undefined;
    this.sshBinary = sshBinary;
    this.controlPath = multiplex ? controlPathFor(host) : undefined;
    this.multiplexed = Boolean(this.controlPath);
    this.baseArgs = [
      '-o',
      'ConnectTimeout=10',
      ...(this.controlPath
        ? [
            '-o',
            'ControlMaster=auto',
            '-o',
            `ControlPath=${this.controlPath}`,
            '-o',
            `ControlPersist=${CONTROL_PERSIST_SECONDS}`,
          ]
        : []),
      ...sshOpts.flatMap((opt) => ['-o', opt]),
    ];
  }

  /**
   * Run a command on the host. Non-zero exit is returned, not thrown, so callers
   * can decide; ssh's own failure (exit 255) is turned into an error.
   */
  async exec(cmd, args = [], options = {}) {
    const result = await run(
      this.sshBinary,
      [...this.baseArgs, this.label, '--', shellJoin([cmd, ...args])],
      options,
    );
    if (result.code === 255) {
      throw new Error(`ssh to ${this.label} failed: ${result.stderr.trim() || 'exit 255'}`);
    }
    return result;
  }

  async signal(pid, signal) {
    const name = signal.replace(/^SIG/, '');
    const { code, stderr } = await this.exec('kill', [`-${name}`, String(pid)]);
    if (code !== 0) throw signalError(stderr, pid, this.label);
  }

  /**
   * Drop the shared connection. Nothing is left on the server either way; this
   * keeps the local side tidy too, rather than leaving a master idling.
   */
  async close() {
    if (!this.controlPath) return;
    try {
      await run(this.sshBinary, [...this.baseArgs, '-O', 'exit', this.label], { timeoutMs: 5_000 });
    } catch {
      // Already gone, or never established; either way there is nothing to clean up.
    }
  }

  openInspectorPort(port) {
    return openTunnel({
      sshBinary: this.sshBinary,
      args: this.baseArgs,
      host: this.label,
      remotePort: port,
      compress: this.compress,
    });
  }
}
