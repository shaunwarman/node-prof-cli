import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import { CdpSession } from '../src/cdp.js';

/** A fake inspector that answers by method name. */
async function fakeInspector(handlers) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw);
      const handler = handlers[method];
      if (!handler) return socket.send(JSON.stringify({ id, error: { message: `no ${method}` } }));
      handler({
        id,
        params,
        socket,
        reply: (result) => socket.send(JSON.stringify({ id, result })),
      });
    });
  });
  const { port } = server.address();
  return { url: `ws://127.0.0.1:${port}/session`, close: () => server.close(), server };
}

test('routes replies, events, and errors', async () => {
  const fake = await fakeInspector({
    'Runtime.getHeapUsage': ({ reply }) => reply({ usedSize: 1, totalSize: 2 }),
    'Heap.stream': ({ socket, reply }) => {
      socket.send(JSON.stringify({ method: 'Heap.chunk', params: { chunk: 'a' } }));
      socket.send(JSON.stringify({ method: 'Heap.chunk', params: { chunk: 'b' } }));
      reply({});
    },
  });
  try {
    const session = await CdpSession.connect(fake.url);
    assert.deepEqual(await session.call('Runtime.getHeapUsage'), { usedSize: 1, totalSize: 2 });
    const chunks = [];
    const off = session.on('Heap.chunk', ({ chunk }) => chunks.push(chunk));
    await session.call('Heap.stream');
    assert.deepEqual(chunks, ['a', 'b']);
    off();
    await session.call('Heap.stream');
    assert.deepEqual(chunks, ['a', 'b'], 'unsubscribed');
    await assert.rejects(session.call('Nope.method'), /Nope.method: no Nope.method/);
    session.close();
  } finally {
    fake.close();
  }
});

test('absolute timeout and inactivity timeout', async () => {
  const fake = await fakeInspector({
    'Slow.never': () => {},
    'Slow.ticking': ({ socket }) => {
      let n = 0;
      const timer = setInterval(() => {
        socket.send(JSON.stringify({ method: 'Slow.tick', params: { n: n++ } }));
        if (n === 4) clearInterval(timer);
      }, 40);
    },
  });
  try {
    const session = await CdpSession.connect(fake.url);
    await assert.rejects(
      session.call('Slow.never', {}, { timeoutMs: 100 }),
      /timed out after 100 ms/,
    );
    // Ticks every 40 ms keep a 120 ms inactivity window alive; then silence trips it.
    const started = Date.now();
    await assert.rejects(
      session.call('Slow.ticking', {}, { inactivityMs: 120, resetOn: ['Slow.tick'] }),
      /no activity/,
    );
    assert.ok(Date.now() - started >= 160 + 100, 'inactivity timer was reset by events');
    session.close();
  } finally {
    fake.close();
  }
});

test('pending calls reject and disconnected resolves when the socket drops', async () => {
  const fake = await fakeInspector({
    'Kill.me': ({ socket }) => socket.terminate(),
  });
  try {
    const session = await CdpSession.connect(fake.url);
    await assert.rejects(session.call('Kill.me'), /Target disconnected during Kill.me/);
    const { code } = await session.disconnected;
    assert.ok([1005, 1006].includes(code), `abnormal close code, got ${code}`);
    assert.equal(session.closed, true);
    await assert.rejects(session.call('Anything'), /disconnected before/);
  } finally {
    fake.close();
  }
});

test('connect fails fast on a closed port', async () => {
  await assert.rejects(
    CdpSession.connect('ws://127.0.0.1:1/x', { timeoutMs: 2000 }),
    /Cannot connect/,
  );
});
