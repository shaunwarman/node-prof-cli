// A stand-in for the ssh binary so the remote flow runs without a server.
//   fake-ssh [-o opt]... -N -o ExitOnForwardFailure=yes -L 127.0.0.1:L:127.0.0.1:R host
//     -> TCP proxy from 127.0.0.1:L to 127.0.0.1:R until SIGTERM
//   fake-ssh [-o opt]... host -- <command string>
//     -> run the command locally with sh -c, forwarding output and exit code
import { spawn } from 'node:child_process';
import net from 'node:net';

const args = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.FAKE_SSH_LOG, `${args.join(' ')}\n`);
}
const opts = [];
let forward;
let host;
let command;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '-o') opts.push(args[++i]);
  else if (arg === '-N') continue;
  else if (arg === '-L') forward = args[++i];
  else if (arg === '--') {
    command = args.slice(i + 1).join(' ');
    break;
  } else host = arg;
}
if (host === 'fail@nowhere') {
  process.stderr.write('ssh: Could not resolve hostname nowhere\n');
  process.exit(255);
}
if (forward) {
  const [, localPort, , remotePort] = forward.split(':');
  const server = net.createServer((socket) => {
    const upstream = net.connect({ host: '127.0.0.1', port: Number(remotePort) });
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  server.listen(Number(localPort), '127.0.0.1');
  process.on('SIGTERM', () => {
    server.close();
    process.exit(0);
  });
} else if (command !== undefined) {
  const child = spawn('sh', ['-c', command], { stdio: 'inherit' });
  child.on('close', (code) => process.exit(code ?? 1));
} else {
  process.stderr.write('fake-ssh: nothing to do\n');
  process.exit(2);
}
