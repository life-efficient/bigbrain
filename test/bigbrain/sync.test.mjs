import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { allEmbeddings, getPageRecord, listPageSlugs, openDatabase, replacePageIndex, sqliteRawDatabase } from '../../src/bigbrain/db.js';
import { searchBrain } from '../../src/bigbrain/search.js';
import { syncBrain } from '../../src/bigbrain/sync.js';

test('opening a legacy SQLite index migrates embeddings to generic identities', async () => {
  const fixture = await createFixture('bigbrain-sync-legacy-embeddings-');
  const originalFetch = globalThis.fetch;
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Current page body.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await fs.mkdir(path.dirname(config.sqlitePath), { recursive: true });
    const legacy = new DatabaseSync(config.sqlitePath);
    legacy.exec(`
      CREATE TABLE embeddings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        page_slug TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_text TEXT NOT NULL,
        embedding_model TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        content_hash TEXT NOT NULL
      );
      INSERT INTO embeddings (
        page_slug, chunk_id, chunk_text, embedding_model, embedding_json, content_hash
      ) VALUES (
        'people/alice', 'people/alice:compiled_truth:0', 'Alice legacy input',
        'text-embedding-3-small', '[0.1,0.2]', 'legacy-raw-page-hash'
      );
    `);
    legacy.close();

    const db = await openDatabase(config);
    const columns = sqliteRawDatabase(db).prepare('PRAGMA table_info(embeddings)').all().map((row) => row.name);
    assert.equal(columns.includes('source_type'), true);
    assert.equal(columns.includes('input_hash'), true);
    assert.equal(columns.includes('page_slug'), false);
    assert.equal(columns.includes('content_hash'), false);
    assert.deepEqual((await allEmbeddings(db)).map((row) => ({ ...row })), [{
      source_type: 'page',
      source_id: 'people/alice',
      embedding_kind: 'compiled_truth_chunk',
      embedding_key: 'people/alice:compiled_truth:0',
      input_text: 'Alice legacy input',
      input_hash: 'd7ecac93764d809068ec7811f298daa24305151944b492e5c77fd9961184c23a',
      payload_version: 1,
      embedding_model: 'text-embedding-3-small',
      embedding_json: '[0.1,0.2]',
    }]);
    await syncBrain({ config, apiKey: null });
    const [legacyAfterSync] = await allEmbeddings(db);
    assert.deepEqual({
      source_type: legacyAfterSync.source_type,
      embedding_kind: legacyAfterSync.embedding_kind,
      payload_version: Number(legacyAfterSync.payload_version),
      embedding_model: legacyAfterSync.embedding_model,
    }, {
      source_type: 'page',
      embedding_kind: 'compiled_truth_chunk',
      payload_version: 1,
      embedding_model: 'text-embedding-3-small',
    });
    assert.equal(config.openaiEmbeddingModel, 'text-embedding-3-small');
    globalThis.fetch = async (url) => {
      assert.match(String(url), /\/embeddings$/);
      return { ok: true, json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }) };
    };
    const before = await searchBrain({ db, config, query: 'legacy semantic target', apiKey: 'test-key', ablationArm: 'semantic-only' });
    assert.deepEqual(before.semantic, [], 'unverified legacy text must never be quoted');
    await syncBrain({ config, apiKey: 'test-key' });
    const migrationSearch = await searchBrain({
      db,
      config,
      query: 'legacy semantic target',
      apiKey: 'test-key',
      ablationArm: 'semantic-only',
      strictRetrieval: true,
      explain: true,
    });
    assert.equal(migrationSearch.semantic[0].slug, 'people/alice');

    sqliteRawDatabase(db).prepare('UPDATE embeddings SET embedding_model = ?').run('incompatible-model');
    const incompatibleSearch = await searchBrain({
      db,
      config,
      query: 'legacy semantic target',
      apiKey: 'test-key',
      ablationArm: 'semantic-only',
      explain: true,
    });
    assert.equal(incompatibleSearch.semantic.length, 0);
    assert.match(incompatibleSearch.warnings.join('\n'), /index has no embeddings/);
    await db.close?.();
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('refreshing the current representation preserves other embedding kinds', async () => {
  const fixture = await createFixture('bigbrain-sync-embedding-kinds-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Original note.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    let embeddingCalls = 0;
    const embedder = async (texts) => {
      embeddingCalls += texts.length;
      return texts.map(() => [0.1, 0.2]);
    };
    await syncBrain({ config, apiKey: 'test-key', embedder });

    const db = await openDatabase(config);
    sqliteRawDatabase(db).prepare(`
      INSERT INTO embeddings (
        source_type, source_id, embedding_kind, embedding_key, input_text,
        input_hash, payload_version, embedding_model, embedding_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'page',
      'people/alice',
      'summary',
      'summary',
      'Future summary representation',
      '0'.repeat(64),
      1,
      'text-embedding-3-small',
      '[0.3,0.4]',
    );
    sqliteRawDatabase(db).prepare(`
      INSERT INTO embeddings (
        source_type, source_id, embedding_kind, embedding_key, input_text,
        input_hash, payload_version, embedding_model, embedding_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'page',
      'people/alice',
      'full_document',
      'stale-extra-key',
      'Stale extra full document',
      '1'.repeat(64),
      1,
      'text-embedding-3-small',
      '[0.5,0.6]',
    );
    sqliteRawDatabase(db).prepare(`
      INSERT INTO embeddings (
        source_type, source_id, embedding_kind, embedding_key, input_text,
        input_hash, payload_version, embedding_model, embedding_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'page',
      'people/alice',
      'compiled_truth_chunk',
      'people/alice:compiled_truth:0',
      'Legacy compiled truth',
      '2'.repeat(64),
      1,
      'text-embedding-3-small',
      '[0.7,0.8]',
    );
    sqliteRawDatabase(db).close();

    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(embeddingCalls, 1, 'removing obsolete siblings reuses the valid root');
    const normalized = await allEmbeddings(await openDatabase(config));
    assert.deepEqual(
      normalized.filter((row) => row.embedding_kind === 'full_document').map((row) => row.embedding_key),
      ['full'],
    );
    assert.equal(normalized.filter((row) => row.embedding_kind === 'compiled_truth_chunk').length, 0);
    assert.equal(normalized.filter((row) => row.embedding_kind === 'summary').length, 1);

    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Changed note.
`);
    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(embeddingCalls, 2);

    const refreshed = await allEmbeddings(await openDatabase(config));
    assert.deepEqual(
      refreshed.filter((row) => row.embedding_kind === 'full_document').map((row) => row.embedding_key),
      ['full'],
    );
    assert.equal(refreshed.filter((row) => row.embedding_kind === 'compiled_truth_chunk').length, 0);
    assert.equal(refreshed.filter((row) => row.embedding_kind === 'summary').length, 1);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync indexes attachment sidecars under .raw despite legacy exclusion', async () => {
  const fixture = await createFixture('bigbrain-sync-attachment-sidecar-');
  try {
    await writeMarkdown(fixture.brainHome, 'deals/.raw/calypso-plan.md', `---
title: Calypso Plan
raw_file: deals/.raw/calypso-plan.pdf
visibility: internal
---
# Calypso Plan

Searchable ultrasonic instrumentation detail.
`);
    await fs.writeFile(path.join(fixture.brainHome, 'deals', '.raw', 'calypso-plan.pdf'), '%PDF-1.4\n%%EOF\n');
    const config = await loadConfig({ configPath: fixture.configPath });
    assert.equal(config.excludeGlobs.includes('.raw/**'), true);
    await syncBrain({ config, apiKey: null });
    const db = await openDatabase(config);
    const record = await getPageRecord(db, 'deals/.raw/calypso-plan');
    assert.equal(record.page_kind, 'attachment');
    assert.match(record.compiled_truth, /ultrasonic instrumentation detail/);
    assert.equal(await getPageRecord(db, 'deals/.raw/calypso-plan.pdf'), undefined);
    const results = await searchBrain({ db, config, query: 'ultrasonic instrumentation detail', apiKey: null });
    assert.equal(results.lexical[0].slug, 'deals/.raw/calypso-plan');
    assert.equal(results.lexical[0].page_kind, 'attachment');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync stores page updated_at from file mtime, not index time', async () => {
  const fixture = await createFixture('bigbrain-sync-updated-at-');
  try {
    const relativePath = 'projects/old-project.md';
    const fullPath = await writeMarkdown(fixture.brainHome, relativePath, `---
title: Old Project
---
# Old Project

Stable page.
`);
    const oldDate = new Date('2026-01-02T03:04:05.000Z');
    await fs.utimes(fullPath, oldDate, oldDate);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const row = await getPageRecord(db, 'projects/old-project');
    assert.equal(row.updated_at, oldDate.toISOString());
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync derives page type from the path instead of frontmatter type', async () => {
  const fixture = await createFixture('bigbrain-sync-derived-type-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/stale-type.md', `---
type: note
title: Stale Type
---
# Stale Type

This page keeps legacy frontmatter metadata.
`);
    await writeMarkdown(fixture.brainHome, 'components/transformer.md', `---
title: Transformer
---
# Transformer

An electrical component test page.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const row = await getPageRecord(db, 'people/stale-type');
    assert.equal(row.type, 'people');
    assert.equal(JSON.parse(row.frontmatter_json).type, 'note');
    const component = await getPageRecord(db, 'components/transformer');
    assert.equal(component.type, 'components');
    await db.close?.();
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync returns a report without persisting per-run history', async () => {
  const fixture = await createFixture('bigbrain-sync-run-history-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/run-history.md', `---
title: Run History
---
# Run History

Sync run history test page.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const report = await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const legacyRunsTable = sqliteRawDatabase(db)
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_runs'")
      .get();
    assert.equal(legacyRunsTable, undefined);
    assert.deepEqual(report.index_totals_after_sync, { pages: 1, links: 0 });
    assert.equal(report.run_work.pages_embedded, 0);
    await db.close?.();
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('page indexing falls back to file mtime when updatedAt is missing', async () => {
  const fixture = await createFixture('bigbrain-index-updated-at-fallback-');
  try {
    const relativePath = 'projects/fallback-project.md';
    const fullPath = await writeMarkdown(fixture.brainHome, relativePath, `---
title: Fallback Project
---
# Fallback Project

Stable page.
`);
    const oldDate = new Date('2026-01-03T04:05:06.000Z');
    await fs.utimes(fullPath, oldDate, oldDate);

    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await replacePageIndex(db, {
      slug: 'projects/fallback-project',
      path: fullPath,
      type: 'projects',
      title: 'Fallback Project',
      summary: '',
      frontmatter: { title: 'Fallback Project' },
      compiledTruth: 'Stable page.',
      timeline: '',
      bodyMarkdown: '# Fallback Project\n\nStable page.\n',
      bodyText: 'Fallback Project\n\nStable page.',
      contentHash: 'test-content-hash',
    });

    const row = await getPageRecord(db, 'projects/fallback-project');
    assert.equal(row.updated_at, oldDate.toISOString());
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync prefers latest timeline date for page updated_at when available', async () => {
  const fixture = await createFixture('bigbrain-sync-timeline-updated-at-');
  try {
    const fullPath = await writeMarkdown(fixture.brainHome, 'projects/timeline-project.md', `---
title: Timeline Project
---
# Timeline Project

Stable page.

---

## Timeline

- **2026-02-03** | Early note.
- **2026-04-05** | Later note.
`);
    const oldDate = new Date('2026-01-02T03:04:05.000Z');
    await fs.utimes(fullPath, oldDate, oldDate);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const row = await getPageRecord(db, 'projects/timeline-project');
    assert.equal(row.updated_at, '2026-04-05T00:00:00.000Z');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync removes stale index rows after a page rename', async () => {
  const fixture = await createFixture('bigbrain-sync-rename-');
  try {
    await writeMarkdown(fixture.brainHome, 'companies/old-name.md', `---
title: Old Name
---
# Old Name

Renamed company.
---
2026-05-18 | Added.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const oldPath = path.join(fixture.brainHome, 'companies', 'old-name.md');
    const newPath = path.join(fixture.brainHome, 'companies', 'new-name.md');
    await fs.rename(oldPath, newPath);
    await fs.writeFile(newPath, `---
title: New Name
---
# New Name

Renamed company.
---
2026-05-18 | Renamed.
`, 'utf8');

    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const oldResult = await searchBrain({ db, config, query: 'old name', apiKey: null });
    const newResult = await searchBrain({ db, config, query: 'new name', apiKey: null });

    assert.equal(oldResult.fused.some((row) => row.slug === 'companies/old-name'), false);
    assert.equal(newResult.fused.some((row) => row.slug === 'companies/new-name'), true);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync respects include_globs and exclude_globs from config', async () => {
  const fixture = await createFixture('bigbrain-sync-globs-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Included person.
---
2026-05-18 | Added.
`);
    await writeMarkdown(fixture.brainHome, 'projects/hidden.md', `---
title: Hidden Project
---
# Hidden Project

Should be excluded.
---
2026-05-18 | Added.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Should be excluded by include_globs.
---
2026-05-18 | Added.
`);

    const rawConfig = JSON.parse(await fs.readFile(fixture.configPath, 'utf8'));
    rawConfig.include_globs = ['people/**', 'projects/**'];
    rawConfig.exclude_globs = ['projects/**'];
    await fs.writeFile(fixture.configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const slugs = await listPageSlugs(db);
    assert.deepEqual(slugs, ['people/alice']);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync exclude_globs supports nested filename patterns like **/README.md', async () => {
  const fixture = await createFixture('bigbrain-sync-readme-glob-');
  try {
    await writeMarkdown(fixture.brainHome, 'companies/README.md', `---
title: Companies
---
# Companies

Guide page.
---
2026-05-18 | Added.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Real company page.
---
2026-05-18 | Added.
`);

    const rawConfig = JSON.parse(await fs.readFile(fixture.configPath, 'utf8'));
    rawConfig.exclude_globs = [...rawConfig.exclude_globs, '**/README.md'];
    await fs.writeFile(fixture.configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const slugs = await listPageSlugs(db);
    assert.deepEqual(slugs, ['companies/acme']);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('init excludes nested README and FILING pages from indexing by default', async () => {
  const fixture = await createFixture('bigbrain-sync-default-readme-');
  try {
    await writeMarkdown(fixture.brainHome, 'companies/README.md', `---
title: Companies
---
# Companies

Guide page.
`);
    await writeMarkdown(fixture.brainHome, 'companies/FILING.md', `---
title: Company Filing
---
# Company Filing

Filing guide page.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Real company page.
---
2026-05-18 | Added.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const slugs = await listPageSlugs(db);
    assert.deepEqual(slugs, ['companies/acme']);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync only regenerates missing or stale embeddings when api key is set', async () => {
  const fixture = await createFixture('bigbrain-sync-embeddings-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Original person note.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Original company note.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const calls = [];
    const embedder = async (texts, model, apiKey) => {
      calls.push({ texts, model, apiKey });
      return texts.map((_, index) => [index + 0.1, index + 0.2]);
    };

    const firstSync = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(firstSync.embeddings_generated, 2);
    assert.equal(firstSync.embedding_chunks_generated, 2);
    assert.deepEqual(firstSync.index_totals_after_sync, { pages: 2, links: 0 });
    assert.deepEqual(firstSync.outstanding_work, {
      pages_needing_embeddings: 0,
      embeddings_pending: 0,
      embedding_chunks_pending: 0,
      pages_with_embedding_failures: 0,
      links_pending_indexing: 0,
    });
    assert.deepEqual(firstSync.run_work, {
      pages_embedded: 2,
      embeddings_created: 2,
      embedding_chunks_created: 2,
      pages_embedding_failed: 0,
      pages_embedding_skipped_by_guard: 0,
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].texts.length, 1);
    assert.equal(calls[1].texts.length, 1);

    const stored = await allEmbeddings(await openDatabase(config));
    assert.equal(stored.every((row) => row.source_type === 'page'), true);
    assert.equal(stored.every((row) => row.embedding_kind === 'full_document'), true);
    assert.equal(stored.every((row) => row.embedding_key === 'full'), true);
    assert.equal(stored.every((row) => row.payload_version === 1), true);
    assert.equal(stored.every((row) => /^[a-f0-9]{64}$/.test(row.input_hash)), true);

    const secondSync = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(secondSync.embeddings_generated, 0);
    assert.equal(secondSync.outstanding_work.pages_needing_embeddings, 0);
    assert.equal(secondSync.outstanding_work.embedding_chunks_pending, 0);
    assert.equal(secondSync.run_work.pages_embedded, 0);
    assert.equal(calls.length, 2);

    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
priority: high
---
# Alice

Original person note.
`);

    const metadataSync = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(metadataSync.embeddings_generated, 0);
    assert.equal(metadataSync.embedding_selection.pages_unchanged, 2);
    assert.equal(calls.length, 2);

    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
priority: high
---
# Alice

Updated person note.
`);

    const thirdSync = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(thirdSync.embeddings_generated, 1);
    assert.equal(thirdSync.embedding_chunks_generated, 1);
    assert.equal(thirdSync.outstanding_work.pages_needing_embeddings, 0);
    assert.equal(thirdSync.run_work.pages_embedded, 1);
    assert.deepEqual(thirdSync.embedding_selection, {
      pages_scanned: 2,
      pages_unchanged: 1,
      pages_missing_embeddings: 0,
      pages_model_changed: 0,
      pages_content_changed: 1,
      pages_selected_for_embedding: 1,
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].texts.length, 1);
    assert.match(calls[2].texts[0], /Updated person note/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('full-document embedding input includes aliases, page body, and timeline but excludes operational frontmatter', async () => {
  const fixture = await createFixture('bigbrain-sync-full-document-input-');
  try {
    const pagePath = 'people/alice.md';
    const pageBody = `# Alice

Current relationship detail buried in the page body.

---
## Timeline

- 2026-09-01: Discussed the observability project.
  <!-- bigbrain:timeline {"entry_id":"event-one","recorded_at":"2026-09-01T00:00:00Z"} -->
`;
    await writeMarkdown(fixture.brainHome, pagePath, `---
title: Alice Example
aliases:
  - Alice
  - A. Example
status: active
priority: p1
---
${pageBody}`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const calls = [];
    const embedder = async (texts) => {
      calls.push(texts);
      return [[0.1, 0.2]];
    };

    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 1);
    assert.match(calls[0][0], /^Title: Alice Example/);
    assert.match(calls[0][0], /Aliases: A\. Example, Alice/);
    assert.match(calls[0][0], /Current relationship detail buried in the page body/);
    assert.match(calls[0][0], /Discussed the observability project/);
    assert.doesNotMatch(calls[0][0], /status: active|priority: p1/);
    assert.doesNotMatch(calls[0][0], /bigbrain:timeline|event-one/);

    await writeMarkdown(fixture.brainHome, pagePath, `---
title: Alice Example
aliases:
  - A. Example
  - Alice
status: waiting
priority: p3
---
${pageBody.replace('event-one', 'event-two')}`);
    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(calls.length, 1);

    await writeMarkdown(fixture.brainHome, pagePath, `---
title: Alice Example
aliases: [Alice, A. Example, Ally]
status: waiting
priority: p3
---
${pageBody}`);
    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(calls.length, 2);
    assert.match(calls[1][0], /Aliases: A\. Example, Alice, Ally/);

    await writeMarkdown(fixture.brainHome, pagePath, `---
title: Alice Example
aliases: [Alice, A. Example, Ally]
status: waiting
priority: p3
---
${pageBody}- 2026-09-14: Added a later timeline update.\n`);
    await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(calls.length, 3);
    assert.match(calls[2][0], /Added a later timeline update/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync embeds only changed, added, and moved pages after an initial pass', async () => {
  const fixture = await createFixture('bigbrain-sync-incremental-embeddings-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Stable person note.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Stable company note.
`);
    await writeMarkdown(fixture.brainHome, 'projects/old-report.md', `---
title: Old Report
---
# Old Report

Report content.
`);
    await writeMarkdown(fixture.brainHome, 'ideas/remove-me.md', `---
title: Remove Me
---
# Remove Me

Temporary idea.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const calls = [];
    const embedder = async (texts) => {
      calls.push(texts);
      return texts.map((_, index) => [index + 0.1, index + 0.2]);
    };

    const first = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(first.run_work.pages_embedded, 4);
    assert.equal(calls.length, 4);

    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Changed person note.
`);
    await fs.rename(
      path.join(fixture.brainHome, 'projects', 'old-report.md'),
      path.join(fixture.brainHome, 'projects', 'new-report.md'),
    );
    await fs.rm(path.join(fixture.brainHome, 'ideas', 'remove-me.md'));
    await writeMarkdown(fixture.brainHome, 'sources/new-source.md', `---
title: New Source
---
# New Source

New source evidence.
`);

    const second = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(second.run_work.pages_embedded, 3);
    assert.equal(second.embedding_chunks_generated, 3);
    assert.deepEqual(second.embedding_selection, {
      pages_scanned: 4,
      pages_unchanged: 1,
      pages_missing_embeddings: 2,
      pages_model_changed: 0,
      pages_content_changed: 1,
      pages_selected_for_embedding: 3,
    });
    assert.equal(calls.length, 7);
    const embeddedTexts = calls.slice(4).flat().join('\n');
    assert.match(embeddedTexts, /Changed person note/);
    assert.match(embeddedTexts, /New Source/);
    assert.match(embeddedTexts, /Old Report|Report content/);
    assert.doesNotMatch(embeddedTexts, /Stable company note/);
    assert.doesNotMatch(embeddedTexts, /Temporary idea/);

    const db = await openDatabase(config);
    assert.deepEqual(await listPageSlugs(db), [
      'companies/acme',
      'people/alice',
      'projects/new-report',
      'sources/new-source',
    ]);
    const embeddings = await allEmbeddings(db);
    assert.equal(embeddings.some((row) => row.source_id === 'ideas/remove-me'), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync skips embedding generation when pending pages exceed the configured guard', async () => {
  const fixture = await createFixture('bigbrain-sync-embedding-guard-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Person note.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Company note.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    config.maxEmbeddingPagesPerSync = 1;
    const calls = [];
    const embedder = async (texts) => {
      calls.push(texts);
      return texts.map(() => [0.1, 0.2]);
    };

    const result = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(calls.length, 0);
    assert.equal(result.embedding_guard.triggered, true);
    assert.equal(result.embedding_guard.skipped_pages, 2);
    assert.equal(result.run_work.pages_embedded, 0);
    assert.equal(result.run_work.pages_embedding_skipped_by_guard, 2);
    assert.equal(result.outstanding_work.pages_needing_embeddings, 2);
    assert.match(result.warnings.join('\n'), /Skipped embedding generation/);

    const db = await openDatabase(config);
    assert.deepEqual(await listPageSlugs(db), ['companies/acme', 'people/alice']);
    assert.equal((await allEmbeddings(db)).length, 0);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync splits oversized documents into a bounded overview and complete ordered passages', async () => {
  const fixture = await createFixture('bigbrain-sync-embedding-chunks-');
  try {
    const longBody = Array.from({ length: 3300 }, (_, index) => `word${index}`).join(' ');
    await writeMarkdown(fixture.brainHome, 'concepts/long-note.md', `---
title: Long Note
---
# Long Note

${longBody}
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const calls = [];
    const embedder = async (texts, model, apiKey) => {
      calls.push({ texts, model, apiKey });
      return texts.map((_, index) => [index + 0.1, index + 0.2]);
    };

    const result = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(result.embeddings_generated, 1);
    assert.equal(result.embedding_pages_failed, 0);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].texts.length > 2);
    assert.equal(result.embedding_chunks_generated, calls[0].texts.length);
    assert.ok(calls[0].texts.every(input => Buffer.byteLength(input) <= 8000));
    assert.deepEqual(calls[0].texts.slice(1).join(' ').match(/word\d+/g), longBody.split(' '));

    const db = await openDatabase(config);
    const embeddings = await allEmbeddings(db);
    assert.equal(embeddings.length, calls[0].texts.length);
    assert.equal(embeddings.filter(row => row.embedding_kind === 'overview').length, 1);
    assert.equal(embeddings.filter(row => row.embedding_kind === 'section').length, embeddings.length - 1);
    db.close();
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync reports per-page embedding failures without aborting indexing', async () => {
  const fixture = await createFixture('bigbrain-sync-embedding-failure-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', `---
title: Alice
---
# Alice

Short person note.
`);
    await writeMarkdown(fixture.brainHome, 'companies/acme.md', `---
title: Acme
---
# Acme

Short company note.
`);

    const config = await loadConfig({ configPath: fixture.configPath });
    const embedder = async (texts) => {
      if (texts[0].includes('Alice')) throw new Error('OpenAI embeddings failed: 400 oversized input');
      return texts.map(() => [0.1, 0.2]);
    };

    const result = await syncBrain({ config, apiKey: 'test-key', embedder });
    assert.equal(result.indexed_pages, 2);
    assert.equal(result.embeddings_generated, 1);
    assert.equal(result.embedding_chunks_generated, 1);
    assert.equal(result.embedding_pages_failed, 1);
    assert.equal(result.embedding_failures[0].page_slug, 'people/alice');
    assert.match(result.embedding_failures[0].error, /oversized input/);
    assert.deepEqual(result.index_totals_after_sync, { pages: 2, links: 0 });
    assert.deepEqual(result.outstanding_work, {
      pages_needing_embeddings: 1,
      embeddings_pending: 1,
      embedding_chunks_pending: 1,
      pages_with_embedding_failures: 1,
      links_pending_indexing: 0,
    });
    assert.deepEqual(result.run_work, {
      pages_embedded: 1,
      embeddings_created: 1,
      embedding_chunks_created: 1,
      pages_embedding_failed: 1,
      pages_embedding_skipped_by_guard: 0,
    });

    const db = await openDatabase(config);
    assert.deepEqual(await listPageSlugs(db), ['companies/acme', 'people/alice']);
    assert.equal((await allEmbeddings(db)).length, 1);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

async function createFixture(prefix) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const pointerPath = path.join(rootDir, 'pointer');
  const stateRoot = path.join(rootDir, 'state-root');
  const brainHome = path.join(rootDir, 'brain-home');
  const init = await initializeBrainHome(brainHome, {
    env: { ...process.env, BIGBRAIN_POINTER_PATH: pointerPath, BIGBRAIN_STATE_ROOT: stateRoot },
  });
  return { rootDir, brainHome, configPath: init.configPath };
}

async function writeMarkdown(brainHome, relativePath, content) {
  const fullPath = path.join(brainHome, relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
  return fullPath;
}

test('SQLite sync preserves unchanged page, search and link rows and repairs stale data', async () => {
  const fixture = await createFixture('bigbrain-fts-incremental-');
  let raw;
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice.md', '---\ntitle: Alice\nsummary: Original summary\n---\n# Alice\nOriginal body [[people/bob]]');
    await writeMarkdown(fixture.brainHome, 'people/bob.md', '# Bob');
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    raw = new DatabaseSync(config.sqlitePath);
    raw.exec("UPDATE pages_fts SET rowid=9001 WHERE slug='people/alice'; UPDATE pages_fts SET rowid=9002 WHERE slug='people/bob'; DELETE FROM links");
    const rowid = () => raw.prepare("SELECT rowid FROM pages_fts WHERE slug='people/alice'").get().rowid;
    const link = () => raw.prepare("SELECT id, is_resolved FROM links WHERE from_slug='people/alice' AND to_slug='people/bob'").get();
    const indexedAt = () => raw.prepare("SELECT last_indexed_at FROM pages WHERE slug='people/alice'").get().last_indexed_at;
    await syncBrain({ config, apiKey: null });
    assert.equal(rowid(), 9001, 'unchanged FTS row must not be deleted/reinserted');
    assert.equal(link()?.is_resolved, 1, 'missing link is repaired even without a source change');
    raw.exec("UPDATE pages SET last_indexed_at='2020-01-01T00:00:00.000Z' WHERE slug='people/alice'");
    const linkId = link().id;
    await syncBrain({ config, apiKey: null });
    assert.equal(indexedAt(), '2020-01-01T00:00:00.000Z', 'unchanged page row must not be rewritten');
    assert.equal(link().id, linkId, 'unchanged link must not be deleted/reinserted');
    await fs.rm(path.join(fixture.brainHome, 'people/bob.md'));
    await syncBrain({ config, apiKey: null });
    assert.equal(link()?.is_resolved, 0, 'target removal is reflected without a source change');
    await writeMarkdown(fixture.brainHome, 'people/bob.md', '# Bob');
    await syncBrain({ config, apiKey: null });
    assert.equal(link()?.is_resolved, 1, 'target creation is reflected without a source change');
    raw.exec("UPDATE pages SET summary='Wrong parser result' WHERE slug='people/alice'");
    await syncBrain({ config, apiKey: null });
    assert.equal(raw.prepare("SELECT summary FROM pages WHERE slug='people/alice'").get().summary, 'Original summary');
    await writeMarkdown(fixture.brainHome, 'people/alice.md', '---\ntitle: Zephyra\nsummary: Quasar\ncustom: changed\n---\n# Alice\nNebula [[people/bob]]');
    await syncBrain({ config, apiKey: null });
    for (const query of ['Zephyra', 'Quasar', 'Nebula']) {
      assert.equal(raw.prepare('SELECT slug FROM pages_fts WHERE pages_fts MATCH ?').get(query).slug, 'people/alice');
    }
    assert.match(raw.prepare("SELECT frontmatter_json FROM pages WHERE slug='people/alice'").get().frontmatter_json, /changed/);
    raw.exec("DELETE FROM pages_fts WHERE slug='people/alice'");
    await syncBrain({ config, apiKey: null });
    assert.equal(raw.prepare("SELECT count(*) AS n FROM pages_fts WHERE pages_fts MATCH 'Nebula'").get().n, 1);
    // A parser upgrade can change indexed text without changing raw file hashes.
    raw.exec("UPDATE pages_fts SET title='Wrong parser result' WHERE slug='people/alice'");
    await syncBrain({ config, apiKey: null });
    assert.equal(raw.prepare("SELECT title FROM pages_fts WHERE slug='people/alice'").get().title, 'Zephyra');
    raw.exec(`
      WITH RECURSIVE copies(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM copies WHERE n<32)
      INSERT INTO pages_fts (slug,title,summary,compiled_truth,timeline,body_text)
      SELECT slug,title,summary,compiled_truth,timeline,body_text FROM pages_fts, copies WHERE slug='people/alice'
    `);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM pages_fts WHERE slug='people/alice'").get().n, 33);
    await syncBrain({ config, apiKey: null });
    assert.equal(raw.prepare("SELECT count(*) AS n FROM pages_fts WHERE slug='people/alice'").get().n, 1);
    raw.exec("UPDATE pages_fts SET rowid=19001 WHERE slug='people/alice'; UPDATE pages_fts SET rowid=19002 WHERE slug='people/bob'");
    await syncBrain({ config, apiKey: null });
    assert.equal(rowid(), 19001, 'repaired duplicate becomes stable on next sync');
    raw.exec('DELETE FROM pages_fts');
    await syncBrain({ config, apiKey: null });
    assert.equal(raw.prepare('SELECT count(*) AS n FROM pages_fts').get().n, 2);
  } finally {
    raw?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('sync yields to event-loop callbacks during SQLite index writes', async () => {
  const fixture = await createFixture('bigbrain-sync-yield-');
  let raw;
  let polling = true;
  let sawPartialIndex = false;
  try {
    for (let i = 0; i < 60; i += 1) await writeMarkdown(fixture.brainHome, `people/p${i}.md`, `# Person ${i}`);
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    raw = sqliteRawDatabase(db);
    const poll = () => {
      if (!polling) return;
      const n = raw.prepare('SELECT count(*) AS n FROM pages_fts').get().n;
      if (n > 0 && n < 60) sawPartialIndex = true;
      setImmediate(poll);
    };
    setImmediate(poll);
    await syncBrain({ config, apiKey: null });
    assert.equal(sawPartialIndex, true, 'callbacks run before all synchronous writes finish');
  } finally {
    polling = false;
    raw?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('hierarchical matches return the parent once, reuse unchanged passages and suppress removed evidence', async t => {
  const fixture = await createFixture('bigbrain-hierarchy-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const db = await openDatabase(config);
  t.after(() => db.close());
  const body = '---\nsummary: A test summary.\n---\n# Alpha\n\n## History\nRetained.\n\n## Engineering\nRotor repair.\n\n---\n## Timeline\n- 2026-03-02: Inspection.\n';
  const write = text => writeMarkdown(fixture.brainHome, 'people/alpha.md', text);
  await write(body);
  await writeMarkdown(fixture.brainHome, 'people/beta.md', '# Beta\n\nOther.');
  const seen = [];
  const embedder = async texts => texts.map(text => {
    seen.push(text);
    return text.startsWith('Title: Alpha\nAlpha / Engineering') ? [1, 0] : text.includes('Beta') ? [0.7, 0.4] : [0, 1];
  });
  const options = { config, apiKey: 'stub', embedder };
  await syncBrain(options);
  const first = await allEmbeddings(db);
  assert.deepEqual(new Set(first.map(row => row.embedding_kind)), new Set(['page_summary', 'section', 'timeline_entry', 'full_document']));
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) }));
  const search = () => searchBrain({ db, config, query: 'motor servicing', apiKey: 'stub', ablationArm: 'semantic-only' });
  const result = await search();
  assert.deepEqual(result.semantic.map(row => row.slug), ['people/alpha', 'people/beta']);
  assert.equal(result.semantic[0].embedding_kind, 'section');
  assert.match(result.semantic[0].snippet, /Rotor repair/);
  assert.match(result.retrieval_context.context, /Retained/);
  seen.length = 0;
  await write(body.replace('Rotor repair', 'Motor assembly'));
  await syncBrain({ config, apiKey: null, changedPaths: ['people/alpha.md'] });
  assert.doesNotMatch(JSON.stringify(await search()), /Rotor repair/);
  await syncBrain(options);
  assert.equal(seen.length, 2, 'only the page and changed section need new vectors');
  assert.ok(seen.every(text => text.includes('Motor assembly')));
});

test('partial indexing resolves inbound links on create and delete and rejects older provider results', async t => {
  const fixture = await createFixture('bigbrain-delta-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const db = await openDatabase(config);
  t.after(() => db.close());
  const link = () => db.raw.prepare("SELECT is_resolved FROM links WHERE to_slug='people/b'").get().is_resolved;
  await writeMarkdown(fixture.brainHome, 'people/a.md', '# A\n\n[B](b.md)');
  await syncBrain({ config, apiKey: null });
  assert.equal(link(), 0);
  const options = { config, changedPaths: ['people/b.md'], apiKey: null };
  const write = text => writeMarkdown(fixture.brainHome, 'people/b.md', text);
  await write('# B\n\nOld.');
  const report = await syncBrain({ ...options, apiKey: 'test', embedder: async () => {
    await write('# B\n\nNew.');
    await syncBrain(options);
    return [[1, 0]];
  } });
  assert.equal(report.indexed_pages, 1);
  assert.deepEqual(report.index_totals_after_sync, { pages: 2, links: 1 });
  assert.equal(report.embedding_pages_failed, 1);
  assert.equal((await allEmbeddings(db)).length, 0);
  assert.equal(link(), 1);
  await fs.unlink(path.join(fixture.brainHome, 'people/b.md'));
  await syncBrain(options);
  assert.equal(link(), 0);
  await assert.rejects(syncBrain({ ...options, changedPaths: ['../outside.md'] }), /Invalid changed/);
});

test('embedding input limit guards a single large page and the offline CLI reports the same plan', async t => {
  const fixture = await createFixture('bigbrain-embedding-guard-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  await writeMarkdown(fixture.brainHome, 'people/alpha.md', '# Alpha\n## One\nFirst.\n## Two\nSecond.');
  const config = await loadConfig({ configPath: fixture.configPath });
  const report = await syncBrain({ config: { ...config, maxEmbeddingInputsPerSync: 2 }, apiKey: 'test',
    embedder: () => assert.fail('guard must prevent any billing') });
  assert.equal(report.embedding_guard.triggered, true);
  assert.equal(report.embedding_guard.skipped_embeddings, 3);
  assert.deepEqual(report.embedding_plan.by_kind, { full_document: 1, section: 2 });
  const { execFileSync } = await import('node:child_process');
  const output = execFileSync(process.execPath, ['bin/bigbrain.js', 'sync', '--no-ai', '--config', fixture.configPath, '--json'],
    { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: 'synthetic', BIGBRAIN_MAX_EMBEDDING_INPUTS_PER_SYNC: '5' } });
  const offline = JSON.parse(output);
  assert.deepEqual(offline.embedding_plan, report.embedding_plan);
  assert.equal(offline.used_embedding_model, null);
  assert.equal(offline.embedding_guard.max_embedding_inputs_per_sync, 5);
  assert.equal(offline.embeddings_generated, 0);
});

test('partial sync commits page text, search and links together and matches a rebuild', async t => {
  const fixture = await createFixture('bigbrain-partial-atomic-');
  t.after(() => fs.rm(fixture.rootDir, {recursive:true, force:true}));
  const config = await loadConfig({configPath:fixture.configPath});
  const db = await openDatabase(config);
  t.after(() => db.close());
  const write = (name, text) => writeMarkdown(fixture.brainHome, 'people/' + name + '.md', text);
  await write('a', '# A\nOld.');
  await write('b', '# B');
  const full = {config, apiKey:null};
  await syncBrain(full);
  const partial = {...full, changedPaths:['people/a.md']};
  await write('a', '# A\nNew [link](b.md)');
  db.raw.exec("CREATE TRIGGER reject_link BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
  await assert.rejects(syncBrain(partial), /synthetic failure/);
  assert.match((await getPageRecord(db, 'people/a')).body_markdown, /Old/);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM pages_fts WHERE pages_fts MATCH 'Old'").get().n, 1);
  db.raw.exec('DROP TRIGGER reject_link');
  const snapshot = () => db.raw.prepare('SELECT from_slug,to_slug,is_resolved FROM links ORDER BY from_slug,to_slug').all();
  await syncBrain(partial);
  const after = snapshot();
  assert.equal(after[0].is_resolved, 1);
  await syncBrain(full);
  assert.deepEqual(snapshot(), after);
});

test('explicit bounded batches resume within one page and across pages without rebilling unchanged inputs', async t => {
  const fixture = await createFixture('bigbrain-resume-batches-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  config.maxEmbeddingPagesPerSync = 1;
  config.maxEmbeddingInputsPerSync = 2;
  await writeMarkdown(fixture.brainHome, 'people/alpha.md', '# Alpha\n## One\nFirst.\n## Two\nSecond.');
  await writeMarkdown(fixture.brainHome, 'people/beta.md', '# Beta\nDifferent page.');
  const billed = [];
  const embedder = async texts => {
    billed.push(...texts);
    return texts.map(() => [1, 0]);
  };
  const options = { config, embedder, apiKey: 'test' };
  const guarded = await syncBrain(options);
  assert.equal(guarded.status, 'partial');
  assert.equal(guarded.pending_reason, 'batch_limit');
  assert.equal(guarded.outstanding_work.embeddings_pending, 4);
  assert.equal(billed.length, 0);
  let remaining = 4;
  for (let i = 0; i < 3; i++) {
    const report = await syncBrain({ ...options, batch: true });
    assert.ok([1, 2].includes(report.embedding_chunks_generated));
    remaining -= report.embedding_chunks_generated;
    assert.equal(report.embedding_guard.skipped_embeddings, remaining);
    assert.equal(report.outstanding_work.embeddings_pending, remaining);
    assert.ok(report.embeddings_generated <= 1);
    assert.equal(report.status, remaining ? 'partial' : 'success');
  }
  assert.equal(remaining, 0);
  assert.equal(billed.length, 4);
  assert.equal(new Set(billed).size, 4);
  const settled = await syncBrain(options);
  assert.equal(settled.embedding_plan.inputs, 0);
  assert.equal(settled.status, 'success');
  assert.equal(settled.pending_reason, null);
});

test('provider quota failure pauses remaining pages, redacts the response and retries only missing inputs', async t => {
  const fixture = await createFixture('bigbrain-sync-quota-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  for (const name of ['alpha', 'beta', 'gamma']) {
    await writeMarkdown(fixture.brainHome, 'people/' + name + '.md', '# ' + name + '\nA note.');
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 2) return Response.json({ error: { code: 'insufficient_quota', message: 'private details' } }, { status: 429 });
    return Response.json({ data: [{ embedding: [1, 0] }] });
  });
  const report = await syncBrain({ config, apiKey: 'test' });
  assert.equal(calls, 2);
  assert.equal(report.status, 'partial');
  assert.equal(report.pending_reason, 'embedding_failure');
  assert.equal(report.outstanding_work.embeddings_pending, 2);
  assert.equal(report.outstanding_work.pages_needing_embeddings, 2);
  assert.equal(report.embedding_pages_failed, 1);
  assert.match(report.embedding_failures[0].error, /insufficient_quota/);
  assert.doesNotMatch(JSON.stringify(report), /private details/);
  const retry = await syncBrain({ config, apiKey: 'test' });
  assert.equal(retry.status, 'success');
  assert.equal(retry.embedding_chunks_generated, 2);
  assert.equal(calls, 4);
});

test('full sync checkpoints distinguish pending, success and failed without advancing a failed scan', async t => {
  const { syncAndPersist } = await import('../../src/bigbrain/sync-state.js');
  const { loadState } = await import('../../src/bigbrain/config.js');
  const fixture = await createFixture('bigbrain-sync-state-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  await writeMarkdown(fixture.brainHome, 'people/one.md', '# One\nTest');
  const offline = await syncAndPersist(config, {
    apiKey: 'test', mode: 'offline', embedder: () => assert.fail('offline mode made a provider call'),
  });
  assert.equal(offline.status, 'partial');
  const first = await loadState(config);
  assert.equal(first.lastRunStatus, 'partial');
  assert.equal(first.lastFullSync.pending_reason, 'embeddings_disabled');
  assert.equal(first.lastFullSync.embeddings_pending, 1);

  let calls = 0;
  const options = { apiKey: 'test', mode: 'batch', embedder: async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 30));
    return [[1, 0]];
  } };
  await Promise.all([syncAndPersist(config, options), syncAndPersist(config, options)]);
  assert.equal(calls, 1, 'concurrent full scans must not pay twice');
  const complete = await loadState(config);
  assert.equal(complete.lastRunStatus, 'success');
  assert.equal(complete.lastFullSync.embeddings_pending, 0);
  const bad = { ...config, sqlitePath: fixture.rootDir };
  await assert.rejects(syncAndPersist(bad, { mode: 'offline' }));
  const failed = await loadState(config);
  assert.equal(failed.lastCheckedAt, complete.lastCheckedAt);
  assert.equal(failed.lastRunStatus, 'failed');
  assert.equal(failed.lastFullSync.status, 'failed');
  assert.ok(!JSON.stringify(failed.lastFullSync).includes(fixture.rootDir));
});

test('CLI sync status reads the latest scan without changing indexes or making requests', async t => {
  const { execFileSync } = await import('node:child_process');
  const fixture = await createFixture('bigbrain-sync-cli-state-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['bin/bigbrain.js', 'sync', '--config', config.configPath, '--json', ...args],
    { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: '' } }));
  assert.equal(cli('--status').status, 'unknown');
  await assert.rejects(fs.stat(config.sqlitePath), { code: 'ENOENT' });
  await writeMarkdown(fixture.brainHome, 'people/person.md', '# Person');
  assert.equal(cli('--batch').status, 'partial');
  const snapshot = await fs.readFile(config.statePath, 'utf8');
  const status = cli('--status');
  assert.equal(status.status, 'partial');
  assert.equal(status.pages_needing_embeddings, 1);
  assert.equal(await fs.readFile(config.statePath, 'utf8'), snapshot);
});

test('a second request failure on a long page preserves the first batch across retries', async t => {
  const fixture = await createFixture('bigbrain-sync-long-retry-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const sections = Array.from({ length: 40 }, (_, i) => '## Section ' + i + '\nFact ' + i);
  await writeMarkdown(fixture.brainHome, 'people/one.md', ['# One', ...sections].join('\n'));
  const batches = [];
  const embedder = async inputs => {
    batches.push(inputs);
    if (batches.length === 2) throw new Error('Transient failure');
    return inputs.map(() => [1, 0]);
  };
  const options = { config, apiKey: 'test', embedder };
  const first = await syncBrain(options);
  assert.equal(first.status, 'partial');
  assert.equal(first.embedding_chunks_generated, 32);
  assert.equal(first.run_work.pages_embedded, 0);
  assert.equal(first.outstanding_work.pages_needing_embeddings, 1);
  assert.equal(first.outstanding_work.embeddings_pending, batches[1].length);
  assert.equal(first.embedding_failures[0].embedding_count, batches[1].length);
  const retried = await syncBrain(options);
  assert.equal(retried.status, 'success');
  assert.equal(retried.run_work.pages_embedded, 1);
  assert.deepEqual(batches[2], batches[1]);
  assert.equal(batches.length, 3);
});

test('cached SQLite vectors track edits, deletes, same-input replacement and database isolation', async t => {
  const { iterateSqliteEmbeddings, warmSqliteVectors } = await import('../../src/bigbrain/db.js');
  const make = async vector => {
    const fixture = await createFixture('bigbrain-vector-cache-');
    t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
    const config = await loadConfig({ configPath: fixture.configPath });
    await writeMarkdown(fixture.brainHome, 'people/alice.md', '# Alice\nShared text');
    await syncBrain({ config, apiKey: 'fixture', embedder: async inputs => inputs.map(() => vector) });
    return config;
  };
  const a = await make([1, 0]);
  const b = await make([0, 1]);
  const first = async config => {
    const db = await openDatabase(config, { readOnly: true });
    try {
      return [...iterateSqliteEmbeddings(db, config.openaiEmbeddingModel)][0]?.vector;
    } finally { db.close(); }
  };
  await warmSqliteVectors(a, new AbortController().signal);
  const original = await first(a);
  assert.deepEqual([...original], [1, 0]);
  assert.equal(await first(a), original);
  assert.deepEqual([...await first(b)], [0, 1]);
  assert.deepEqual([...await first(a)], [1, 0]);
  const writer = await openDatabase(a);
  try {
    writer.raw.exec("UPDATE embeddings SET embedding_json='[0,-1]'");
    assert.deepEqual([...await first(a)], [0, -1]);
    writer.raw.exec("UPDATE pages SET content_hash='new'");
    assert.equal(await first(a), undefined);
    writer.raw.exec("UPDATE embeddings SET source_revision='new'");
    assert.deepEqual([...await first(a)], [0, -1]);
    writer.raw.exec('DELETE FROM embeddings');
    assert.equal(await first(a), undefined);
  } finally { writer.close(); }
});

test('SQLite plans each page by source ID even with the vector cache index', async t => {
  const fixture = await createFixture('bigbrain-index-plan-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const db = await openDatabase(await loadConfig({ configPath: fixture.configPath }));
  t.after(() => db.close());
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT embedding_kind, embedding_key,
    input_hash, payload_version, embedding_model, source_revision FROM embeddings
    WHERE source_type='page' AND embedding_kind IN ('full_document','overview','page_summary','section','timeline_entry')
    AND source_id=?`).all('people/alice');
  assert.ok(plan.some(row => row.detail.includes('source_id=?')), JSON.stringify(plan));
});
