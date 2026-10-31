import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import { upsertOverlayRecord } from '../../src/bigbrain/overlay-store.js';
import { getOutreachContext } from '../../src/bigbrain/overlays/outreach-context.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-context-'));
  const home = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(home, { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  const pages = {
    'people/alice': ['Alice', 'Research profile for Alice.'],
    'people/bob': ['Bob', 'Research profile for Bob.'],
    'meetings/alice-reference': ['Meeting reference', 'A participant mentioned [Alice](../people/alice.md). This does not establish participation.'],
    'meetings/unrelated': ['Alice', 'Same name but no canonical link.'],
    'organizations/acme': ['Acme', 'Works with [Alice](../people/alice.md).'],
  };
  for (const [slug, [title, body]] of Object.entries(pages)) {
    const file = path.join(home, slug + '.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `---\ntitle: ${title}\nsummary: ${title} summary.\n---\n# ${title}\n\n${body}\n`);
  }
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  return { root, home, config, db: await openDatabase(config) };
}

test('Context uses canonical links and attributed excerpts without inferring personal familiarity', async () => {
  const f = await fixture();
  try {
    const context = await getOutreachContext(f.db, { page_slug: 'people/alice' });
    assert.equal(context.classification, 'context_found');
    assert.ok(context.sources.some(source => source.page_slug === 'meetings/alice-reference'));
    assert.ok(context.sources.some(source => source.page_slug === 'organizations/acme'));
    assert.ok(!context.sources.some(source => source.page_slug === 'meetings/unrelated'));
    assert.match(context.sources.find(source => source.page_slug === 'meetings/alice-reference').excerpt, /does not establish participation/);
    assert.equal(context.coverage.external_conversations_checked, false);
    assert.match(context.warnings.join(' '), /do not establish a personal relationship/);
    assert.equal((await getOutreachContext(f.db, { page_slug: 'people/bob' })).classification, 'unknown');
    const limited = await getOutreachContext(f.db, { page_slug: 'people/alice', limit: 1 });
    assert.equal(limited.coverage.linked_pages_truncated, true);
    assert.equal(limited.sources.length, 2);
    assert.equal(limited.sources[1].type, 'meetings');
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});

test('Context isolates outreach owner history and detects evidence changes without writing', async () => {
  const f = await fixture();
  try {
    const before = await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8');
    const actor = { email: 'owner@example.com' };
    const first = await getOutreachContext(f.db, { page_slug: 'people/alice', actor });
    await upsertOverlayRecord(f.db, { ownerKey: 'member:owner@example.com', overlayId: 'outreach', recordType: 'message', scopeKey: 'msg-1', data: { page_slug: 'people/alice', status: 'sent', message: 'Internal exact message', revision: 1 } });
    const next = await getOutreachContext(f.db, { page_slug: 'people/alice', actor });
    assert.equal(next.outreach.messages[0].message, 'Internal exact message');
    assert.equal((await getOutreachContext(f.db, { page_slug: 'people/alice', actor, exclude_message_id: 'msg-1' })).snapshot_id, first.snapshot_id);
    await upsertOverlayRecord(f.db, { ownerKey: 'member:owner@example.com', overlayId: 'outreach', recordType: 'message', scopeKey: 'msg-2', data: { page_slug: 'people/alice', status: 'draft', message: 'Draft body', context_snapshot: next, revision: 1 } });
    const withoutCurrent = await getOutreachContext(f.db, { page_slug: 'people/alice', actor, exclude_message_id: 'msg-2' });
    assert.equal(withoutCurrent.snapshot_id, next.snapshot_id);
    assert.equal(withoutCurrent.outreach.messages[0].context_snapshot, undefined);
    assert.notEqual(next.snapshot_id, first.snapshot_id);
    assert.equal((await getOutreachContext(f.db, { page_slug: 'people/alice' })).outreach.messages.length, 0);
    assert.equal((await getOutreachContext(f.db, { page_slug: 'people/alice', actor, exclude_message_id: 'msg-2' })).snapshot_id, next.snapshot_id);
    assert.equal(await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8'), before);
    await assert.rejects(() => getOutreachContext(f.db, { page_slug: 'meetings/alice-reference' }), { statusCode: 404 });
    await assert.rejects(() => getOutreachContext(f.db, { page_slug: '../alice' }), { statusCode: 400 });
    await assert.rejects(() => getOutreachContext(f.db, { page_slug: 'people/alice', limit: 0 }), { statusCode: 400 });
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});


test('Context strips hidden provenance comments before clipping while retaining visible evidence', async () => {
  const f = await fixture();
  try {
    const hidden = '<!-- {"prompt_reason":"PRIVATE_PROVENANCE_SENTINEL"} -->';
    f.db.raw.prepare('UPDATE pages SET summary = ?, compiled_truth = ?, timeline = ? WHERE slug = ?').run(
      `Visible summary. ${hidden}`,
      `Visible briefing. ${hidden}${'Visible context. '.repeat(400)}`,
      `Visible timeline event. ${hidden}\nFollow-up prose retained. <!-- PRIVATE_UNTERMINATED_SENTINEL`,
      'people/alice',
    );
    const context = await getOutreachContext(f.db, { page_slug: 'people/alice' });
    const sources = JSON.stringify(context.sources);
    assert.doesNotMatch(sources, /PRIVATE_PROVENANCE_SENTINEL|PRIVATE_UNTERMINATED_SENTINEL|prompt_reason|<!--|-->/);
    assert.match(context.sources[0].timeline_excerpt, /Visible timeline event/);
    assert.match(context.sources[0].timeline_excerpt, /Follow-up prose retained/);
    assert.match(context.sources[0].summary, /Visible summary/);
    assert.match(context.sources[0].excerpt, /Visible briefing/);
    assert.equal(context.sources[0].excerpt_truncated, true);
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});
