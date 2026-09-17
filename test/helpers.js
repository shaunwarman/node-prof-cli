import { spawn } from 'node:child_process';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { freePort } from '../src/remote/tunnel.js';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export const tmpDir = () => mkdtemp(path.join(tmpdir(), 'node-prof-cli-'));

/**
 * Spawn the fixture target with a private inspector port so parallel test
 * files never collide on 9229.
 * @param {{node?: string}} [options]  Path to a node binary (defaults to this one).
 */
export async function spawnTarget({ node = process.execPath } = {}) {
  const port = await freePort();
  const child = spawn(node, [`--inspect-port=${port}`, path.join(FIXTURES, 'target.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('ready')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`target exited early (${code}): ${stderr}`)));
  });
  return {
    pid: child.pid,
    port,
    child,
    stderr: () => stderr,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', resolve);
        child.kill('SIGTERM');
      }),
  };
}

/**
 * A directory containing an executable `ssh` that runs fixtures/fake-ssh.js.
 * @returns {Promise<{binDir: string, sshBinary: string}>}
 */
export async function fakeSsh() {
  const binDir = await tmpDir();
  const sshBinary = path.join(binDir, 'ssh');
  await writeFile(
    sshBinary,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(FIXTURES, 'fake-ssh.js')}" "$@"\n`,
  );
  await chmod(sshBinary, 0o755);
  return { binDir, sshBinary };
}

/** Run the CLI in a child process. */
export function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(FIXTURES, '..', '..', 'src', 'cli.js'), ...args],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
