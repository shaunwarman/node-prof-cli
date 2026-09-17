import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import { CdpSession } from '../src/cdp.js';
import { closeInspector, rewriteWsUrl } from '../src/inspector.js';

test('a socket that drops during the close evaluate counts as closed', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { method } = JSON.parse(raw);
      if (method === 'Runtime.evaluate') socket.terminate();
    });
  });
  try {
    const session = await CdpSession.connect(`ws://127.0.0.1:${server.address().port}/x`);
    const started = Date.now();
    const result = await closeInspector(session);
    assert.equal(result.closed, true);
    assert.ok(Date.now() - started < 2500, 'did not wait for the 3 s cap');
    assert.equal(session.closed, true);
  } finally {
    server.close();
  }
});

test('a target that ignores the close request is reported as still open', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { id } = JSON.parse(raw);
      socket.send(JSON.stringify({ id, result: { result: { value: 'ignored' } } }));
    });
  });
  try {
    const session = await CdpSession.connect(`ws://127.0.0.1:${server.address().port}/x`);
    // Point the re-discover at a port that keeps answering /json/list.
    const http = await import('node:http');
    const answering = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('[{"type":"node","webSocketDebuggerUrl":"ws://127.0.0.1:1/x"}]');
    });
    await new Promise((resolve) => answering.listen(0, '127.0.0.1', resolve));
    try {
      const result = await closeInspector(session, {
        endpoint: { host: '127.0.0.1', port: answering.address().port },
        timeoutMs: 500,
      });
      assert.equal(result.closed, false);
      assert.match(result.detail, /still listening/);
    } finally {
      answering.close();
    }
  } finally {
    server.close();
  }
});

test('rewriteWsUrl keeps the path and swaps host and port', () => {
  assert.equal(
    rewriteWsUrl('ws://127.0.0.1:9229/abc-def', { host: '127.0.0.1', port: 51234 }),
    'ws://127.0.0.1:51234/abc-def',
  );
});
