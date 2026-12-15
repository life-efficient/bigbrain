import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { startMcpServer } from '../../src/bigbrain/mcp-server.js';

// Synthetic vocabulary only. The fake encoder has no page IDs, ranking labels
// or expected answers. It maps paraphrases to topics, leaving selection,
// evidence packing, writes, retries and verification to the running server.
function encode(text) {
  if (/admission|entry pass/i.test(text)) return [1, 0, 0];
  if (/departure|leave by/i.test(text)) return [0, 1, 0];
  return [0, 0, 1];
}

function provider(t) {
  const original = process.env.OPENAI_API_KEY;
  const stub = { offline: false, inputs: [] };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/embeddings');
    if (stub.offline) {
      return Response.json({ error: { code: 'insufficient_quota', message: 'private-fixture-marker' } }, { status: 429 });
    }
    const { input } = JSON.parse(options.body);
    stub.inputs.push(...input);
    return Response.json({ data: input.map(text => ({ embedding: encode(text) })) });
  });
  process.env.OPENAI_API_KEY = 'synthetic';
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  });
  return stub;
}

const slug = 'projects/field-trip';
const admission = 'What is needed for admission?';
const longBody = pass => [
  '# Field trip', '## Equipment', 'Map and notebook. '.repeat(680),
  '## Gate', 'Entry pass: ' + pass + '.', '## Travel', 'Leave by the east bridge.',
].join('\n');

async function brain(t, request, pass) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-workflow-eval-'));
  let server;
  t.after(async () => {
    await server?.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const init = await initializeBrainHome(path.join(home, 'notes'), { env: { HOME: home } });
  const config = await loadConfig({ configPath: init.configPath });
  config.searchContextMaxBytes = 1100;
  await fs.writeFile(path.join(config.brainDir, slug + '.md'), longBody(pass));
  await fs.writeFile(path.join(config.brainDir, 'projects/supplies.md'), '# Supplies\nExtra notebooks.');
  server = await startMcpServer({ config, port: 0, authToken: 'fixture', syncIntervalMs: 0, gitBackupEnabled: false });

  return async (name, args = {}) => {
    const response = await request(server.url, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { error, result } = await response.json();
    if (error) throw new Error(error.message);
    return result.structuredContent;
  };
}

async function retrieve(call, query, evidence) {
  const result = await call('search', { query, limit: 2 });
  const ctx = result.retrieval_context;
  assert.equal(result.fused[0].slug, slug);
  assert.equal(ctx.used_bytes, Buffer.byteLength(ctx.context));
  assert.ok(ctx.used_bytes <= 1100);
  assert.deepEqual(ctx.included_pages, [slug, 'projects/supplies']);
  assert.ok(ctx.context.includes(evidence));
  assert.match(ctx.context, /Extra notebooks/);
  const match = ctx.passages.find(row => row.slug === slug);
  const citation = { path: slug, expected_revision: match.revision, passage_key: match.passage_key };
  const excerpt = await call('read', citation);
  assert.equal(excerpt.page_id, result.fused[0].page_id);
  assert.ok(excerpt.text.includes(evidence));
  assert.ok(ctx.context.includes(excerpt.text));
  const full = await call('read', { path: slug, format: 'markdown', expected_revision: match.revision });
  assert.equal(full.page_id, excerpt.page_id);
  assert.ok(full.markdown.includes(evidence));
  assert.ok(full.markdown.length > 8000);
  return { result, citation, full };
}

test('MCP workflow keeps evidence fresh across a quota outage, replay and recovery', async t => {
  const request = globalThis.fetch;
  const stub = provider(t);
  const call = await brain(t, request, 'embercard');
  const before = await retrieve(call, admission, 'embercard');
  stub.offline = true;
  const edit = () => call('update_page', {
    path: slug, operation_id: 'pass-change', expected_revision: before.full.revision,
    body: longBody('jadecard'), commit_message: 'Update gate information',
    timeline_entry: 'Changed the admission policy.', significance: 'minor',
    provenance: { event_id: 'gate', source_type: 'assistant_chat', source_label: 'Trip', source_message: 'Gate change' },
  });
  const saved = await edit();
  assert.equal(saved.receipt.index, 'complete');
  assert.equal(saved.receipt.embeddings, 'pending');
  await assert.rejects(call('read', before.citation), /Page changed/);
  const fallback = await call('search', { query: 'jadecard' });
  assert.match(fallback.retrieval_context.context, /jadecard/);
  assert.doesNotMatch(JSON.stringify(fallback), /embercard|private-fixture-marker/);
  assert.equal(fallback.semantic.length, 0);
  assert.equal((await call('maintenance/sync')).status, 'partial');
  assert.equal((await call('about')).last_full_sync.pending_reason, 'embedding_failure');

  stub.inputs.length = 0;
  stub.offline = false;
  const retry = await edit();
  assert.equal(retry.receipt.replayed, true);
  assert.equal(retry.receipt.embeddings, 'complete');
  assert.equal(retry.receipt.saved_revision, saved.receipt.saved_revision);
  assert.ok(stub.inputs.some(text => text.includes('jadecard')));
  assert.ok(stub.inputs.every(text => !text.includes('Leave by the east bridge')));
  const billed = stub.inputs.length;
  const sync = await call('maintenance/sync', { embedding_mode: 'batch' });
  assert.equal(sync.outstanding_work.embeddings_pending, 0);
  assert.equal(stub.inputs.length, billed);
  assert.equal((await call('about')).last_full_sync.status, 'success');
  const after = await retrieve(call, admission, 'jadecard');
  assert.equal(after.full.revision, saved.receipt.saved_revision);
  assert.equal(after.full.page_id, before.full.page_id);
  assert.doesNotMatch(JSON.stringify(after.result), /embercard/);
  assert.equal((await call('read', { path: slug })).timeline_entries.length, 1);
});

test('alternating Brains and intents cannot leak text or accept another revision at the same path', async t => {
  const request = globalThis.fetch;
  provider(t);
  const west = await brain(t, request, 'amberseal');
  const east = await brain(t, request, 'violetseal');
  const first = await retrieve(west, admission, 'amberseal');
  const second = await retrieve(east, admission, 'violetseal');
  assert.notEqual(first.full.page_id, second.full.page_id);
  assert.doesNotMatch(JSON.stringify(second), /amberseal/);
  await assert.rejects(east('read', first.citation), /Page changed/);
  const travel = await retrieve(west, 'What is the departure route?', 'east bridge');
  assert.equal(travel.full.revision, first.full.revision);
  assert.notEqual(travel.citation.passage_key, first.citation.passage_key);
  assert.doesNotMatch(JSON.stringify(travel), /violetseal/);
});
