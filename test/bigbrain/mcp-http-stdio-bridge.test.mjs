import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { StdioHttpMcpBridge, parseSseJson, readProtectedBearerToken } from '../../src/bigbrain/mcp-http-stdio-bridge.js';

test('protected token reader rejects permissive files and accepts mode 600', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-bridge-'));
  const tokenPath = path.join(directory, 'token');
  try {
    await fs.writeFile(tokenPath, 'secret-value\n', { mode: 0o644 });
    await assert.rejects(() => readProtectedBearerToken(tokenPath), /group or other users/);
    await fs.chmod(tokenPath, 0o600);
    assert.equal(await readProtectedBearerToken(tokenPath), 'secret-value');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('bridge forwards JSON-RPC, captures the session, and rereads rotated tokens', async () => {
  const input = Readable.from([
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
  ]);
  const output = new PassThrough();
  let token = 'first-secret';
  const calls = [];
  const fetchImpl = async (_url, options) => {
    calls.push(options);
    if (options.method === 'GET') return response('', { status: 405 });
    if (options.method === 'DELETE') return response('', { status: 204 });
    const request = JSON.parse(options.body);
    const headers = request.id === 1 ? { 'mcp-session-id': 'session-1' } : {};
    if (request.id === 1) token = 'rotated-secret';
    return response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }), { headers });
  };
  const bridge = new StdioHttpMcpBridge({
    endpoint: 'https://brain.example/mcp', input, output, fetchImpl, tokenPath: '/protected/token',
    tokenReader: async () => token,
  });
  await bridge.run();
  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers.authorization, 'Bearer first-secret');
  assert.equal(posts[1].headers.authorization, 'Bearer rotated-secret');
  assert.equal(posts[1].headers['mcp-session-id'], 'session-1');
  assert.equal(posts[1].headers['mcp-protocol-version'], '2025-03-26');
  assert.deepEqual(readAll(output).trim().split('\n').map(JSON.parse), [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
  assert.doesNotMatch(JSON.stringify(calls.map(({ body, ...call }) => call)), /secret-value/);
});

test('bridge emits streamable HTTP SSE messages as stdio JSON lines', async () => {
  const chunks = ['event: message\ndata: {"jsonrpc":"2.0",', '"id":7,"result":{"ok":true}}\n\n'];
  const messages = [];
  for await (const message of parseSseJson(Readable.from(chunks))) messages.push(message);
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 7, result: { ok: true } }]);
});

test('remote failures return a safe JSON-RPC error without response content', async () => {
  const input = Readable.from(['{"jsonrpc":"2.0","id":9,"method":"tools/list"}\n']);
  const output = new PassThrough();
  const bridge = new StdioHttpMcpBridge({
    endpoint: 'https://brain.example/mcp', input, output, tokenPath: '/protected/token',
    tokenReader: async () => 'do-not-print-me',
    fetchImpl: async () => response('private upstream body', { status: 401 }),
  });
  await bridge.run();
  const text = readAll(output);
  assert.match(text, /HTTP 401/);
  assert.doesNotMatch(text, /do-not-print-me|private upstream body/);
});

function response(body, { status = 200, headers = {} } = {}) {
  return new Response(body || null, {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function readAll(stream) {
  const chunks = [];
  let chunk;
  while ((chunk = stream.read()) !== null) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('pending tool calls do not block ping or local cancellation', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = [];
  let cancelled = false;
  const bridge = new StdioHttpMcpBridge({
    endpoint: 'https://brain.example/mcp', input, output, tokenPath: '/protected/token',
    tokenReader: async () => 'token',
    fetchImpl: async (_url, { body, signal }) => {
      const request = JSON.parse(body);
      calls.push(request.method);
      if (request.method === 'tools/call') return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          cancelled = true;
          reject(signal.reason);
        });
      });
      if (request.method === 'notifications/cancelled') return response('', { status: 202 });
      return response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} }));
    },
  });
  const run = bridge.run();
  input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n');
  await new Promise(resolve => setImmediate(resolve));
  input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  input.end('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n');
  await run;
  assert.equal(cancelled, true);
  assert.deepEqual(calls, ['tools/call', 'ping', 'notifications/cancelled']);
  assert.equal(JSON.parse(readAll(output)).id, 2);
});

test('explicit close cancels active requests and drops queued work', async () => {
  const input = new PassThrough();
  let count = 0;
  const bridge = new StdioHttpMcpBridge({
    endpoint: 'https://brain.example/mcp', input, output: new PassThrough(), tokenPath: '/protected/token',
    tokenReader: async () => 'token',
    fetchImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
      count++;
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  const run = bridge.run();
  for (let id = 1; id <= 20; id++) input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call' }) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 8);
  await bridge.close();
  await run;
  assert.equal(bridge.running.size, 0);
  assert.equal(count, 8);
});
