import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  EventInboxStore,
  EventRegistryStore,
  InboundEventProcessor,
  InboundEventRuntime,
  InboundExecutionQueue,
  InboundWebhookServer,
  classifyEvent,
  configuredWebhookEventType,
  createEmptyEventRegistry,
  createRssEventEnvelope,
  hmacSignature,
  legacyRssItemKey,
  normalizeEventRegistry,
  normalizeListener,
  normalizeEventEnvelope,
  parseRssDocument,
  RssCollector,
  selectRssDeliveryIds,
  ScopedFilingBroker,
  defaultEventConfigDir,
  defaultEventInboxPath,
  defaultEventIngestorConfigPath,
  defaultEventRegistryPath,
} from '../../src/bigbrain/inbound-events.js';
import { granolaWebhookSignature } from '../../src/bigbrain/granola-webhook.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-inbound-events-'));
  return { root, registryPath: path.join(root, 'registry.json'), inboxPath: path.join(root, 'inbox.json') };
}

function rssListener(extra = {}) {
  return normalizeListener({ id: 'openai-news', type: 'rss', url: 'https://example.test/feed.xml', brain_ids: ['brain_personal'], article_policy: { fetch_source: false }, ...extra });
}

test('event configuration paths use one shared user directory for release and development builds', () => {
  const env = { HOME: '/Users/ada', BIGBRAIN_CONFIG_DIR: '/Users/ada/.config/bigbrain-shared' };
  assert.equal(defaultEventConfigDir(env), '/Users/ada/.config/bigbrain-shared');
  assert.equal(defaultEventRegistryPath(env), '/Users/ada/.config/bigbrain-shared/event-registry.json');
  assert.equal(defaultEventInboxPath(env), '/Users/ada/.config/bigbrain-shared/event-inbox.json');
  assert.equal(defaultEventIngestorConfigPath(env), '/Users/ada/.config/bigbrain-shared/event-ingestor.json');
});

test('event registry validates independent collection and Codex placement controls and reloads direct edits', async () => {
  const paths = await fixture();
  try {
    const store = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    const initial = await store.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [rssListener({ listener_location: 'host', codex_execution_location: 'client', codex_execution_mode: 'app_thread', skill: 'bigbrain-ingest' })] });
    assert.equal(initial.listeners[0].listener_location, 'host');
    assert.equal(initial.listeners[0].codex_execution_location, 'client');
    assert.equal(initial.listeners[0].codex_execution_mode, 'app_thread');
    assert.equal(initial.listeners[0].skill, 'bigbrain-ingest');
    const direct = { ...initial, display_only: true, revision: initial.revision };
    await fs.writeFile(paths.registryPath, `${JSON.stringify(direct)}\n`);
    assert.equal((await store.get()).display_only, true);
    assert.throws(() => normalizeEventRegistry({ listeners: [{ id: 'x', type: 'rss', url: 'not-http' }] }), /http/);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('listeners normalize upstream event filters and prompt field selection', () => {
  const rss = normalizeListener({ id: 'rss', type: 'rss', url: 'https://example.test/rss.xml', description: 'Legacy feed guidance.' });
  assert.equal(rss.guidance, 'Legacy feed guidance.');
  assert.equal(normalizeEventEnvelope({ event_id: 'rss-guidance-1', listener_id: 'rss', type: 'rss.item', payload: {}, source_info: rss }, { listener: rss }).source.guidance, 'Legacy feed guidance.');
  const listener = normalizeListener({
    id: 'granola',
    provider: 'granola',
    type: 'webhook',
    event_types: ['note.generated'],
    prompt_payload_fields: ['event_type', 'data.title'],
    prompt_omit_fields: ['data.internal'],
  });
  assert.equal(listener.event_type_path, 'event_type');
  assert.deepEqual(listener.event_types, ['note.generated']);
  assert.deepEqual(listener.prompt_payload_fields, ['event_type', 'data.title']);
  assert.deepEqual(listener.prompt_omit_fields, ['data.internal']);
  assert.equal(normalizeListener({ id: 'settings', type: 'webhook', codex_model: 'gpt-5.6-luna', codex_reasoning_effort: 'xhigh', codex_thread_title: 'Fallback title' }).codex_model, 'gpt-5.6-luna');
  assert.equal(normalizeListener({ id: 'settings-2', type: 'webhook', reasoning_effort: 'xhigh', chat_title: 'Fallback title' }).codex_reasoning_effort, 'xhigh');
  assert.equal(normalizeListener({ id: 'settings-3', type: 'webhook', reasoning_effort: 'xhigh', chat_title: 'Fallback title' }).codex_thread_title, 'Fallback title');
  assert.throws(() => normalizeListener({ id: 'bad-settings', type: 'webhook', reasoning_effort: 'extra-high' }), /codex_reasoning_effort/);
  assert.equal(configuredWebhookEventType({ event_type: 'note.generated' }, {}, listener), 'note.generated');
  assert.equal(configuredWebhookEventType({ type: 'note.generated' }, {}, listener), 'note.generated');
});

test('inbox is durable, idempotent, retryable, and purges payloads on ignored outcomes', async () => {
  const paths = await fixture();
  try {
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const event = { event_id: 'source-1', listener_id: 'openai-news', type: 'rss.item', payload: { title: 'Announcement' }, raw_payload: '<item />', allowed_brain_ids: ['brain_personal'] };
    const first = await inbox.enqueue(event, { clientId: 'client-1' });
    const duplicate = await inbox.enqueue(event, { clientId: 'client-1' });
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    await inbox.claim(first.event.delivery_id);
    const ignored = await inbox.complete(first.event.delivery_id, { state: 'ignored', outcome: { status: 'ignored', reason: 'not useful' } });
    assert.equal(ignored.state, 'ignored');
    assert.equal(ignored.thread_status, 'done');
    assert.deepEqual(ignored.ingestion_result, { ingested: false, capture: 'none', reason: 'not useful' });
    assert.equal(ignored.raw_payload, null);
    assert.equal((await inbox.list({ state: 'ignored' })).length, 1);
    await assert.rejects(inbox.retry(first.event.delivery_id), /Only failed/);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('inbox keeps execution status separate from semantic ingestion and retries technical failures with backoff', async () => {
  const paths = await fixture();
  let current = new Date('2026-09-17T10:00:00.000Z');
  try {
    const inbox = new EventInboxStore({ filePath: paths.inboxPath, now: () => current });
    const queued = await inbox.enqueue({ event_id: 'lifecycle-1', listener_id: 'feed', type: 'rss.item', payload: { title: 'Lifecycle' } }, { clientId: 'client-1' });
    assert.equal(queued.event.thread_status, 'waiting');
    assert.equal(queued.event.ingestion_result, null);
    const triggered = await inbox.claim(queued.event.delivery_id);
    assert.equal(triggered.thread_status, 'triggered');
    const failed = await inbox.fail(queued.event.delivery_id, 'temporary executor outage');
    assert.equal(failed.thread_status, 'error');
    assert.equal(failed.ingestion_result, null);
    assert.equal(failed.next_retry_at, '2026-09-17T10:01:00.000Z');
    assert.equal((await inbox.listReadyForExecution({ type: 'rss.item', now: current })).length, 0);
    current = new Date('2026-09-17T10:01:00.000Z');
    assert.deepEqual((await inbox.listReadyForExecution({ type: 'rss.item', now: current })).map((event) => event.delivery_id), [queued.event.delivery_id]);
    const retried = await inbox.retry(queued.event.delivery_id);
    assert.equal(retried.thread_status, 'waiting');
    assert.equal(retried.next_retry_at, null);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS drain selection favors four newest deliveries and reserves one oldest slot', () => {
  const events = [10, 9, 8, 7, 6, 5].map((day) => ({
    delivery_id: `delivery-${day}`,
    type: 'rss.item',
    delivery_only: false,
    received_at: `2026-09-${String(day).padStart(2, '0')}T12:00:00.000Z`,
    payload: { published_at: `2026-09-${String(day).padStart(2, '0')}T10:00:00.000Z` },
  }));
  assert.deepEqual(selectRssDeliveryIds(events, { limit: 5 }), ['delivery-10', 'delivery-9', 'delivery-8', 'delivery-7', 'delivery-5']);
});

test('inbox requeues orphaned running deliveries but preserves a live runtime claim', async () => {
  const paths = await fixture();
  try {
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const orphan = await inbox.enqueue({ event_id: 'orphan', listener_id: 'feed', type: 'rss.item', payload: { title: 'Orphan' } }, { clientId: 'client-1' });
    const live = await inbox.enqueue({ event_id: 'live', listener_id: 'feed', type: 'rss.item', payload: { title: 'Live' } }, { clientId: 'client-1' });
    await inbox.claim(orphan.event.delivery_id);
    await inbox.claim(live.event.delivery_id);
    await inbox.update(orphan.event.delivery_id, (event) => ({ ...event, runtime_pid: 999999 }));
    const recovered = await inbox.recoverOrphanedRunning();
    assert.deepEqual(recovered, [orphan.event.delivery_id]);
    assert.equal((await inbox.get()).deliveries[orphan.event.delivery_id].state, 'received');
    assert.equal((await inbox.get()).deliveries[live.event.delivery_id].state, 'running');
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS policy supports ignore, summary, and full outcomes without creating Brain pages', () => {
  const listener = rssListener({ filter: { ignore_categories: ['security'], summary_categories: ['company'], full_categories: ['research'] } });
  assert.equal(classifyEvent({ payload: { category: 'Security', title: 'Patch' }, capture_policy: listener.capture_policy }, listener).decision, 'ignore');
  assert.equal(classifyEvent({ payload: { category: 'Company', title: 'News' }, capture_policy: listener.capture_policy }, listener).decision, 'summary');
  assert.equal(classifyEvent({ payload: { category: 'Research', title: 'Paper' }, capture_policy: listener.capture_policy }, listener).decision, 'full');
});

test('generic feed parser accepts Atom entries as well as RSS items', () => {
  const feed = parseRssDocument('<feed><title>Updates</title><link href="https://example.test"/><entry><id>atom-1</id><title>Release</title><link href="https://example.test/release"/><updated>2026-08-26T10:00:00Z</updated><category term="research"/><summary>Useful update.</summary></entry></feed>');
  assert.equal(feed.title, 'Updates');
  assert.equal(feed.items[0].guid, 'atom-1');
  assert.equal(feed.items[0].link, 'https://example.test/release');
  assert.equal(feed.items[0].category, 'research');
});

test('RSS collector polls feeds, honors bootstrap, and deduplicates later polls', async () => {
  const paths = await fixture();
  try {
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({
      brains: [{ id: 'brain_personal', name: 'Personal' }],
      listeners: [rssListener({ bootstrap: 'latest' })],
    });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const xml = '<rss><channel><title>Example</title><item><guid>item-1</guid><title>First</title><link>https://example.test/first</link><pubDate>Wed, 26 Aug 2026 10:00:00 GMT</pubDate></item><item><guid>item-2</guid><title>Second</title><link>https://example.test/second</link><pubDate>Wed, 26 Aug 2026 09:00:00 GMT</pubDate></item></channel></rss>';
    let fetches = 0;
    const collector = new RssCollector({
      registryStore: registry,
      inboxStore: inbox,
      now: () => new Date('2026-08-27T12:00:00.000Z'),
      fetchImpl: async () => {
        fetches += 1;
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => xml };
      },
    });
    const first = await collector.pollAll();
    assert.equal(fetches, 1);
    assert.equal(first.enqueued, 1);
    assert.equal((await inbox.list()).length, 1);
    const second = await collector.pollAll();
    assert.equal(fetches, 2);
    assert.equal(second.enqueued, 0);
    assert.equal(second.duplicates, 0);
    assert.equal((await inbox.list()).length, 1);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS first poll is bounded to the initial seven-day cursor and advances by timestamp plus ID', async () => {
  const paths = await fixture();
  try {
    const listener = rssListener({ bootstrap: 'all' });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1', now: () => new Date('2026-08-28T12:00:00.000Z') });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath, now: () => new Date('2026-08-28T12:00:00.000Z') });
    const xml = '<rss><channel><title>Example</title><item><guid>old</guid><title>Old</title><link>https://example.test/old</link><pubDate>Tue, 18 Aug 2026 10:00:00 GMT</pubDate></item><item><guid>recent</guid><title>Recent</title><link>https://example.test/recent</link><pubDate>Wed, 26 Aug 2026 10:00:00 GMT</pubDate></item><item><guid>latest</guid><title>Latest</title><link>https://example.test/latest</link><pubDate>Thu, 27 Aug 2026 10:00:00 GMT</pubDate></item></channel></rss>';
    const collector = new RssCollector({
      registryStore: registry,
      inboxStore: inbox,
      now: () => new Date('2026-08-28T12:00:00.000Z'),
      fetchImpl: async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => xml }),
    });
    const first = await collector.pollAll();
    assert.equal(first.enqueued, 2);
    assert.deepEqual((await inbox.list()).map((event) => event.payload.guid).sort(), ['latest', 'recent']);
    const state = (await inbox.get()).collectors[listener.id];
    assert.equal(state.cursor_at, '2026-08-27T10:00:00.000Z');
    assert.match(state.cursor_id, /^openai-news:/);
    const second = await collector.pollAll();
    assert.equal(second.enqueued, 0);
    assert.equal((await inbox.list()).length, 2);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS collector recognizes legacy v1 keys during service migration', async () => {
  const paths = await fixture();
  try {
    const listener = rssListener({ bootstrap: 'latest' });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const item = { guid: 'legacy-1', title: 'Already seen', link: 'https://example.test/legacy', pubDate: 'Wed, 26 Aug 2026 10:00:00 GMT' };
    const xml = '<rss><channel><title>Example</title><item><guid>legacy-1</guid><title>Already seen</title><link>https://example.test/legacy</link><pubDate>Wed, 26 Aug 2026 10:00:00 GMT</pubDate></item></channel></rss>';
    await inbox.updateCollector(listener.id, { initialized_at: '2026-08-26T10:00:00.000Z', legacy_seen: { [legacyRssItemKey(listener.id, item)]: '2026-08-26T10:01:00.000Z' } });
    const collector = new RssCollector({
      registryStore: registry,
      inboxStore: inbox,
      fetchImpl: async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => xml }),
    });
    const report = await collector.pollAll();
    assert.equal(report.enqueued, 0);
    assert.equal(report.duplicates, 1);
    assert.equal((await inbox.list()).length, 0);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS collector resets its polling guard after a registry failure', async () => {
  const paths = await fixture();
  try {
    const now = () => new Date('2026-08-28T00:00:00.000Z');
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1', now });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [rssListener()] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath, now });
    let reads = 0;
    const collector = new RssCollector({
      registryStore: { get: async () => { reads += 1; if (reads === 1) throw new Error('synthetic registry outage'); return registry.get(); } },
      inboxStore: inbox,
      now,
      fetchImpl: async () => ({ status: 304, ok: false, headers: { get: () => null } }),
    });
    await assert.rejects(() => collector.pollAll(), /synthetic registry outage/);
    assert.equal(collector.polling, false);
    const second = await collector.pollAll();
    assert.equal(second.listeners[0].status, 'not_modified');
    assert.equal(collector.polling, false);
    const state = (await inbox.get()).collectors['openai-news'];
    assert.equal(state.cursor_at, '2026-08-21T00:00:00.000Z');
    assert.equal(state.cursor_id, null);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('processor quarantines RSS success claims without ledger proof and never brokers chat output', async () => {
  const paths = await fixture();
  try {
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal', mcp_url: 'http://brain.test/mcp' }], listeners: [rssListener()] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const event = createRssEventEnvelope({ listener: rssListener(), item: { title: 'Useful', link: 'https://example.test/useful', guid: 'useful', raw: '<item />' } });
    const queued = await inbox.enqueue(event, { clientId: 'client-1' });
    const calls = [];
    const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryStore: registry,
      inboxStore: inbox,
      executorFactory: async () => ({ execute: async () => ({ execution_id: 'exec-1', thread_id: 'thread-1', outcome: { status: 'filed', capture_mode: 'summary', reason: 'useful', destinations: [{ brain_id: 'brain_personal', writes: [] }] } }) }),
      filingBroker: { file: async (input, outcome) => { calls.push({ input, outcome }); return { status: 'filed', destinations: [] }; } },
    });
    const processed = await processor.process(queued.event.delivery_id);
    assert.equal(processed.state, 'quarantined');
    assert.equal(processed.thread_id, 'thread-1');
    assert.equal(calls.length, 0);
    assert.equal((await inbox.list({ state: 'filed' })).length, 0);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('Substack RSS completion requires terminal scoped ledger evidence, regardless of task prose', async (t) => {
  const verification = { readBack: true, verifiedAt: '2026-09-14T10:00:00Z', brainId: 'brain_personal', paths: ['concepts/.raw/post.md', 'concepts/.raw/post.html'], evidence: 'Same-Brain raw and source read-back verified.' };
  const cases = [
    ['missing ledger record', null, 'quarantined'],
    ['pending article', { outcome: 'pending' }, 'quarantined'],
    ['unresolved article without readable source', { outcome: 'needs_review', reason: 'No reliable readable source was available.' }, 'ignored'],
    ['unverified ignored article', { outcome: 'ignored', reason: 'not relevant' }, 'quarantined'],
    ['retained without artifact paths', { outcome: 'source_only', verification: { ...verification, paths: [] } }, 'quarantined'],
    ['retained in different Brain', { outcome: 'source_and_update', verification: { ...verification, brainId: 'another-brain' } }, 'quarantined'],
    ['verified partial preview', { outcome: 'source_partial', reason: 'Only the substantive preview was accessible.', verification }, 'filed'],
    ['verified retained article', { outcome: 'source_only', verification }, 'filed'],
    ['verified ignored article', { outcome: 'ignored', reason: 'Reviewed complete article; no durable relevant value.', verification: { ...verification, paths: [] } }, 'ignored'],
    ['verified duplicate', { outcome: 'verified_noop', verification }, 'filed'],
  ];
  for (const [name, record, expected] of cases) await t.test(name, async () => {
    const paths = await fixture();
    try {
      const listener = rssListener({ skill: 'bigbrain-substack-ingest' });
      const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
      await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
      const inbox = new EventInboxStore({ filePath: paths.inboxPath });
      const url = 'https://publisher.test/p/post';
      const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Post', link: url, guid: 'post' } }), { clientId: 'client-1' });
      let executed = false;
      const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
        registryStore: registry, inboxStore: inbox,
        substackLedgerReader: async (value) => { assert.equal(value, url); return executed && record ? { url, ...record } : null; },
        executorFactory: async () => ({ execute: async () => { executed = true; return { mode: 'app_thread', execution_id: 'turn-1', thread_id: 'thread-1', response_text: 'Task finished.', outcome: { status: 'filed', reason: 'Done', destinations: [] } }; } }),
        filingBroker: { file: async () => { throw new Error('Do not replay verified Substack writes'); } },
      });
      const processed = await processor.process(queued.event.delivery_id);
      assert.equal(processed.state, expected);
      assert.equal(processed.thread_id, 'thread-1');
      if (record?.outcome === 'source_partial') assert.deepEqual(processed.ingestion_result, { ingested: true, capture: 'partial', reason: 'Only the substantive preview was accessible.' });
      if (expected !== 'quarantined') assert.equal(processed.outcome.substack_outcome, record.outcome);
    } finally { await fs.rm(paths.root, { recursive: true, force: true }); }
  });
});

test('Substack cross-channel verified duplicates skip executor creation, while wrong-scope and blocked posts do not', async (t) => {
  const url = 'https://publisher.test/p/post';
  const verification = { readBack: true, verifiedAt: '2026-09-14T10:00:00Z', brainId: 'brain_personal', paths: ['concepts/.raw/post.md'], evidence: 'Canonical source read back during email ingestion.' };
  const cases = [
    ['retained email post', { url, outcome: 'source_only', verification }, false, 'filed'],
    ['ignored browser post', { url, outcome: 'ignored', reason: 'Complete review found no relevant durable value.', verification: { ...verification, paths: [] } }, false, 'ignored'],
    ['wrong-Brain retained post', { url, outcome: 'source_only', verification: { ...verification, brainId: 'other-brain' } }, true, 'quarantined'],
    ['unresolved post without readable source', { url, outcome: 'needs_review', reason: 'No reliable readable source was available.' }, true, 'ignored'],
  ];
  for (const [name, record, shouldExecute, expected] of cases) await t.test(name, async () => {
    const paths = await fixture();
    try {
      const listener = rssListener({ skill: 'bigbrain-substack-ingest' });
      const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
      await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
      const inbox = new EventInboxStore({ filePath: paths.inboxPath });
      const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Post', link: url, guid: 'post' } }), { clientId: 'client-1' });
      let executed = false;
      const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null, registryStore: registry, inboxStore: inbox,
        substackLedgerReader: async (value) => { assert.equal(value, url); return record; },
        executorFactory: async () => {
          assert.equal(shouldExecute, true, 'A verified duplicate must not create a Codex executor or task');
          executed = true;
          return { execute: async () => ({ mode: 'app_thread', thread_id: 'thread-retry', response_text: 'Still needs review.' }) };
        },
      });
      const processed = await processor.process(queued.event.delivery_id);
      assert.equal(executed, shouldExecute);
      assert.equal(processed.state, expected);
      if (!shouldExecute) {
        assert.equal(processed.thread_id, null);
        assert.equal(processed.execution_meta.mode, 'substack_ledger');
        assert.equal(processed.outcome.substack_outcome, record.outcome);
      }
    } finally { await fs.rm(paths.root, { recursive: true, force: true }); }
  });
});

test('filing broker injects fetched RSS source bytes into a raw source write and reads it back', async () => {
  const calls = [];
  const broker = new ScopedFilingBroker({
    brainRegistry: [{ id: 'brain_personal', name: 'Personal' }],
    mcpFactory: async () => ({
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'events/provenance_list') return { provenance: [] };
        if (name === 'create_raw_file_with_page') return { ok: true };
        if (name === 'read') return { path: args.path || args.page_path, body: '## Summary\n## Current Relevance\n## Related Pages\n## Source\n---\n## Timeline' };
        if (name === 'events/provenance') return { ok: true };
        throw new Error(`Unexpected tool: ${name}`);
      },
    }),
  });
  const result = await broker.file({
    event_id: 'rss-1',
    type: 'rss.item',
    listener_id: 'feed',
    allowed_brain_ids: ['brain_personal'],
    metadata: { source_document: { status: 'fetched', raw_body: '<html>source</html>' } },
  }, {
    status: 'filed',
    capture_mode: 'full',
    reason: 'useful source',
    destinations: [{ brain_id: 'brain_personal', writes: [{
      tool: 'create_raw_file_with_page',
      commit_message: 'Capture RSS article source',
      arguments: {
        raw_path: 'writing/.raw/article.html',
        page_path: 'writing/article.md',
        raw_content_source: 'event.source_document.raw_body',
        mime_type: 'text/html',
        title: 'Article',
        body: '## Summary\n## Current Relevance\n## Related Pages\n## Source\n---\n## Timeline',
        timeline_entry: 'Captured from RSS.',
      },
    }] }],
  });
  assert.equal(result.status, 'filed');
  const write = calls.find((call) => call.name === 'create_raw_file_with_page');
  assert.equal(write.args.raw_content_text, '<html>source</html>');
  assert.equal(write.args.raw_content_source, undefined);
  assert.equal(calls.some((call) => call.name === 'read'), true);
});

test('RSS event envelopes retain source bodies beyond the generic metadata string limit', () => {
  const listener = rssListener({ article_policy: { fetch_source: true } });
  const rawBody = '<html>' + 'x'.repeat(210_000) + '</html>';
  const event = createRssEventEnvelope({
    listener,
    item: { title: 'Long source', link: 'https://example.test/long', guid: 'long', raw: '<item />' },
    sourceDocument: { status: 'fetched', raw_body: rawBody, text: 'long source' },
  });
  assert.equal(event.metadata.source_document.raw_body, rawBody);
});

test('processor requires ledger proof even when RSS source bytes were fetched', async () => {
  const paths = await fixture();
  try {
    const listener = rssListener({ article_policy: { fetch_source: true, preserve_source: true, require_source: true } });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const event = createRssEventEnvelope({ listener, item: { title: 'Useful', link: 'https://example.test/useful', guid: 'useful', raw: '<item />' }, sourceDocument: { status: 'fetched', raw_body: '<html>source</html>', text: 'source' } });
    const queued = await inbox.enqueue(event, { clientId: 'client-1' });
    const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryStore: registry,
      inboxStore: inbox,
      executorFactory: async () => ({ execute: async () => ({ execution_id: 'exec-1', thread_id: 'thread-1', outcome: { status: 'filed', capture_mode: 'full', reason: 'useful', destinations: [{ brain_id: 'brain_personal', writes: [] }] } }) }),
      filingBroker: { file: async () => { throw new Error('RSS task output must not be brokered'); } },
    });
    const processed = await processor.process(queued.event.delivery_id);
    assert.equal(processed.state, 'quarantined');
    assert.match(processed.last_error, /no verified terminal ledger outcome/);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('processor does not treat successful RSS prose as verified ingestion', async () => {
  const paths = await fixture();
  try {
    const listener = rssListener({ skill: 'bigbrain-ingest' });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Useful', link: 'https://example.test/useful', guid: 'useful', pubDate: 'Thu, 28 Aug 2026 10:00:00 GMT', raw: '<item />' } }), { clientId: 'client-1' });
    const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryStore: registry,
      inboxStore: inbox,
      executorFactory: async () => ({ execute: async () => ({ mode: 'app_thread', execution_id: 'turn-1', thread_id: 'thread-1', response_text: 'Ingested through the BigBrain MCP.' }) }),
      filingBroker: { file: async () => { throw new Error('broker must not replay a direct MCP write'); } },
    });
    const processed = await processor.process(queued.event.delivery_id);
    assert.equal(processed.state, 'quarantined');
    assert.equal(processed.thread_id, 'thread-1');
    assert.match(processed.last_error, /no verified terminal ledger outcome/);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('processor leaves RSS review requests unresolved without ledger completion', async () => {
  const paths = await fixture();
  try {
    const listener = rssListener();
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Useful', link: 'https://example.test/useful', guid: 'useful', raw: '<item />' } }), { clientId: 'client-1' });
    const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryStore: registry,
      inboxStore: inbox,
      executorFactory: async () => ({ execute: async () => ({ mode: 'app_thread', execution_id: 'turn-1', thread_id: 'thread-1', outcome: { status: 'needs_review', reason: 'chat summary text', destinations: [] } }) }),
      filingBroker: { file: async () => { throw new Error('RSS task output must not be brokered'); } },
    });
    const processed = await processor.process(queued.event.delivery_id);
    assert.equal(processed.state, 'quarantined');
    assert.match(processed.last_error, /no verified terminal ledger outcome/);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('filing broker treats an already-provenanced event as an idempotent duplicate', async () => {
  const calls = [];
  const broker = new ScopedFilingBroker({
    brainRegistry: [{ id: 'brain_personal', name: 'Personal' }],
    mcpFactory: async () => ({
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'events/provenance_list') return { provenance: [{ event_id: 'event-1', page_slug: 'concepts/example' }] };
        if (name === 'events/provenance') return { ok: true };
        throw new Error(`Unexpected write: ${name}`);
      },
    }),
  });
  const result = await broker.file({ event_id: 'event-1', allowed_brain_ids: ['brain_personal'] }, {
    status: 'filed',
    capture_mode: 'summary',
    destinations: [{ brain_id: 'brain_personal', writes: [{ tool: 'update_page', arguments: { path: 'concepts/example' } }] }],
  });
  assert.equal(result.status, 'filed');
  assert.equal(result.destinations[0].duplicate, true);
  assert.equal(result.destinations[0].provenance_updated, true);
  assert.deepEqual(calls.map((call) => call.name), ['events/provenance_list', 'events/provenance']);
});

test('filing broker rejects RSS writes into invented or feed-named folders', async () => {
  const broker = new ScopedFilingBroker({
    brainRegistry: [{ id: 'brain_personal', name: 'Personal' }],
    mcpFactory: async () => ({
      callTool: async (name) => name === 'events/provenance_list' ? { provenance: [] } : { ok: true },
    }),
  });
  await assert.rejects(
    broker.file({ event_id: 'rss-1', type: 'rss.item', allowed_brain_ids: ['brain_personal'] }, {
      status: 'filed',
      destinations: [{ brain_id: 'brain_personal', writes: [{ tool: 'create_page', arguments: { path: 'inbound/openai-news/article', title: 'Article', body: 'Body' }, commit_message: 'Capture article' }] }],
    }),
    /RSS filing may only write established Brain collections/,
  );
});

test('webhook server authenticates, limits, and deduplicates generic events', async () => {
  const paths = await fixture();
  const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
  await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [normalizeListener({ id: 'calendar', type: 'webhook', scope: 'personal', brain_ids: ['brain_personal'] })] });
  const inbox = new EventInboxStore({ filePath: paths.inboxPath });
  const server = new InboundWebhookServer({ registryStore: registry, inboxStore: inbox, port: 0, secretResolver: () => 'secret' });
  try {
    const address = await server.start();
    const url = `http://127.0.0.1:${address.port}/events/calendar`;
    const body = JSON.stringify({ id: 'calendar-1', title: 'Meeting' });
    const first = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bigbrain-signature': hmacSignature(body, 'secret') }, body });
    const second = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bigbrain-signature': hmacSignature(body, 'secret') }, body });
    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    assert.equal((await inbox.list()).length, 1);
  } finally {
    await server.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('execution queue bounds concurrent event processing and applies pending backpressure', async () => {
  let active = 0;
  let maximumActive = 0;
  const processor = {
    process: async (deliveryId) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { delivery_id: deliveryId, state: 'filed' };
    },
    close: async () => {},
  };
  const queue = new InboundExecutionQueue({ processor, maxConcurrency: 1, maxPending: 2 });
  const first = queue.schedule('delivery-1');
  const second = queue.schedule('delivery-2');
  const third = queue.schedule('delivery-3');
  const rejected = await queue.schedule('delivery-4');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'queue_full');
  assert.deepEqual((await Promise.all([first, second, third])).map((result) => result.state), ['filed', 'filed', 'filed']);
  assert.equal(maximumActive, 1);
  assert.equal(queue.status().pending, 0);
  assert.equal(queue.status().metrics.rejected, 1);
  await queue.close();
});

test('Granola completion webhook is normalized, processed, filed, and deduplicated', async () => {
  const paths = await fixture();
  const granola = normalizeListener({
    id: 'granola',
    provider: 'granola',
    type: 'webhook',
    scope: 'personal',
    brain_ids: ['brain_personal'],
    capture_policy: { default_mode: 'full', retain_raw: true },
    event_type_path: 'event_type',
    event_types: ['note.generated'],
  });
  const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
  await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [granola] });
  const inbox = new EventInboxStore({ filePath: paths.inboxPath });
  const executions = [];
  const processor = new InboundEventProcessor({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
    registryStore: registry,
    inboxStore: inbox,
    granolaLedgerReader: async (id) => {
      assert.equal(id, 'not_test_1');
      return { decision_state: 'verified', selected_brain_id: 'brain_personal', destination_verification_ref: 'verified-meeting' };
    },
    executorFactory: async () => ({ execute: async ({ event }) => {
      executions.push(event);
      return { execution_id: 'granola-exec-1', thread_id: 'granola-thread-1', response_text: '1 meeting ingested' };
    } }),
    filingBroker: { file: async () => { throw new Error('Granola writes belong to the ingestion task'); } },
  });
  const secret = `whsec_${Buffer.from('test-signing-secret').toString('base64')}`;
  const server = new InboundWebhookServer({ registryStore: registry, inboxStore: inbox, port: 0, secretResolver: () => secret, onAccepted: (deliveryId) => processor.process(deliveryId) });
  try {
    const address = await server.start();
    const url = `http://127.0.0.1:${address.port}/events/granola`;
    const body = JSON.stringify({ event_id: 'evt_test_1', event_type: 'note.generated', note_id: 'not_test_1', occurred_at: '2026-08-28T10:00:00Z' });
    const webhookId = 'msg_test_1';
    const webhookTimestamp = String(Math.floor(Date.now() / 1000));
    const signature = granolaWebhookSignature(body, { webhookId, webhookTimestamp }, secret);
    const headers = { 'content-type': 'application/json', 'webhook-id': webhookId, 'webhook-timestamp': webhookTimestamp, 'webhook-signature': signature };
    const first = await fetch(url, { method: 'POST', headers, body });
    const second = await fetch(url, { method: 'POST', headers, body });
    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    for (let attempt = 0; attempt < 20 && executions.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const filed = (await inbox.list({ state: 'filed' }))[0];
    assert.equal(executions[0].type, 'granola.meeting.completed');
    assert.equal(executions[0].payload.granola_id, 'not_test_1');
    assert.equal(executions[0].payload.event_type, 'note.generated');
    assert.equal(filed.outcome.status, 'filed');
    assert.deepEqual(filed.ingestion_result, { ingested: true, capture: 'full', reason: 'Granola route verified after destination read-back.' });
    assert.equal((await inbox.list()).length, 1);
  } finally {
    await server.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('Granola task text cannot mark an event filed without a verified route', async (t) => {
  const cases = [
    ['missing route', null],
    ['failed route', { decision_state: 'failed', selected_brain_id: 'brain_personal', destination_verification_ref: null }],
    ['route in another Brain', { decision_state: 'verified', selected_brain_id: 'other_brain', destination_verification_ref: 'verified-meeting' }],
    ['route without read-back reference', { decision_state: 'verified', selected_brain_id: 'brain_personal', destination_verification_ref: null }],
  ];
  for (const [name, route] of cases) await t.test(name, async () => {
    const paths = await fixture();
    try {
      const listener = normalizeListener({ id: 'granola', provider: 'granola', type: 'webhook', brain_ids: ['brain_personal'] });
      const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
      await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
      const inbox = new EventInboxStore({ filePath: paths.inboxPath });
      const queued = await inbox.enqueue({ event_id: 'granola:meeting', listener_id: 'granola', type: 'granola.meeting.completed', payload: { granola_id: 'not_test_1' }, allowed_brain_ids: ['brain_personal'] }, { clientId: 'client-1' });
      const processor = new InboundEventProcessor({ registryStore: registry, inboxStore: inbox,
        executorFactory: async () => ({ execute: async () => ({ mode: 'app_thread', execution_id: 'turn-1', thread_id: 'thread-1', response_text: '0 meetings ingested\n\nIssues\nRouting ledger preflight failed.' }) }),
        granolaLedgerReader: async (id) => { assert.equal(id, 'not_test_1'); return route; },
        filingBroker: { file: async () => { throw new Error('No writes should be brokered'); } },
      });
      const processed = await processor.process(queued.event.delivery_id);
      assert.equal(processed.state, 'quarantined');
      assert.equal(processed.thread_status, 'error');
      assert.equal(processed.thread_id, 'thread-1');
      assert.equal(processed.ingestion_result, null);
    } finally { await fs.rm(paths.root, { recursive: true, force: true }); }
  });
});

test('webhook event type filters acknowledge unsupported events without enqueueing', async () => {
  const paths = await fixture();
  const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
  const secret = `whsec_${Buffer.from('test-signing-secret').toString('base64')}`;
  await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [normalizeListener({ id: 'granola', provider: 'granola', type: 'webhook', event_type_path: 'event_type', event_types: ['note.generated'] })] });
  const inbox = new EventInboxStore({ filePath: paths.inboxPath });
  const server = new InboundWebhookServer({ registryStore: registry, inboxStore: inbox, port: 0, secretResolver: () => secret });
  try {
    const address = await server.start();
    const body = JSON.stringify({ event_type: 'note.edited', note_id: 'not_test_2' });
    const webhookId = 'msg_test_2';
    const webhookTimestamp = String(Math.floor(Date.now() / 1000));
    const signature = granolaWebhookSignature(body, { webhookId, webhookTimestamp }, secret);
    const response = await fetch(`http://127.0.0.1:${address.port}/events/granola`, { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': webhookId, 'webhook-timestamp': webhookTimestamp, 'webhook-signature': signature }, body });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, status: 'ignored', reason: 'unsupported_event_type', event_type: 'note.edited' });
    assert.equal((await inbox.list()).length, 0);
  } finally {
    await server.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('client delivery route preserves host RSS origin and explicit Brain scope', async () => {
  const paths = await fixture();
  const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
  await registry.save({
    brains: [{ id: 'brain_one', name: 'One' }, { id: 'brain_two', name: 'Two' }],
    listeners: [normalizeListener({ id: 'org-feed', type: 'rss', scope: 'organization', url: 'https://example.test/feed.xml', listener_location: 'host' })],
    subscriptions: [{ id: 'org-feed-client-1', listener_id: 'org-feed', client_id: 'client-1', brain_ids: ['brain_one'], credential_ref: 'env:DELIVERY_SECRET' }],
  });
  const inbox = new EventInboxStore({ filePath: paths.inboxPath });
  const listener = (await registry.get()).listeners[0];
  const event = normalizeEventEnvelope({
    event_id: 'org-event-1',
    origin_id: 'org-feed:origin-1',
    listener_id: 'org-feed',
    source_scope: 'organization',
    type: 'rss.item',
    payload: { title: 'Hosted announcement', link: 'https://example.test/announcement' },
    allowed_brain_ids: ['brain_one'],
    source_info: listener,
  }, { registry: await registry.get(), listener });
  const body = JSON.stringify(event);
  const server = new InboundWebhookServer({
    registryStore: registry,
    inboxStore: inbox,
    port: 0,
    secretResolver: (value) => value?.credential_ref === 'env:DELIVERY_SECRET' ? 'secret' : null,
  });
  try {
    const address = await server.start();
    const response = await fetch(`http://127.0.0.1:${address.port}/deliveries/org-feed`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-event-id': event.event_id,
        'x-bigbrain-subscription': 'org-feed-client-1',
        'x-bigbrain-signature': hmacSignature(body, 'secret'),
      },
      body,
    });
    assert.equal(response.status, 202);
    const queued = (await inbox.list())[0];
    assert.equal(queued.type, 'rss.item');
    assert.deepEqual(queued.allowed_brain_ids, ['brain_one']);
    assert.equal(queued.source_scope, 'organization');
  } finally {
    await server.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('runtime resolves configured Granola credentials before accepting webhook deliveries', async () => {
  const paths = await fixture();
  const secret = `whsec_${Buffer.from('runtime-signing-secret').toString('base64')}`;
  const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
  await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [normalizeListener({
    id: 'granola', provider: 'granola', type: 'webhook', credential_ref: 'env:GRANOLA_TEST_SECRET',
    brain_ids: ['brain_personal'], event_types: ['note.generated'],
  })] });
  const runtime = new InboundEventRuntime({
    registryPath: paths.registryPath, inboxPath: paths.inboxPath, webhook: { port: 0 },
    credentialResolver: (listener) => {
      assert.equal(listener.credential_ref, 'env:GRANOLA_TEST_SECRET');
      return secret;
    },
  });
  // Keep this transport test isolated from agent execution and external Brain writes.
  runtime.executionQueue.schedule = async () => {};
  try {
    await runtime.start();
    const address = runtime.webhookServer.server.address();
    const url = `http://127.0.0.1:${address.port}/events/granola`;
    const body = JSON.stringify({ event_type: 'note.generated', note_id: 'runtime-test-note' });
    const headers = { 'content-type': 'application/json' };
    const unsigned = await fetch(url, { method: 'POST', headers, body });
    assert.equal(unsigned.status, 401);
    assert.equal((await runtime.inboxStore.list()).length, 0);
    const webhookId = 'runtime-test-message';
    const webhookTimestamp = String(Math.floor(Date.now() / 1000));
    const signedHeaders = { ...headers, 'webhook-id': webhookId, 'webhook-timestamp': webhookTimestamp,
      'webhook-signature': granolaWebhookSignature(body, { webhookId, webhookTimestamp }, secret) };
    const tampered = await fetch(url, { method: 'POST', headers: signedHeaders, body: `${body} ` });
    assert.equal(tampered.status, 401);
    assert.equal((await runtime.inboxStore.list()).length, 0);
    const signed = await fetch(url, { method: 'POST', headers: signedHeaders, body });
    assert.equal(signed.status, 202);
    assert.equal((await signed.json()).status, 'accepted');
    assert.equal((await runtime.inboxStore.list()).length, 1);
  } finally {
    await runtime.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('runtime lock prevents a desktop and service poller from running concurrently', async () => {
  const paths = await fixture();
  const first = new InboundEventRuntime({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null, registryPath: paths.registryPath, inboxPath: paths.inboxPath, webhook: { enabled: false } });
  const second = new InboundEventRuntime({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null, registryPath: paths.registryPath, inboxPath: paths.inboxPath, webhook: { enabled: false } });
  try {
    await first.start();
    await assert.rejects(() => second.start(), /already running/);
  } finally {
    await first.close();
    await second.close();
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS runtime applies one global drain limit and does not start more than five threads per cycle', async () => {
  const paths = await fixture();
  const started = [];
  const completedRecords = new Map();
  try {
    const listener = rssListener({ id: 'bounded-feed' });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1', now: () => new Date('2026-09-17T12:00:00.000Z') });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath, now: () => new Date('2026-09-17T12:00:00.000Z') });
    for (let day = 10; day <= 16; day += 1) {
      await inbox.enqueue(createRssEventEnvelope({ listener, item: {
        guid: `post-${day}`,
        title: `Post ${day}`,
        link: `https://publisher.test/p/${day}`,
        published_at: `2026-09-${day}T10:00:00.000Z`,
      } }), { clientId: 'client-1' });
    }
    const runtime = new InboundEventRuntime({
      registryPath: paths.registryPath,
      inboxPath: paths.inboxPath,
      webhook: { enabled: false },
      fetchImpl: async () => ({ status: 304, ok: false, headers: { get: () => null } }),
      rssLedgerPrepare: async () => {},
      rssLedgerReader: async (url) => completedRecords.get(url) || null,
      maxExecutionConcurrency: 2,
      executorFactory: async () => ({ execute: async ({ event }) => {
        started.push(event.payload.guid);
        const url = event.payload.link;
        completedRecords.set(url, {
          url,
          outcome: 'source_only',
          verification: {
            readBack: true,
            verifiedAt: '2026-09-17T11:00:00Z',
            brainId: 'brain_personal',
            paths: [`concepts/.raw/${event.payload.guid}.md`],
            evidence: 'Same-Brain read-back verified.',
          },
        });
        return { execution_id: `execution-${event.payload.guid}`, thread_id: `thread-${event.payload.guid}` };
      } }),
      now: () => new Date('2026-09-17T12:00:00.000Z'),
    });
    const report = await runtime.runRssCycle();
    assert.equal(report.processed.length, 5);
    assert.equal(started.length, 5);
    assert.deepEqual(new Set(started), new Set(['post-16', 'post-15', 'post-14', 'post-13', 'post-10']));
    assert.equal((await inbox.list({ state: 'received' })).length, 2);
    assert.equal(report.processed.every((event) => event.thread_status === 'done'), true);
    assert.equal(report.processed.every((event) => event.ingestion_result?.ingested === true), true);
    await runtime.close();
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('RSS failures are isolated from webhook serving and webhook failures do not stop RSS cycles', async () => {
  const paths = await fixture();
  let runtime = null;
  try {
    const webhook = normalizeListener({ id: 'calendar', type: 'webhook', brain_ids: ['brain_personal'] });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [rssListener({ id: 'feed', url: 'https://example.test/feed.xml' }), webhook] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    let rssFetches = 0;
    runtime = new InboundEventRuntime({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryPath: paths.registryPath,
      inboxPath: paths.inboxPath,
      webhook: { enabled: true, host: '127.0.0.1', port: 0 },
      fetchImpl: async (url) => {
        if (url.includes('/feed.xml')) {
          rssFetches += 1;
          if (rssFetches === 1) throw new Error('synthetic RSS outage');
          return { status: 200, ok: true, headers: { get: () => null }, text: async () => '<rss><channel><title>Example</title><item><guid>rss-1</guid><title>RSS item</title><link>https://example.test/rss-1</link><pubDate>Thu, 28 Aug 2026 10:00:00 GMT</pubDate></item></channel></rss>' };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
      executorFactory: async () => ({ execute: async ({ event }) => {
        if (event.type === 'webhook.event') throw new Error('synthetic webhook processing failure');
        return { execution_id: 'rss-exec', thread_id: 'rss-thread', outcome: { status: 'filed', capture_mode: 'summary', reason: 'rss', destinations: [{ brain_id: 'brain_personal', writes: [] }] } };
      } }),
      filingBroker: { file: async () => ({ status: 'filed', destinations: [] }) },
      now: () => new Date('2026-08-29T12:00:00.000Z'),
    });
    await runtime.start();
    const address = runtime.webhookServer.server.address();
    const first = await fetch(`http://127.0.0.1:${address.port}/events/calendar`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'calendar-1', title: 'Meeting' }) });
    assert.equal(first.status, 202);
    await waitForInboxState(inbox, 'calendar', 'failed');
    const secondReport = await runtime.runRssCycle();
    assert.equal(secondReport.errors.length, 0);
    assert.equal(secondReport.enqueued, 1);
    assert.equal((await inbox.list({ listenerId: 'feed' })).length, 1);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/health`)).status, 200);
  } finally {
    await runtime?.close().catch(() => {});
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

async function waitForInboxState(inbox, listenerId, expectedState, timeoutMs = 1000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const event = (await inbox.list({ listenerId }))[0];
    if (event?.state === expectedState) return event;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const event = (await inbox.list({ listenerId }))[0];
  assert.equal(event?.state, expectedState);
  return event;
}

test('webhook startup failure degrades only the webhook plane and still runs RSS', async () => {
  const paths = await fixture();
  const blocker = http.createServer().listen(0, '127.0.0.1');
  try {
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({
      brains: [{ id: 'brain_personal', name: 'Personal' }],
      listeners: [rssListener({ id: 'feed', url: 'https://example.test/feed.xml' }), normalizeListener({ id: 'calendar', type: 'webhook', brain_ids: ['brain_personal'] })],
    });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const runtime = new InboundEventRuntime({ rssLedgerPrepare: async () => {}, rssLedgerReader: async () => null,
      registryPath: paths.registryPath,
      inboxPath: paths.inboxPath,
      webhook: { enabled: true, host: '127.0.0.1', port: blocker.address().port },
      fetchImpl: async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => '<rss><channel><title>Example</title><item><guid>rss-1</guid><title>RSS item</title><link>https://example.test/rss-1</link><pubDate>Thu, 28 Aug 2026 10:00:00 GMT</pubDate></item></channel></rss>' }),
      executorFactory: async () => ({ execute: async () => ({ execution_id: 'rss-exec', thread_id: 'rss-thread', outcome: { status: 'filed', capture_mode: 'summary', reason: 'rss', destinations: [{ brain_id: 'brain_personal', writes: [] }] } }) }),
      filingBroker: { file: async () => ({ status: 'filed', destinations: [] }) },
      now: () => new Date('2026-08-29T12:00:00.000Z'),
    });
    const started = await runtime.start();
    assert.match(runtime.webhookError, /EADDRINUSE|address already in use/i);
    assert.equal(started.firstReport.enqueued, 1);
    assert.equal((await inbox.list({ listenerId: 'feed' })).length, 1);
    await runtime.close();
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test('generic RSS uses persisted verified outcomes for completion and duplicate delivery suppression', async () => {
  const { openRssLedger } = await import('../../src/bigbrain/rss-ledger.js');
  const paths = await fixture();
  const ledger = openRssLedger({ ledgerPath: path.join(paths.root, 'rss.sqlite') });
  try {
    const listener = rssListener({ id: 'general-feed' });
    const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
    await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
    const inbox = new EventInboxStore({ filePath: paths.inboxPath });
    const url = 'https://publisher.test/?article=42';
    const publishedAt = '2026-09-12T10:00:00.000Z';
    let executions = 0;
    const processor = new InboundEventProcessor({ registryStore: registry, inboxStore: inbox,
      rssLedgerPrepare: async (event, source) => {
        ledger.feedUpsert({ feedId: source.id, feedUrl: source.url, title: 'General feed' });
        ledger.discover({ feedId: source.id, url: event.payload.link, title: event.payload.title, publishedAt: event.payload.published_at, channel: 'rss' });
      },
      rssLedgerReader: async (value) => ledger.post(value),
      executorFactory: async () => ({ execute: async () => {
        executions += 1;
        assert.equal(ledger.status({ feedId: listener.id }).feeds[0].filed_high_watermark, null);
        const claim = ledger.claim({ url, owner: 'test-worker' });
        assert.equal(claim.claimed, true);
        ledger.complete({ url, leaseToken: claim.leaseToken, outcome: 'source_only', verification: { readBack: true, verifiedAt: new Date().toISOString(), brainId: 'brain_personal', paths: ['concepts/.raw/post.html', 'concepts/.raw/post.md'], evidence: 'Verified raw publisher source and indexed sidecar through the owning Brain.' } });
        return { mode: 'app_thread', thread_id: 'rss-task', response_text: 'Saved the article.' };
      } }),
      filingBroker: { file: async () => { throw new Error('Never replay already verified writes'); } },
    });
    for (const guid of ['first-delivery', 'later-delivery']) {
      const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Post', link: url, guid, published_at: publishedAt } }), { clientId: 'client-1' });
      const result = await processor.process(queued.event.delivery_id);
      assert.equal(result.state, 'filed');
      assert.equal(result.outcome.rss_outcome, 'source_only');
      if (guid === 'later-delivery') {
        assert.equal(result.execution_meta.mode, 'rss_ledger');
        assert.equal(result.thread_id, null);
      }
    }
    assert.equal(executions, 1);
    const feed = ledger.status({ feedId: listener.id }).feeds[0];
    assert.equal(feed.filed_low_watermark, publishedAt);
    assert.equal(feed.filed_high_watermark, publishedAt);
    assert.equal(feed.outstanding_count, 0);
  } finally { ledger.close(); await fs.rm(paths.root, { recursive: true, force: true }); }
});

test('generic RSS wrong-Brain and unverified ignored outcomes never complete a delivery', async (t) => {
  for (const record of [
    { outcome: 'source_only', verification: { readBack: true, verifiedAt: '2026-09-14T10:00:00Z', brainId: 'other-brain', paths: ['concepts/.raw/post.md'], evidence: 'Wrong scope.' } },
    { outcome: 'ignored', reason: 'No relevance', verification: null },
  ]) await t.test(record.outcome, async () => {
    const paths = await fixture();
    try {
      const listener = rssListener();
      const registry = new EventRegistryStore({ filePath: paths.registryPath, runtimeId: 'client-1' });
      await registry.save({ brains: [{ id: 'brain_personal', name: 'Personal' }], listeners: [listener] });
      const inbox = new EventInboxStore({ filePath: paths.inboxPath });
      const queued = await inbox.enqueue(createRssEventEnvelope({ listener, item: { title: 'Post', link: 'https://example.test/post', guid: 'post' } }), { clientId: 'client-1' });
      const processor = new InboundEventProcessor({ registryStore: registry, inboxStore: inbox,
        rssLedgerPrepare: async () => {}, rssLedgerReader: async () => record,
        executorFactory: async () => ({ execute: async () => ({ thread_id: 'review-task', response_text: 'Done.' }) }),
      });
      const result = await processor.process(queued.event.delivery_id);
      assert.equal(result.state, 'quarantined');
      assert.match(result.last_error, /no verified terminal ledger outcome in an allowed Brain/);
    } finally { await fs.rm(paths.root, { recursive: true, force: true }); }
  });
});
