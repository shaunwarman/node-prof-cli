/**
 * Remote implementation over the system `ssh` binary.
 *
 * Using the installed client means ~/.ssh/config, agents, keys, jump hosts
 * and MFA prompts all behave exactly as they do in a terminal. Nothing is
 * ever written on the remote host: commands are one-liners and the inspector
 * traffic comes back through a port forward.
 */

import { run, shellJoin, signalError } from './host.js';
import { openTunnel } from './tunnel.js';

export class SshHost {
  /**
   * @param {object} options
   * @param {string} options.host
   * @param {string[]} [options.sshOpts]
   * @param {string} [options.sshBinary]
   */
  constructor({ host, sshOpts = [], sshBinary = 'ssh', compress = true }) {
    this.label = host;
    this.compress = compress;
    this.isLocal = false;
    this.user = host.includes('@') ? host.split('@')[0] : undefined;
    this.sshBinary = sshBinary;
    this.baseArgs = ['-o', 'ConnectTimeout=10', ...sshOpts.flatMap((opt) => ['-o', opt])];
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
