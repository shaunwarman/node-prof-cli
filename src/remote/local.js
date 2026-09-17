/**
 * Remote implementation for this machine.
 */

import os from 'node:os';

import { run, signalError } from './host.js';

export class LocalHost {
  constructor() {
    this.label = 'local';
    this.isLocal = true;
    this.user = safeUsername();
  }

  exec(cmd, args = [], options = {}) {
    return run(cmd, args, options);
  }

  async signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      throw signalError(error.message, pid, 'local');
    }
  }

  async openInspectorPort(port) {
    return { host: '127.0.0.1', port, close: async () => {} };
  }
}

function safeUsername() {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}
