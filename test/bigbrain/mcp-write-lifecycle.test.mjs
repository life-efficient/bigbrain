import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { startMcpServer } from '../../src/bigbrain/mcp-server.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-write-lifecycle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const init = await initializeBrainHome(path.join(root, 'brain'), { env: {
    HOME: root, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state'),
  } });
  const config = await loadConfig({ configPath: init.configPath });
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { if (key !== undefined) process.env.OPENAI_API_KEY = key; });
  const server = await startMcpServer({ config, port: 0, authToken: 'fixture', syncIntervalMs: 0, gitBackupEnabled: false });
  t.after(() => server.close());
  async function invoke(name, args) {
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result, error } = await response.json();
    if (error) throw new Error(error.message);
    return result.structuredContent;
  }
  const page = 'projects/observatory';
  const write = (operation_id, args, name = 'update_page') => invoke(name, {
    path: page, operation_id, commit_message: 'Record observatory milestone', significance: 'minor',
    timeline_entry: 'Recorded ' + operation_id,
    provenance: { event_id: operation_id, source_type: 'assistant_chat', source_label: 'Fixture', source_message: 'Observatory milestone.' },
    ...args,
  });
  const first = await write('initial', {
    title: 'Observatory', body: 'Initial requirement: quartzprism.', frontmatter: { aliases: ['Star tracker', 'Sky, North'] },
  }, 'create_page');
  return { first, write, read: () => invoke('read', { path: page }), search: query => invoke('search', { query }) };
}

test('a blank replacement cannot erase the briefing while updating metadata', async t => {
  const { first, write, read } = await fixture(t);
  for (const field of ['body', 'compiled_truth']) {
    await assert.rejects(write('blank-' + field, {
      expected_revision: first.revision, [field]: ' \n ', frontmatter: { phase: 'trial' },
    }), /body is required/);
  }
  const saved = await write('phase', { expected_revision: first.revision, frontmatter: { phase: 'trial' } });
  assert.equal(saved.body, first.body);
  const page = await read();
  assert.equal(page.revision, saved.revision);
  assert.equal(page.frontmatter.phase, 'trial');
  assert.deepEqual(page.frontmatter.aliases, first.frontmatter.aliases);
  assert.equal(page.timeline_entries.length, 2);
});

test('competing edits keep one revision, one timeline event and searchable current content', async t => {
  const { first, write, read, search } = await fixture(t);
  const edit = body => write(body, { expected_revision: first.revision, body });
  const terms = ['equinoxlens', 'meridianlens'];
  const results = await Promise.allSettled(terms.map(edit));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /latest revision/);
  const winner = terms[results.findIndex(r => r.status === 'fulfilled')];
  const retry = await edit(winner);
  assert.equal(retry.receipt.replayed, true);
  assert.equal(retry.receipt.index, 'complete');
  assert.equal(retry.receipt.embeddings, 'pending');
  const page = await read();
  assert.equal(page.revision, retry.receipt.saved_revision);
  assert.equal(page.page_id, first.page_id);
  assert.equal(page.timeline_entries.length, 2);
  assert.deepEqual(page.frontmatter.aliases, first.frontmatter.aliases);
  assert.equal((await search(winner)).lexical[0].slug, page.slug);
  assert.equal((await search('quartzprism')).lexical.length, 0);
});

test('retrying a superseded operation does not present a newer page under an old receipt', async t => {
  const { first, write, read } = await fixture(t);
  const change = () => write('proposal', { expected_revision: first.revision, body: 'Proposal.' });
  const proposal = await change();
  const approval = await write('approval', { expected_revision: proposal.revision, body: 'Approved.' });
  await assert.rejects(change(), /already saved.*changed/);
  const current = await read();
  assert.equal(current.revision, approval.revision);
  assert.equal(current.timeline_entries.length, 3);
});
