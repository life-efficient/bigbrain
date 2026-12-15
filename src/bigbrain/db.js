import fs from 'node:fs/promises';
import { withDatabaseTransaction } from './database-transaction.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { ensureDefaultRoles, ensureDefaultRolesSync } from './roles.js';
import { commitMessageSchema, normalizeSourceType, provenanceSchema } from './source-taxonomy.js';
import { latestTimelineDate } from './timeline.js';

export const BIGBRAIN_STORAGE_SCHEMA_VERSION = 2;

export const PAGE_EMBEDDING_SOURCE_TYPE = 'page';
export const FULL_DOCUMENT_EMBEDDING_KIND = 'full_document';
export const FULL_DOCUMENT_EMBEDDING_KEY = 'full';
export const FULL_DOCUMENT_EMBEDDING_PAYLOAD_VERSION = 1;
export const LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND = 'compiled_truth_chunk';
export const LEGACY_COMPILED_TRUTH_EMBEDDING_PAYLOAD_VERSION = 1;

// Hosted MCP requests open the database in several authorization, tool, and
// audit paths. Reusing the pool prevents each request from opening a new set
// of connections and rerunning the schema DDL concurrently.
const postgresPoolEntries = new Map();

export async function openDatabase(config, { readOnly = false } = {}) {
  if (config.storageBackend === 'postgres') return openPostgresDatabase(config);
  if (readOnly) {
    const db = new DatabaseSync(config.sqlitePath, { readOnly: true, timeout: 15_000 });
    return { backend: 'sqlite', raw: db, close: () => db.close() };
  }
  await fs.mkdir(path.dirname(config.sqlitePath), { recursive: true });
  const db = new DatabaseSync(config.sqlitePath, { timeout: 15_000 });
  try {
    initializeSqliteSchema(db);
    return { backend: 'sqlite', raw: db, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function closePostgresPools() {
  const entries = [...postgresPoolEntries.values()];
  postgresPoolEntries.clear();
  await Promise.all(entries.map(async ({ pool, schemaPromise }) => {
    await Promise.allSettled([schemaPromise]);
    await pool.end();
  }));
}

export function initializeSqliteSchema(db) {
  const raw = unwrapSqlite(db);
  migrateLegacyOverlaySqlite(raw);
  raw.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL,
      type TEXT NOT NULL,
      page_kind TEXT NOT NULL DEFAULT 'canonical',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      frontmatter_json TEXT NOT NULL,
      compiled_truth TEXT NOT NULL,
      timeline TEXT NOT NULL,
      body_markdown TEXT NOT NULL,
      body_text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_indexed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_slug TEXT NOT NULL,
      to_slug TEXT NOT NULL,
      link_text TEXT NOT NULL,
      link_kind TEXT NOT NULL,
      is_resolved INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_slug TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT,
      source_url TEXT,
      source_note TEXT
    );
    CREATE TABLE IF NOT EXISTS page_provenance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_slug TEXT NOT NULL,
      event_id TEXT NOT NULL,
      origin_id TEXT,
      listener_id TEXT,
      source_type TEXT NOT NULL,
      source_label TEXT NOT NULL,
      source_message TEXT NOT NULL,
      source_icon TEXT,
      source_url TEXT,
      occurred_at TEXT,
      received_at TEXT NOT NULL,
      codex_execution_id TEXT,
      codex_thread_id TEXT,
      raw_ref TEXT,
      outcome TEXT NOT NULL,
      significance TEXT,
      commit_message TEXT NOT NULL DEFAULT 'Unknown mutation',
      created_at TEXT NOT NULL,
      UNIQUE (page_slug, event_id)
    );
    CREATE TABLE IF NOT EXISTS embeddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      embedding_kind TEXT NOT NULL,
      embedding_key TEXT NOT NULL,
      input_text TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      payload_version INTEGER NOT NULL,
      embedding_model TEXT NOT NULL,
      embedding_json TEXT NOT NULL,
      UNIQUE (source_type, source_id, embedding_kind, embedding_key)
    );
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_slug TEXT,
      activity_type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      details_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hosted_brain_git_state (
      brain_key TEXT PRIMARY KEY,
      brain_dir TEXT NOT NULL,
      canonical_remote TEXT,
      canonical_branch TEXT,
      canonical_head TEXT,
      runtime_branch TEXT,
      runtime_head TEXT,
      dirty INTEGER NOT NULL DEFAULT 0,
      ahead_count INTEGER,
      behind_count INTEGER,
      sync_status TEXT NOT NULL,
      health_status TEXT NOT NULL,
      needs_attention INTEGER NOT NULL DEFAULT 0,
      latest_error_code TEXT,
      latest_error_summary TEXT,
      checked_at TEXT NOT NULL,
      details_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT,
      request_id TEXT,
      actor_email TEXT,
      actor_type TEXT,
      actor_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      outcome TEXT,
      error_code TEXT,
      auth_mode TEXT,
      service_name TEXT,
      brain_id TEXT,
      brain_name TEXT,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_state (
      name TEXT PRIMARY KEY,
      last_run_at TEXT,
      last_success_at TEXT,
      last_status TEXT,
      cursor_json TEXT
    );
    CREATE TABLE IF NOT EXISTS health_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      page_slug TEXT,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      person_slug TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      role TEXT NOT NULL DEFAULT 'member',
      oauth_provider TEXT,
      oauth_subject TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS roles (
      role_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      builtin INTEGER NOT NULL DEFAULT 0,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS role_path_permissions (
      role_key TEXT NOT NULL,
      path_prefix TEXT NOT NULL,
      can_edit INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (role_key, path_prefix)
    );
    CREATE TABLE IF NOT EXISTS shared_groups (
      slug TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'internal',
      redirect_from_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_group_pages (
      group_slug TEXT NOT NULL,
      page_slug TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      label TEXT,
      public_summary TEXT,
      raw_files_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (group_slug, page_slug)
    );
    CREATE TABLE IF NOT EXISTS overlay_records (
      owner_key TEXT NOT NULL,
      overlay_id TEXT NOT NULL,
      record_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      data_json TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_key, overlay_id, record_type, scope_key)
    );
    CREATE INDEX IF NOT EXISTS overlay_records_owner_overlay_updated_at_idx
      ON overlay_records (owner_key, overlay_id, updated_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
      slug UNINDEXED,
      title,
      summary,
      compiled_truth,
      timeline,
      body_text
    );
  `);
  ensureSqliteSharedGroupColumns(raw);
  ensureSqlitePageKindColumn(raw);
  ensureSqlitePageProvenanceColumns(raw);
  ensureSqliteEmbeddingSchema(raw);
  ensureSqlitePageIndexes(raw);
  ensureSqliteAuditColumns(raw);
  ensureDefaultRolesSync(raw);
}

// Upgrade existing installations without rebuilding private workflow records.
function migrateLegacyOverlaySqlite(raw) {
  // Acquire the writer lock before inspecting the schema so two startup
  // processes cannot both observe and attempt the same legacy rename.
  raw.exec('BEGIN IMMEDIATE');
  try {
    const legacy = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'playbook_records'").get();
    const current = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'overlay_records'").get();
    if (legacy && !current) {
      raw.exec(`ALTER TABLE playbook_records RENAME TO overlay_records;
        ALTER TABLE overlay_records RENAME COLUMN playbook_id TO overlay_id;
        UPDATE overlay_records SET scope_key = 'overlay' WHERE scope_key = 'playbook';`);
    }
    raw.exec('COMMIT');
  } catch (error) {
    raw.exec('ROLLBACK');
    throw error;
  }
}

export async function initializePostgresSchema(db) {
  const pg = unwrapPostgres(db);
  await pg.query('CREATE EXTENSION IF NOT EXISTS vector');
  await pg.query(`DO $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('bigbrain-overlay-records-migration'));
    IF to_regclass('playbook_records') IS NOT NULL AND to_regclass('overlay_records') IS NULL THEN
      ALTER TABLE playbook_records RENAME TO overlay_records;
      ALTER TABLE overlay_records RENAME COLUMN playbook_id TO overlay_id;
      UPDATE overlay_records SET scope_key = 'overlay' WHERE scope_key = 'playbook';
    END IF;
  END $$`);
  await pg.query(`
    CREATE TABLE IF NOT EXISTS pages (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL,
      type TEXT NOT NULL,
      page_kind TEXT NOT NULL DEFAULT 'canonical',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      frontmatter_json JSONB NOT NULL,
      compiled_truth TEXT NOT NULL,
      timeline TEXT NOT NULL,
      body_markdown TEXT NOT NULL,
      body_text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      last_indexed_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links (
      id BIGSERIAL PRIMARY KEY,
      from_slug TEXT NOT NULL,
      to_slug TEXT NOT NULL,
      link_text TEXT NOT NULL,
      link_kind TEXT NOT NULL,
      is_resolved BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS sources (
      id BIGSERIAL PRIMARY KEY,
      page_slug TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT,
      source_url TEXT,
      source_note TEXT
    );
    CREATE TABLE IF NOT EXISTS page_provenance (
      id BIGSERIAL PRIMARY KEY,
      page_slug TEXT NOT NULL,
      event_id TEXT NOT NULL,
      origin_id TEXT,
      listener_id TEXT,
      source_type TEXT NOT NULL,
      source_label TEXT NOT NULL,
      source_message TEXT NOT NULL,
      source_icon TEXT,
      source_url TEXT,
      occurred_at TIMESTAMPTZ,
      received_at TIMESTAMPTZ NOT NULL,
      codex_execution_id TEXT,
      codex_thread_id TEXT,
      raw_ref TEXT,
      outcome TEXT NOT NULL,
      significance TEXT,
      commit_message TEXT NOT NULL DEFAULT 'Unknown mutation',
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE (page_slug, event_id)
    );
    CREATE TABLE IF NOT EXISTS embeddings (
      id BIGSERIAL PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      embedding_kind TEXT NOT NULL,
      embedding_key TEXT NOT NULL,
      input_text TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      payload_version INTEGER NOT NULL,
      embedding_model TEXT NOT NULL,
      embedding vector,
      embedding_json JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_log (
      id BIGSERIAL PRIMARY KEY,
      page_slug TEXT,
      activity_type TEXT NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL,
      details_json JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_state (
      name TEXT PRIMARY KEY,
      last_run_at TIMESTAMPTZ,
      last_success_at TIMESTAMPTZ,
      last_status TEXT,
      cursor_json JSONB
    );
    CREATE TABLE IF NOT EXISTS health_findings (
      id BIGSERIAL PRIMARY KEY,
      finding_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      page_slug TEXT,
      details_json JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_json JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_states (
      state_hash TEXT PRIMARY KEY,
      state_json JSONB NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash TEXT PRIMARY KEY,
      code_json JSONB NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      token_json JSONB NOT NULL,
      email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS mcp_audit_log (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT,
      request_id TEXT,
      actor_email TEXT,
      actor_type TEXT,
      actor_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      outcome TEXT,
      error_code TEXT,
      auth_mode TEXT,
      service_name TEXT,
      brain_id TEXT,
      brain_name TEXT,
      details_json JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hosted_brain_git_state (
      brain_key TEXT PRIMARY KEY,
      brain_dir TEXT NOT NULL,
      canonical_remote TEXT,
      canonical_branch TEXT,
      canonical_head TEXT,
      runtime_branch TEXT,
      runtime_head TEXT,
      dirty BOOLEAN NOT NULL DEFAULT false,
      ahead_count INTEGER,
      behind_count INTEGER,
      sync_status TEXT NOT NULL,
      health_status TEXT NOT NULL,
      needs_attention BOOLEAN NOT NULL DEFAULT false,
      latest_error_code TEXT,
      latest_error_summary TEXT,
      checked_at TIMESTAMPTZ NOT NULL,
      details_json JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS members (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      person_slug TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      role TEXT NOT NULL DEFAULT 'member',
      oauth_provider TEXT,
      oauth_subject TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS roles (
      role_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      builtin BOOLEAN NOT NULL DEFAULT false,
      permissions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS role_path_permissions (
      role_key TEXT NOT NULL REFERENCES roles(role_key) ON DELETE CASCADE,
      path_prefix TEXT NOT NULL,
      can_edit BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (role_key, path_prefix)
    );
    CREATE TABLE IF NOT EXISTS shared_groups (
      slug TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'internal',
      redirect_from_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_group_pages (
      group_slug TEXT NOT NULL REFERENCES shared_groups(slug) ON DELETE CASCADE,
      page_slug TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      label TEXT,
      public_summary TEXT,
      raw_files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      PRIMARY KEY (group_slug, page_slug)
    );
    CREATE TABLE IF NOT EXISTS overlay_records (
      owner_key TEXT NOT NULL,
      overlay_id TEXT NOT NULL,
      record_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      data_json JSONB NOT NULL,
      schema_version INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (owner_key, overlay_id, record_type, scope_key)
    );
    CREATE INDEX IF NOT EXISTS pages_slug_idx ON pages (slug);
    CREATE INDEX IF NOT EXISTS pages_type_slug_idx ON pages (type, slug);
    CREATE INDEX IF NOT EXISTS overlay_records_owner_overlay_updated_at_idx
      ON overlay_records (owner_key, overlay_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS page_provenance_page_slug_idx ON page_provenance (page_slug);
    CREATE INDEX IF NOT EXISTS page_provenance_received_at_idx ON page_provenance (received_at DESC);
    CREATE INDEX IF NOT EXISTS page_provenance_event_id_idx ON page_provenance (event_id);
    CREATE INDEX IF NOT EXISTS links_from_slug_idx ON links (from_slug);
    CREATE INDEX IF NOT EXISTS links_to_slug_idx ON links (to_slug);
    CREATE INDEX IF NOT EXISTS hosted_brain_git_state_checked_at_idx ON hosted_brain_git_state (checked_at DESC);
    CREATE INDEX IF NOT EXISTS mcp_audit_log_created_at_idx ON mcp_audit_log (created_at DESC);
    CREATE INDEX IF NOT EXISTS shared_group_pages_group_slug_idx ON shared_group_pages (group_slug, sort_order);
  `);
  await ensurePostgresSharedGroupColumns(db);
  await ensurePostgresEmbeddingSchema(db);
  await db.query("ALTER TABLE page_provenance ADD COLUMN IF NOT EXISTS commit_message TEXT NOT NULL DEFAULT 'Unknown mutation'");
  await db.query('ALTER TABLE page_provenance ADD COLUMN IF NOT EXISTS significance TEXT');
  await db.query("ALTER TABLE page_provenance ADD COLUMN IF NOT EXISTS source_message TEXT NOT NULL DEFAULT 'Unknown source message'");
  await db.query("UPDATE page_provenance SET source_message = source_label WHERE source_message = 'Unknown source message'");
  await ensurePostgresAuditColumns(db);
  await db.query("ALTER TABLE pages ADD COLUMN IF NOT EXISTS page_kind TEXT NOT NULL DEFAULT 'canonical'");
  await ensureDefaultRoles(db);
}

const AUDIT_COLUMNS = {
  event_id: 'TEXT', request_id: 'TEXT', actor_type: 'TEXT', actor_id: 'TEXT',
  resource_type: 'TEXT', resource_id: 'TEXT', outcome: 'TEXT', error_code: 'TEXT',
  auth_mode: 'TEXT', service_name: 'TEXT', brain_id: 'TEXT', brain_name: 'TEXT',
};

function ensureSqliteAuditColumns(raw) {
  const columns = new Set(raw.prepare('PRAGMA table_info(mcp_audit_log)').all().map((row) => row.name));
  for (const [name, type] of Object.entries(AUDIT_COLUMNS)) {
    if (!columns.has(name)) raw.exec(`ALTER TABLE mcp_audit_log ADD COLUMN ${name} ${type}`);
  }
  raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS mcp_audit_log_event_id_idx ON mcp_audit_log (event_id) WHERE event_id IS NOT NULL');
  raw.exec('CREATE INDEX IF NOT EXISTS mcp_audit_log_request_id_idx ON mcp_audit_log (request_id)');
}

async function ensurePostgresAuditColumns(db) {
  const definitions = Object.entries(AUDIT_COLUMNS).map(([name, type]) => `ADD COLUMN IF NOT EXISTS ${name} ${type}`).join(', ');
  await unwrapPostgres(db).query(`ALTER TABLE mcp_audit_log ${definitions}`);
  await unwrapPostgres(db).query('CREATE UNIQUE INDEX IF NOT EXISTS mcp_audit_log_event_id_idx ON mcp_audit_log (event_id) WHERE event_id IS NOT NULL');
  await unwrapPostgres(db).query('CREATE INDEX IF NOT EXISTS mcp_audit_log_request_id_idx ON mcp_audit_log (request_id)');
}

function ensureSqlitePageKindColumn(raw) {
  const columns = raw.prepare('PRAGMA table_info(pages)').all().map((row) => row.name);
  if (!columns.includes('page_kind')) raw.exec("ALTER TABLE pages ADD COLUMN page_kind TEXT NOT NULL DEFAULT 'canonical'");
}

function ensureSqlitePageProvenanceColumns(raw) {
  const columns = raw.prepare('PRAGMA table_info(page_provenance)').all().map((row) => row.name);
  if (!columns.includes('commit_message')) raw.exec("ALTER TABLE page_provenance ADD COLUMN commit_message TEXT NOT NULL DEFAULT 'Unknown mutation'");
  if (!columns.includes('significance')) raw.exec('ALTER TABLE page_provenance ADD COLUMN significance TEXT');
  if (!columns.includes('source_message')) {
    raw.exec("ALTER TABLE page_provenance ADD COLUMN source_message TEXT NOT NULL DEFAULT 'Unknown source message'");
    raw.exec("UPDATE page_provenance SET source_message = source_label WHERE source_message = 'Unknown source message'");
  }
}

function ensureSqlitePageIndexes(raw) {
  raw.exec('CREATE INDEX IF NOT EXISTS pages_type_slug_idx ON pages (type, slug)');
}

function ensureSqliteEmbeddingSchema(raw) {
  const columns = new Set(raw.prepare('PRAGMA table_info(embeddings)').all().map((row) => row.name));
  if (columns.has('source_type')) {
    raw.exec('CREATE INDEX IF NOT EXISTS embeddings_source_idx ON embeddings (source_type, source_id)');
    return;
  }

  const legacyRows = raw.prepare('SELECT * FROM embeddings ORDER BY id').all();
  raw.exec('BEGIN IMMEDIATE');
  try {
    raw.exec(`
      ALTER TABLE embeddings RENAME TO embeddings_legacy;
      CREATE TABLE embeddings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        embedding_kind TEXT NOT NULL,
        embedding_key TEXT NOT NULL,
        input_text TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        payload_version INTEGER NOT NULL,
        embedding_model TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        UNIQUE (source_type, source_id, embedding_kind, embedding_key)
      );
    `);
    const insert = raw.prepare(`
      INSERT INTO embeddings (
        id, source_type, source_id, embedding_kind, embedding_key,
        input_text, input_hash, payload_version, embedding_model, embedding_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of legacyRows) {
      insert.run(
        row.id,
        PAGE_EMBEDDING_SOURCE_TYPE,
        row.page_slug,
        LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND,
        row.chunk_id,
        row.chunk_text,
        sha256(row.chunk_text),
        LEGACY_COMPILED_TRUTH_EMBEDDING_PAYLOAD_VERSION,
        row.embedding_model,
        row.embedding_json,
      );
    }
    raw.exec(`
      DROP TABLE embeddings_legacy;
      CREATE INDEX embeddings_source_idx ON embeddings (source_type, source_id);
      COMMIT;
    `);
  } catch (error) {
    raw.exec('ROLLBACK');
    throw error;
  }
}

async function ensurePostgresEmbeddingSchema(db) {
  const pg = unwrapPostgres(db);
  const client = await pg.raw.connect();
  try {
    const result = await client.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'embeddings'
    `);
    const columns = new Set(result.rows.map((row) => row.column_name));
    if (!columns.has('source_type')) {
      await client.query('BEGIN');
      try {
        await client.query(`
          ALTER TABLE embeddings
            ADD COLUMN source_type TEXT,
            ADD COLUMN source_id TEXT,
            ADD COLUMN embedding_kind TEXT,
            ADD COLUMN embedding_key TEXT,
            ADD COLUMN input_text TEXT,
            ADD COLUMN input_hash TEXT,
            ADD COLUMN payload_version INTEGER
        `);
        await client.query(`
          UPDATE embeddings
          SET source_type = $1,
              source_id = page_slug,
              embedding_kind = $2,
              embedding_key = chunk_id,
              input_text = chunk_text,
              payload_version = $3
        `, [
          PAGE_EMBEDDING_SOURCE_TYPE,
          LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND,
          LEGACY_COMPILED_TRUTH_EMBEDDING_PAYLOAD_VERSION,
        ]);
        const rows = (await client.query('SELECT id, input_text FROM embeddings')).rows;
        for (const row of rows) {
          await client.query('UPDATE embeddings SET input_hash = $1 WHERE id = $2', [sha256(row.input_text), row.id]);
        }
        await client.query(`
          ALTER TABLE embeddings
            ALTER COLUMN source_type SET NOT NULL,
            ALTER COLUMN source_id SET NOT NULL,
            ALTER COLUMN embedding_kind SET NOT NULL,
            ALTER COLUMN embedding_key SET NOT NULL,
            ALTER COLUMN input_text SET NOT NULL,
            ALTER COLUMN input_hash SET NOT NULL,
            ALTER COLUMN payload_version SET NOT NULL
        `);
        await client.query('ALTER TABLE embeddings DROP CONSTRAINT IF EXISTS embeddings_page_slug_chunk_id_key');
        await client.query('DROP INDEX IF EXISTS embeddings_page_slug_idx');
        await client.query(`
          ALTER TABLE embeddings
            DROP COLUMN page_slug,
            DROP COLUMN chunk_id,
            DROP COLUMN chunk_text,
            DROP COLUMN content_hash
        `);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS embeddings_identity_idx ON embeddings (source_type, source_id, embedding_kind, embedding_key)');
    await client.query('CREATE INDEX IF NOT EXISTS embeddings_source_idx ON embeddings (source_type, source_id)');
  } finally {
    client.release();
  }
}

function ensureSqliteSharedGroupColumns(raw) {
  const columns = raw.prepare('PRAGMA table_info(shared_group_pages)').all().map((row) => row.name);
  if (!columns.includes('raw_files_json')) {
    raw.exec("ALTER TABLE shared_group_pages ADD COLUMN raw_files_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!columns.includes('public_summary')) {
    raw.exec('ALTER TABLE shared_group_pages ADD COLUMN public_summary TEXT');
  }
}

async function ensurePostgresSharedGroupColumns(db) {
  const pg = unwrapPostgres(db);
  await pg.query("ALTER TABLE shared_group_pages ADD COLUMN IF NOT EXISTS raw_files_json JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pg.query('ALTER TABLE shared_group_pages ADD COLUMN IF NOT EXISTS public_summary TEXT');
}

// One FTS scan per sync, rather than an unindexed slug scan for every unchanged page.
// Hash actual indexed text too, so parser upgrades and missing rows are repaired.
export async function snapshotSqliteSearchIndex(db) {
  if (db.backend !== 'sqlite') return null;
  const raw = unwrapSqlite(db);
  const hashes = new Map(raw.prepare('SELECT slug, content_hash FROM pages').all()
    .map((row) => [row.slug, row.content_hash]));
  const snapshot = new Map();
  const lastRow = raw.prepare('SELECT rowid FROM pages_fts ORDER BY rowid DESC LIMIT 1');
  lastRow.setReadBigInts(true);
  const end = lastRow.get()?.rowid;
  if (end === undefined) return snapshot;

  const batchSize = 16;
  const batch = raw.prepare(`
    SELECT rowid, slug, title, summary, compiled_truth, timeline, body_text FROM pages_fts
    WHERE rowid >= ? AND rowid <= ? ORDER BY rowid LIMIT ?
  `);
  batch.setReadBigInts(true);
  let nextRowid = -(2n ** 63n);
  while (nextRowid <= end) {
    // Finish each statement before yielding so no read cursor pins the WAL.
    const rows = batch.all(nextRowid, end, batchSize);
    for (const row of rows) {
      // Duplicate rows must take the normal repair path, including identical rows.
      snapshot.set(row.slug, snapshot.has(row.slug) ? null
        : searchIndexHash(hashes.get(row.slug), row.title, row.summary,
          row.compiled_truth, row.timeline, row.body_text));
    }
    if (rows.length < batchSize) break;
    nextRowid = rows.at(-1).rowid + 1n;
    await yieldToEventLoop();
  }
  return snapshot;
}

function searchIndexHash(...values) {
  return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export async function replacePageIndex(db, page, { searchIndexSnapshot = null } = {}) {
  if (db.backend === 'postgres') {
    const now = new Date().toISOString();
    const updatedAt = await resolvePageUpdatedAt(page, now);
    await db.query(`
      INSERT INTO pages (
        slug, path, type, page_kind, title, summary, frontmatter_json, compiled_truth, timeline,
        body_markdown, body_text, content_hash, updated_at, last_indexed_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT(slug) DO UPDATE SET
        path = EXCLUDED.path,
        type = EXCLUDED.type,
        page_kind = EXCLUDED.page_kind,
        title = EXCLUDED.title,
        summary = EXCLUDED.summary,
        frontmatter_json = EXCLUDED.frontmatter_json,
        compiled_truth = EXCLUDED.compiled_truth,
        timeline = EXCLUDED.timeline,
        body_markdown = EXCLUDED.body_markdown,
        body_text = EXCLUDED.body_text,
        content_hash = EXCLUDED.content_hash,
        updated_at = EXCLUDED.updated_at,
        last_indexed_at = EXCLUDED.last_indexed_at
    `, [
      page.slug,
      page.path,
      page.type,
      page.pageKind || 'canonical',
      page.title,
      page.summary,
      JSON.stringify(page.frontmatter),
      page.compiledTruth,
      page.timeline,
      page.bodyMarkdown,
      page.bodyText,
      page.contentHash,
      updatedAt,
      now,
    ]);
    return;
  }

  const raw = unwrapSqlite(db);
  const now = new Date().toISOString();
  const updatedAt = await resolvePageUpdatedAt(page, now);
  const fields = [
    page.path,
    page.type,
    page.pageKind || 'canonical',
    page.title,
    page.summary,
    JSON.stringify(page.frontmatter),
    page.compiledTruth,
    page.timeline,
    page.bodyMarkdown,
    page.bodyText,
    page.contentHash,
    updatedAt,
  ];
  // Avoid opening a write transaction for unchanged rows, including changes
  // to the autoincrement sequence caused by an upsert that does nothing.
  const unchanged = searchIndexSnapshot && raw.prepare(`
    SELECT 1 FROM pages WHERE slug = ? AND (
      path, type, page_kind, title, summary, frontmatter_json, compiled_truth,
      timeline, body_markdown, body_text, content_hash, updated_at
    ) IS (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).get(page.slug, ...fields);
  if (!unchanged) raw.prepare(`
    INSERT INTO pages (
      slug, path, type, page_kind, title, summary, frontmatter_json, compiled_truth, timeline,
      body_markdown, body_text, content_hash, updated_at, last_indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      path = excluded.path,
      type = excluded.type,
      page_kind = excluded.page_kind,
      title = excluded.title,
      summary = excluded.summary,
      frontmatter_json = excluded.frontmatter_json,
      compiled_truth = excluded.compiled_truth,
      timeline = excluded.timeline,
      body_markdown = excluded.body_markdown,
      body_text = excluded.body_text,
      content_hash = excluded.content_hash,
      updated_at = excluded.updated_at,
      last_indexed_at = excluded.last_indexed_at
  `).run(page.slug, ...fields, now);

  const searchHash = searchIndexHash(page.contentHash, page.title, page.summary, page.compiledTruth, page.timeline, page.bodyText);
  if (searchIndexSnapshot?.get(page.slug) === searchHash) return;
  raw.prepare('DELETE FROM pages_fts WHERE slug = ?').run(page.slug);
  raw.prepare('INSERT INTO pages_fts (slug, title, summary, compiled_truth, timeline, body_text) VALUES (?, ?, ?, ?, ?, ?)')
    .run(page.slug, page.title, page.summary, page.compiledTruth, page.timeline, page.bodyText);
}

async function resolvePageUpdatedAt(page, fallback) {
  if (page?.updatedAt) return page.updatedAt;
  const timelineDate = latestTimelineDate(page?.timeline_entries || page?.timeline);
  if (timelineDate) return timelineDate;
  if (page?.path) {
    try {
      const stats = await fs.stat(page.path);
      return stats.mtime.toISOString();
    } catch {
      // Fall through to the indexing timestamp only when the source file is unavailable.
    }
  }
  return fallback;
}


export function snapshotSqliteLinks(db) {
  if (db.backend !== 'sqlite') return null;
  const snapshot = new Map();
  const raw = unwrapSqlite(db);
  for (const row of raw.prepare('SELECT from_slug, to_slug, link_text, link_kind, is_resolved FROM links ORDER BY id').iterate()) {
    const links = snapshot.get(row.from_slug) ?? [];
    links.push([row.to_slug, row.link_text, row.link_kind, row.is_resolved]);
    snapshot.set(row.from_slug, links);
  }
  return snapshot;
}

export async function replaceLinksForPage(db, slug, links, knownSlugs, { linkSnapshot = null } = {}) {
  if (db.backend === 'postgres') {
    await db.query('DELETE FROM links WHERE from_slug = $1', [slug]);
    for (const link of links) {
      await db.query(
        'INSERT INTO links (from_slug, to_slug, link_text, link_kind, is_resolved) VALUES ($1,$2,$3,$4,$5)',
        [slug, link.toSlug, link.linkText, link.kind, knownSlugs.has(link.toSlug)],
      );
    }
    return;
  }
  const raw = unwrapSqlite(db);
  const expected = links.map((link) => [link.toSlug, link.linkText, link.kind, knownSlugs.has(link.toSlug) ? 1 : 0]);
  if (linkSnapshot && JSON.stringify(linkSnapshot.get(slug) ?? []) === JSON.stringify(expected)) return;
  raw.exec('SAVEPOINT replace_page_links');
  try {
    raw.prepare('DELETE FROM links WHERE from_slug = ?').run(slug);
    const insert = raw.prepare('INSERT INTO links (from_slug, to_slug, link_text, link_kind, is_resolved) VALUES (?, ?, ?, ?, ?)');
    for (const link of expected) insert.run(slug, ...link);
  } catch (error) {
    raw.exec('ROLLBACK TO replace_page_links');
    throw error;
  } finally {
    raw.exec('RELEASE replace_page_links');
  }
}

export async function upsertFullDocumentEmbeddingForPage(db, { pageSlug, inputText, model, vector }) {
  const inputHash = sha256(inputText);
  if (db.backend === 'postgres') {
    const client = await db.raw.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        INSERT INTO embeddings (
          source_type, source_id, embedding_kind, embedding_key, input_text,
          input_hash, payload_version, embedding_model, embedding, embedding_json
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10)
        ON CONFLICT (source_type, source_id, embedding_kind, embedding_key)
        DO UPDATE SET
          input_text = EXCLUDED.input_text,
          input_hash = EXCLUDED.input_hash,
          payload_version = EXCLUDED.payload_version,
          embedding_model = EXCLUDED.embedding_model,
          embedding = EXCLUDED.embedding,
          embedding_json = EXCLUDED.embedding_json
      `, [
        PAGE_EMBEDDING_SOURCE_TYPE,
        pageSlug,
        FULL_DOCUMENT_EMBEDDING_KIND,
        FULL_DOCUMENT_EMBEDDING_KEY,
        inputText,
        inputHash,
        FULL_DOCUMENT_EMBEDDING_PAYLOAD_VERSION,
        model,
        vectorLiteral(vector),
        JSON.stringify(vector),
      ]);
      await client.query(
        'DELETE FROM embeddings WHERE source_type = $1 AND source_id = $2 AND embedding_kind = $3 AND embedding_key <> $4',
        [PAGE_EMBEDDING_SOURCE_TYPE, pageSlug, FULL_DOCUMENT_EMBEDDING_KIND, FULL_DOCUMENT_EMBEDDING_KEY],
      );
      await client.query(
        'DELETE FROM embeddings WHERE source_type = $1 AND source_id = $2 AND embedding_kind = $3',
        [PAGE_EMBEDDING_SOURCE_TYPE, pageSlug, LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND],
      );
      await client.query('COMMIT');
      return;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  const raw = unwrapSqlite(db);
  raw.exec('BEGIN IMMEDIATE');
  try {
    raw.prepare(`
      INSERT INTO embeddings (
        source_type, source_id, embedding_kind, embedding_key, input_text,
        input_hash, payload_version, embedding_model, embedding_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_type, source_id, embedding_kind, embedding_key)
      DO UPDATE SET
        input_text = excluded.input_text,
        input_hash = excluded.input_hash,
        payload_version = excluded.payload_version,
        embedding_model = excluded.embedding_model,
        embedding_json = excluded.embedding_json
    `).run(
      PAGE_EMBEDDING_SOURCE_TYPE,
      pageSlug,
      FULL_DOCUMENT_EMBEDDING_KIND,
      FULL_DOCUMENT_EMBEDDING_KEY,
      inputText,
      inputHash,
      FULL_DOCUMENT_EMBEDDING_PAYLOAD_VERSION,
      model,
      JSON.stringify(vector),
    );
    raw.prepare('DELETE FROM embeddings WHERE source_type = ? AND source_id = ? AND embedding_kind = ? AND embedding_key <> ?').run(
      PAGE_EMBEDDING_SOURCE_TYPE,
      pageSlug,
      FULL_DOCUMENT_EMBEDDING_KIND,
      FULL_DOCUMENT_EMBEDDING_KEY,
    );
    raw.prepare('DELETE FROM embeddings WHERE source_type = ? AND source_id = ? AND embedding_kind = ?').run(
      PAGE_EMBEDDING_SOURCE_TYPE,
      pageSlug,
      LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND,
    );
    raw.exec('COMMIT');
  } catch (error) {
    raw.exec('ROLLBACK');
    throw error;
  }
}

export async function getEmbeddingRecords(db, { sourceType, sourceId, embeddingKind }) {
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT embedding_key, input_hash, payload_version, embedding_model
      FROM embeddings
      WHERE source_type = $1 AND source_id = $2 AND embedding_kind = $3
      ORDER BY embedding_key
    `, [sourceType, sourceId, embeddingKind])).rows;
  }
  return unwrapSqlite(db).prepare(`
    SELECT embedding_key, input_hash, payload_version, embedding_model
    FROM embeddings
    WHERE source_type = ? AND source_id = ? AND embedding_kind = ?
    ORDER BY embedding_key
  `).all(sourceType, sourceId, embeddingKind);
}

export async function listPageSlugs(db) {
  if (db.backend === 'postgres') {
    return (await db.query('SELECT slug FROM pages ORDER BY slug')).rows.map((row) => row.slug);
  }
  return unwrapSqlite(db).prepare('SELECT slug FROM pages ORDER BY slug').all().map((row) => row.slug);
}

export async function deletePageIndex(db, slug) {
  if (db.backend === 'postgres') {
    await db.query('DELETE FROM embeddings WHERE source_type = $1 AND source_id = $2', [PAGE_EMBEDDING_SOURCE_TYPE, slug]);
    await db.query('DELETE FROM links WHERE from_slug = $1 OR to_slug = $1', [slug]);
    await db.query('DELETE FROM sources WHERE page_slug = $1', [slug]);
    await db.query('DELETE FROM activity_log WHERE page_slug = $1', [slug]);
    await db.query('DELETE FROM health_findings WHERE page_slug = $1', [slug]);
    await db.query('DELETE FROM pages WHERE slug = $1', [slug]);
    return;
  }
  const raw = unwrapSqlite(db);
  raw.prepare('DELETE FROM embeddings WHERE source_type = ? AND source_id = ?').run(PAGE_EMBEDDING_SOURCE_TYPE, slug);
  raw.prepare('DELETE FROM links WHERE from_slug = ? OR to_slug = ?').run(slug, slug);
  raw.prepare('DELETE FROM sources WHERE page_slug = ?').run(slug);
  raw.prepare('DELETE FROM activity_log WHERE page_slug = ?').run(slug);
  raw.prepare('DELETE FROM health_findings WHERE page_slug = ?').run(slug);
  raw.prepare('DELETE FROM pages_fts WHERE slug = ?').run(slug);
  raw.prepare('DELETE FROM pages WHERE slug = ?').run(slug);
}

export async function listPages(db, { type = null, includeTimeline = false } = {}) {
  const columns = includeTimeline
    ? 'slug, title, type, summary, updated_at, timeline'
    : 'slug, title, type, summary, updated_at';
  if (db.backend === 'postgres') {
    const result = type
      ? await db.query(`SELECT ${columns} FROM pages WHERE type = $1 ORDER BY slug`, [type])
      : await db.query(`SELECT ${columns} FROM pages ORDER BY slug`);
    return result.rows.map(normalizeTimestampRow);
  }
  const raw = unwrapSqlite(db);
  if (type) return raw.prepare(`SELECT ${columns} FROM pages WHERE type = ? ORDER BY slug`).all(type);
  return raw.prepare(`SELECT ${columns} FROM pages ORDER BY slug`).all();
}

export async function upsertPageProvenance(db, provenance) {
  const value = normalizeProvenance(provenance);
  if (db.backend === 'postgres') {
    await db.query(`
      INSERT INTO page_provenance (
        page_slug, event_id, origin_id, listener_id, source_type, source_label, source_message, source_icon,
        source_url, occurred_at, received_at, codex_execution_id, codex_thread_id, raw_ref, outcome, significance, commit_message, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (page_slug, event_id) DO UPDATE SET
        origin_id = EXCLUDED.origin_id,
        listener_id = EXCLUDED.listener_id,
        source_type = EXCLUDED.source_type,
        source_label = EXCLUDED.source_label,
        source_message = EXCLUDED.source_message,
        source_icon = EXCLUDED.source_icon,
        source_url = EXCLUDED.source_url,
        occurred_at = EXCLUDED.occurred_at,
        received_at = EXCLUDED.received_at,
        codex_execution_id = EXCLUDED.codex_execution_id,
        codex_thread_id = EXCLUDED.codex_thread_id,
        raw_ref = EXCLUDED.raw_ref,
        outcome = EXCLUDED.outcome,
        significance = EXCLUDED.significance,
        commit_message = EXCLUDED.commit_message
    `, provenanceParams(value));
    return value;
  }
  unwrapSqlite(db).prepare(`
      INSERT INTO page_provenance (
      page_slug, event_id, origin_id, listener_id, source_type, source_label, source_message, source_icon,
      source_url, occurred_at, received_at, codex_execution_id, codex_thread_id, raw_ref, outcome, significance, commit_message, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(page_slug, event_id) DO UPDATE SET
      origin_id = excluded.origin_id,
      listener_id = excluded.listener_id,
      source_type = excluded.source_type,
      source_label = excluded.source_label,
      source_message = excluded.source_message,
      source_icon = excluded.source_icon,
      source_url = excluded.source_url,
      occurred_at = excluded.occurred_at,
      received_at = excluded.received_at,
      codex_execution_id = excluded.codex_execution_id,
      codex_thread_id = excluded.codex_thread_id,
      raw_ref = excluded.raw_ref,
      outcome = excluded.outcome,
      significance = excluded.significance,
      commit_message = excluded.commit_message
  `).run(...provenanceParams(value));
  return value;
}

export async function listPageProvenance(db, { pageSlugs = null, eventId = null, limit = 100 } = {}) {
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 100, 1000));
  if (db.backend === 'postgres') {
    const filters = [];
    const params = [];
    if (Array.isArray(pageSlugs)) { params.push(pageSlugs); filters.push(`page_slug = ANY($${params.length}::text[])`); }
    if (eventId) { params.push(eventId); filters.push(`event_id = $${params.length}`); }
    params.push(boundedLimit);
    const result = await db.query(`SELECT id, page_slug, event_id, origin_id, listener_id, source_type, source_label, source_message, source_icon, source_url, occurred_at, received_at, codex_execution_id, codex_thread_id, raw_ref, outcome, significance, commit_message, created_at FROM page_provenance ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''} ORDER BY received_at DESC, id DESC LIMIT $${params.length}`, params);
    return result.rows.map(normalizeProvenanceRow);
  }
  const clauses = [];
  const params = [];
  if (Array.isArray(pageSlugs)) {
    if (!pageSlugs.length) return [];
    clauses.push(`page_slug IN (${pageSlugs.map(() => '?').join(',')})`);
    params.push(...pageSlugs);
  }
  if (eventId) { clauses.push('event_id = ?'); params.push(eventId); }
  params.push(boundedLimit);
  return unwrapSqlite(db).prepare(`SELECT id, page_slug, event_id, origin_id, listener_id, source_type, source_label, source_message, source_icon, source_url, occurred_at, received_at, codex_execution_id, codex_thread_id, raw_ref, outcome, significance, commit_message, created_at FROM page_provenance ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY received_at DESC, id DESC LIMIT ?`).all(...params);
}

export async function latestPageProvenanceSources(db) {
  const columns = 'page_slug, source_type, source_label, source_message, received_at';
  if (db.backend === 'postgres') {
    const result = await db.query(`SELECT DISTINCT ON (page_slug) ${columns}
      FROM page_provenance ORDER BY page_slug, received_at DESC, id DESC`);
    return result.rows;
  }
  return unwrapSqlite(db).prepare(`SELECT ${columns} FROM (
    SELECT ${columns}, ROW_NUMBER() OVER (
      PARTITION BY page_slug ORDER BY received_at DESC, id DESC
    ) AS recency_rank FROM page_provenance
  ) WHERE recency_rank = 1`).all();
}

function normalizeProvenance(value) {
  if (!value || typeof value !== 'object') throw new Error('Provenance must be an object.');
  const pageSlug = String(value.page_slug || value.path || '').trim().replace(/\.md$/i, '');
  const eventId = String(value.event_id || '').trim();
  if (!pageSlug) throw new Error('Provenance requires page_slug or path.');
  if (!eventId) throw new Error('Provenance requires event_id.');
  const normalized = {
    page_slug: pageSlug,
    event_id: eventId,
    origin_id: value.origin_id || null,
    listener_id: value.listener_id || null,
    source_type: normalizeSourceType(value.source_type),
    source_label: value.source || value.source_label || value.listener_id || 'Inbound event',
    source_message: value.source_message || value.source || value.source_label || 'Source message unavailable',
    source_icon: value.source_icon || null,
    source_url: value.source_endpoint || value.source_url || null,
    occurred_at: value.occurred_at || null,
    received_at: value.received_at || new Date().toISOString(),
    codex_execution_id: value.codex_execution_id || null,
    codex_thread_id: value.codex_thread_id || value.thread_id || null,
    raw_ref: value.raw_ref || null,
    outcome: value.outcome || 'filed',
    significance: value.significance || null,
    commit_message: value.commit_message,
    created_at: value.created_at || new Date().toISOString(),
  };
  const {
    commit_message: commitMessage,
    page_slug: _pageSlug,
    created_at: createdAt,
    ...provenanceValue
  } = normalized;
  const parsed = provenanceSchema.parse(provenanceValue);
  commitMessageSchema.parse(commitMessage);
  return { ...parsed, commit_message: commitMessage, page_slug: pageSlug, created_at: createdAt };
}

function provenanceParams(value) {
  return [value.page_slug, value.event_id, value.origin_id, value.listener_id, value.source_type, value.source_label, value.source_message, value.source_icon, value.source_url, value.occurred_at, value.received_at, value.codex_execution_id, value.codex_thread_id, value.raw_ref, value.outcome, value.significance, value.commit_message, value.created_at];
}

function normalizeProvenanceRow(row) {
  return row ? { ...row, occurred_at: normalizeTimestamp(row.occurred_at), received_at: normalizeTimestamp(row.received_at), created_at: normalizeTimestamp(row.created_at) } : row;
}

export async function getPageRecord(db, slug) {
  if (db.backend === 'postgres') {
    return normalizePageRecord((await db.query('SELECT * FROM pages WHERE slug = $1', [slug])).rows[0]);
  }
  return unwrapSqlite(db).prepare('SELECT * FROM pages WHERE slug = ?').get(slug);
}

export async function getPagesBySlugs(db, slugs) {
  if (slugs.length === 0) return [];
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT slug, title, type, page_kind, summary, compiled_truth, frontmatter_json, updated_at, timeline
      FROM pages
      WHERE slug = ANY($1::text[])
    `, [slugs])).rows;
  }
  const placeholders = slugs.map(() => '?').join(', ');
  return unwrapSqlite(db).prepare(`
    SELECT slug, title, type, page_kind, summary, compiled_truth, frontmatter_json, updated_at, timeline
    FROM pages
    WHERE slug IN (${placeholders})
  `).all(...slugs);
}

export async function listPageAliasRecords(db) {
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT slug, frontmatter_json
      FROM pages
      WHERE jsonb_typeof(frontmatter_json->'aliases') IN ('string', 'array')
    `)).rows;
  }
  return unwrapSqlite(db).prepare(`
    SELECT slug, frontmatter_json
    FROM pages
    WHERE json_type(CASE WHEN json_valid(frontmatter_json) THEN frontmatter_json END, '$.aliases')
      IN ('text', 'array')
  `).all();
}

export async function getPageContentRecordsBySlugs(db, slugs) {
  if (slugs.length === 0) return [];
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT slug, title, body_markdown
      FROM pages
      WHERE slug = ANY($1::text[])
    `, [slugs])).rows;
  }
  const placeholders = slugs.map(() => '?').join(', ');
  return unwrapSqlite(db).prepare(`
    SELECT slug, title, body_markdown
    FROM pages
    WHERE slug IN (${placeholders})
  `).all(...slugs);
}

export async function getOutgoingLinks(db, slug) {
  if (db.backend === 'postgres') {
    return (await db.query('SELECT to_slug, link_text, link_kind, is_resolved FROM links WHERE from_slug = $1 ORDER BY to_slug', [slug]))
      .rows.map((row) => ({ ...row, is_resolved: row.is_resolved ? 1 : 0 }));
  }
  return unwrapSqlite(db).prepare('SELECT to_slug, link_text, link_kind, is_resolved FROM links WHERE from_slug = ? ORDER BY to_slug').all(slug);
}

export async function getBacklinks(db, slug) {
  if (db.backend === 'postgres') {
    return (await db.query('SELECT from_slug, link_text, link_kind FROM links WHERE to_slug = $1 ORDER BY from_slug', [slug])).rows;
  }
  return unwrapSqlite(db).prepare('SELECT from_slug, link_text, link_kind FROM links WHERE to_slug = ? ORDER BY from_slug').all(slug);
}

export async function listSharedGroups(db) {
  if (db.backend === 'postgres') {
    const groups = (await db.query(`
      SELECT slug, title, description, visibility, redirect_from_json, created_at, updated_at
      FROM shared_groups
      ORDER BY slug
    `)).rows.map(normalizeSharedGroupRow);
    return Promise.all(groups.map(async (group) => ({
      ...group,
      pages: await listSharedGroupPages(db, group.slug),
    })));
  }
  const rows = unwrapSqlite(db).prepare(`
    SELECT slug, title, description, visibility, redirect_from_json, created_at, updated_at
    FROM shared_groups
    ORDER BY slug
  `).all().map(normalizeSharedGroupRow);
  return Promise.all(rows.map(async (group) => ({
    ...group,
    pages: await listSharedGroupPages(db, group.slug),
  })));
}

export async function getSharedGroup(db, slug, { includePages = true, resolveRedirect = false } = {}) {
  const normalized = normalizeSharedGroupSlug(slug);
  if (!normalized) {
    if (!resolveRedirect) return null;
    const redirectOnly = await findSharedGroupRedirect(db, slug);
    if (!redirectOnly) return null;
    return includePages ? { ...redirectOnly, pages: await listSharedGroupPages(db, redirectOnly.slug) } : redirectOnly;
  }
  const row = await getSharedGroupRow(db, normalized);
  if (row) {
    const group = normalizeSharedGroupRow(row);
    return includePages ? { ...group, pages: await listSharedGroupPages(db, group.slug) } : group;
  }
  if (!resolveRedirect) return null;
  const redirect = await findSharedGroupRedirect(db, normalized);
  if (!redirect) return null;
  return includePages ? { ...redirect, pages: await listSharedGroupPages(db, redirect.slug) } : redirect;
}

export async function upsertSharedGroup(db, input) {
  const slug = normalizeSharedGroupSlug(input?.slug);
  if (!slug) throw new Error('Shared group slug is required and must be a simple URL slug.');
  const title = String(input?.title || '').trim();
  if (!title) throw new Error('Shared group title is required.');
  const description = String(input?.description || '').trim();
  const visibility = normalizeSharedGroupVisibility(input?.visibility);
  const pages = normalizeSharedGroupPages(input?.pages || input?.page_slugs || []);
  if (!pages.length) throw new Error('Shared group requires at least one page.');
  return withDatabaseTransaction(db, (tx) => replaceSharedGroup(tx, { slug, title, description, visibility, pages, input }));
}

async function replaceSharedGroup(db, { slug, title, description, visibility, pages, input }) {
  if (db.backend === 'postgres') {
    // Serialize redirect merging even when the group does not yet exist.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [slug]);
  }
  await assertSharedGroupPagesExist(db, pages.map((page) => page.page_slug));
  const existing = await getSharedGroup(db, slug, { includePages: false });
  const now = new Date().toISOString();
  const redirectFrom = mergeRedirects(existing?.redirect_from, input?.redirect_from);

  if (db.backend === 'postgres') {
    await db.query(`
      INSERT INTO shared_groups (slug, title, description, visibility, redirect_from_json, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(slug) DO UPDATE SET
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        visibility = EXCLUDED.visibility,
        redirect_from_json = EXCLUDED.redirect_from_json,
        updated_at = EXCLUDED.updated_at
    `, [slug, title, description, visibility, JSON.stringify(redirectFrom), existing?.created_at || now, now]);
    await db.query('DELETE FROM shared_group_pages WHERE group_slug = $1', [slug]);
    for (const page of pages) {
      await db.query(`
        INSERT INTO shared_group_pages (group_slug, page_slug, sort_order, label, public_summary, raw_files_json)
        VALUES ($1,$2,$3,$4,$5,$6)
      `, [slug, page.page_slug, page.sort_order, page.label || null, page.public_summary || null, JSON.stringify(page.raw_files || [])]);
    }
    return getSharedGroup(db, slug);
  }

  const raw = unwrapSqlite(db);
  raw.prepare(`
    INSERT INTO shared_groups (slug, title, description, visibility, redirect_from_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      visibility = excluded.visibility,
      redirect_from_json = excluded.redirect_from_json,
      updated_at = excluded.updated_at
  `).run(slug, title, description, visibility, JSON.stringify(redirectFrom), existing?.created_at || now, now);
  raw.prepare('DELETE FROM shared_group_pages WHERE group_slug = ?').run(slug);
  const insert = raw.prepare('INSERT INTO shared_group_pages (group_slug, page_slug, sort_order, label, public_summary, raw_files_json) VALUES (?, ?, ?, ?, ?, ?)');
  for (const page of pages) insert.run(slug, page.page_slug, page.sort_order, page.label || null, page.public_summary || null, JSON.stringify(page.raw_files || []));
  return getSharedGroup(db, slug);
}

export function normalizeSharedGroupSlug(value) {
  const slug = String(value || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!slug || slug === '.' || slug.includes('/') || slug.startsWith('.') || slug.endsWith('.md')) return '';
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/.test(slug)) return '';
  return slug;
}

function normalizeSharedGroupVisibility(value) {
  const visibility = String(value || 'internal').trim().toLowerCase();
  if (visibility === 'public' || visibility === 'internal') return visibility;
  throw new Error('Shared group visibility must be internal or public.');
}

async function getSharedGroupRow(db, slug) {
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT slug, title, description, visibility, redirect_from_json, created_at, updated_at
      FROM shared_groups
      WHERE slug = $1
    `, [slug])).rows[0] || null;
  }
  return unwrapSqlite(db).prepare(`
    SELECT slug, title, description, visibility, redirect_from_json, created_at, updated_at
    FROM shared_groups
    WHERE slug = ?
  `).get(slug) || null;
}

async function listSharedGroupPages(db, groupSlug) {
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT page_slug, sort_order, label, public_summary, raw_files_json
      FROM shared_group_pages
      WHERE group_slug = $1
      ORDER BY sort_order, page_slug
    `, [groupSlug])).rows.map(normalizeSharedGroupPageRow);
  }
  return unwrapSqlite(db).prepare(`
    SELECT page_slug, sort_order, label, public_summary, raw_files_json
    FROM shared_group_pages
    WHERE group_slug = ?
    ORDER BY sort_order, page_slug
  `).all(groupSlug).map(normalizeSharedGroupPageRow);
}

async function findSharedGroupRedirect(db, requestedSlug) {
  const wanted = normalizeSharedGroupRedirect(requestedSlug);
  if (!wanted) return null;
  const groups = await listSharedGroups(db);
  return groups.find((group) => group.redirect_from.includes(wanted)) || null;
}

function normalizeSharedGroupRow(row) {
  return {
    slug: row.slug,
    title: row.title,
    description: row.description || '',
    visibility: row.visibility || 'internal',
    redirect_from: parseJsonArray(row.redirect_from_json),
    created_at: normalizeTimestampValue(row.created_at),
    updated_at: normalizeTimestampValue(row.updated_at),
  };
}

function normalizeSharedGroupPageRow(row) {
  return {
    page_slug: row.page_slug,
    sort_order: Number(row.sort_order) || 0,
    label: row.label || null,
    public_summary: row.public_summary || null,
    raw_files: parseJsonArray(row.raw_files_json),
  };
}

function normalizeSharedGroupPages(input) {
  const values = Array.isArray(input) ? input : [];
  return values.map((entry, index) => {
    if (typeof entry === 'string') {
      return { page_slug: normalizePageSlug(entry), sort_order: index, label: null, public_summary: null, raw_files: [] };
    }
    return {
      page_slug: normalizePageSlug(entry?.page_slug || entry?.slug || entry?.path),
      sort_order: Number.isInteger(entry?.sort_order) ? entry.sort_order : index,
      label: String(entry?.label || '').trim() || null,
      public_summary: String(entry?.public_summary || '').trim() || null,
      raw_files: normalizeRawFileList(entry?.raw_files),
    };
  }).filter((entry) => entry.page_slug);
}

function normalizePageSlug(value) {
  return String(value || '').trim().replace(/^\/+/, '').replace(/\.md$/i, '');
}

function normalizeRawFileList(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map((item) => String(item || '').trim()).filter(Boolean))];
}

async function assertSharedGroupPagesExist(db, pageSlugs) {
  const unique = [...new Set(pageSlugs)];
  const records = await getPagesBySlugs(db, unique);
  const found = new Set(records.map((record) => record.slug));
  const missing = unique.filter((slug) => !found.has(slug));
  if (missing.length) throw new Error(`Shared group references unknown page(s): ${missing.join(', ')}`);
}

function mergeRedirects(existing = [], next = []) {
  const values = Array.isArray(next) ? next : [next];
  return [...new Set([...(existing || []), ...values]
    .map((value) => normalizeSharedGroupRedirect(value))
    .filter(Boolean))];
}

function normalizeSharedGroupRedirect(value) {
  const redirect = String(value || '').trim().replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.md$/i, '');
  if (!redirect || redirect === '.' || redirect.startsWith('.') || redirect.startsWith('../') || path.posix.isAbsolute(redirect)) return '';
  const normalized = path.posix.normalize(redirect);
  if (normalized === '.' || normalized.startsWith('../') || normalized.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) return '';
  return normalized;
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.map(String);
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function normalizeTimestampValue(value) {
  return value instanceof Date ? value.toISOString() : String(value || '');
}

export async function lexicalSearch(db, query, limit = 10) {
  if (!query.trim()) return [];
  if (db.backend === 'postgres') {
    const result = await db.query(`
      WITH search AS (
        SELECT websearch_to_tsquery('simple', $1) AS q
      )
      SELECT p.slug, p.title, p.type, p.page_kind, p.summary, p.frontmatter_json, p.updated_at,
             ts_headline('simple', p.compiled_truth, search.q, 'StartSel=[, StopSel=], MaxWords=20, MinWords=5') AS snippet,
             ts_rank_cd(
               to_tsvector('simple', p.title || ' ' || p.summary || ' ' || p.compiled_truth || ' ' || p.timeline || ' ' || p.body_text),
               search.q
             ) AS lexical_score
      FROM pages p, search
      WHERE to_tsvector('simple', p.title || ' ' || p.summary || ' ' || p.compiled_truth || ' ' || p.timeline || ' ' || p.body_text) @@ search.q
      ORDER BY lexical_score DESC, p.slug
      LIMIT $2
    `, [query, limit]);
    return result.rows;
  }
  return unwrapSqlite(db).prepare(`
    SELECT p.slug, p.title, p.type, p.page_kind, p.summary, p.frontmatter_json, p.updated_at,
           snippet(pages_fts, 3, '[', ']', ' … ', 10) AS snippet,
           bm25(pages_fts) AS lexical_score
    FROM pages_fts
    JOIN pages p ON p.slug = pages_fts.slug
    WHERE pages_fts MATCH ?
    ORDER BY lexical_score
    LIMIT ?
  `).all(query, limit);
}

export async function semanticSearch(db, queryVector, limit = 10, { model = null } = {}) {
  if (db.backend !== 'postgres') return null;
  const result = await db.query(`
    SELECT e.source_id,
           e.embedding_key,
           e.input_text,
           e.embedding_model,
           p.slug,
           p.title,
           p.type,
           p.page_kind,
           p.summary,
           p.updated_at,
           1 - (e.embedding <=> $1::vector) AS semantic_score
    FROM embeddings e
    JOIN pages p ON p.slug = e.source_id
    WHERE e.source_type = $3
      AND ($4::text IS NULL OR e.embedding_model = $4)
      AND e.embedding IS NOT NULL
      AND (
        (e.embedding_kind = $5 AND e.embedding_key = $6 AND e.payload_version = $7)
        OR (
          e.embedding_kind = $8
          AND e.payload_version = $9
          AND NOT EXISTS (
            SELECT 1
            FROM embeddings replacement
            WHERE replacement.source_type = e.source_type
              AND replacement.source_id = e.source_id
              AND replacement.embedding_kind = $5
              AND replacement.embedding_key = $6
              AND replacement.payload_version = $7
              AND ($4::text IS NULL OR replacement.embedding_model = $4)
              AND replacement.embedding IS NOT NULL
          )
        )
      )
    ORDER BY e.embedding <=> $1::vector
    LIMIT $2
  `, [
    vectorLiteral(queryVector),
    limit,
    PAGE_EMBEDDING_SOURCE_TYPE,
    model,
    FULL_DOCUMENT_EMBEDDING_KIND,
    FULL_DOCUMENT_EMBEDDING_KEY,
    FULL_DOCUMENT_EMBEDDING_PAYLOAD_VERSION,
    LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND,
    LEGACY_COMPILED_TRUTH_EMBEDDING_PAYLOAD_VERSION,
  ]);
  return result.rows.map((row) => ({
    slug: row.source_id,
    title: row.title ?? row.source_id,
    type: row.type ?? null,
    page_kind: row.page_kind ?? 'canonical',
    summary: row.summary ?? '',
    updated_at: normalizeTimestampValue(row.updated_at),
    snippet: row.input_text.slice(0, 240),
    embedding_key: row.embedding_key,
    embedding_text: row.input_text,
    semantic_score: Number(row.semantic_score),
  }));
}

export async function hasSearchablePageEmbeddings(db, model) {
  const params = [
    PAGE_EMBEDDING_SOURCE_TYPE,
    model,
    FULL_DOCUMENT_EMBEDDING_KIND,
    FULL_DOCUMENT_EMBEDDING_KEY,
    FULL_DOCUMENT_EMBEDDING_PAYLOAD_VERSION,
    LEGACY_COMPILED_TRUTH_CHUNK_EMBEDDING_KIND,
    LEGACY_COMPILED_TRUTH_EMBEDDING_PAYLOAD_VERSION,
  ];
  if (db.backend === 'postgres') {
    const row = (await db.query(`
      SELECT EXISTS (
        SELECT 1
        FROM embeddings
        WHERE source_type = $1
          AND embedding_model = $2
          AND embedding IS NOT NULL
          AND (
            (embedding_kind = $3 AND embedding_key = $4 AND payload_version = $5)
            OR (embedding_kind = $6 AND payload_version = $7)
          )
      ) AS present
    `, params)).rows[0];
    return Boolean(row?.present);
  }
  return Boolean(unwrapSqlite(db).prepare(`
    SELECT 1
    FROM embeddings
    WHERE source_type = ?
      AND embedding_model = ?
      AND (
        (embedding_kind = ? AND embedding_key = ? AND payload_version = ?)
        OR (embedding_kind = ? AND payload_version = ?)
      )
    LIMIT 1
  `).get(...params));
}

export async function allEmbeddings(db) {
  if (db.backend === 'postgres') {
    const rows = (await db.query(`
      SELECT source_type, source_id, embedding_kind, embedding_key, input_text,
             input_hash, payload_version, embedding_model, embedding_json
      FROM embeddings
    `)).rows;
    return rows.map((row) => ({ ...row, embedding_json: JSON.stringify(row.embedding_json) }));
  }
  return unwrapSqlite(db).prepare(`
    SELECT source_type, source_id, embedding_kind, embedding_key, input_text,
           input_hash, payload_version, embedding_model, embedding_json
    FROM embeddings
  `).all();
}

export async function clearHealthFindings(db) {
  if (db.backend === 'postgres') {
    await db.query('DELETE FROM health_findings');
    return;
  }
  unwrapSqlite(db).prepare('DELETE FROM health_findings').run();
}

export async function insertHealthFinding(db, finding) {
  if (db.backend === 'postgres') {
    await db.query(`
      INSERT INTO health_findings (finding_type, severity, page_slug, details_json, created_at)
      VALUES ($1,$2,$3,$4,$5)
    `, [
      finding.findingType,
      finding.severity,
      finding.pageSlug ?? null,
      JSON.stringify(finding.details ?? {}),
      finding.createdAt ?? new Date().toISOString(),
    ]);
    return;
  }
  unwrapSqlite(db).prepare('INSERT INTO health_findings (finding_type, severity, page_slug, details_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(
      finding.findingType,
      finding.severity,
      finding.pageSlug ?? null,
      JSON.stringify(finding.details ?? {}),
      finding.createdAt ?? new Date().toISOString(),
    );
}

export async function listHealthFindings(db) {
  if (db.backend === 'postgres') {
    return (await db.query('SELECT finding_type, severity, page_slug, details_json, created_at FROM health_findings ORDER BY severity DESC, finding_type, page_slug'))
      .rows.map((row) => ({
        ...row,
        details_json: JSON.stringify(row.details_json ?? {}),
        created_at: normalizeTimestamp(row.created_at),
      }));
  }
  return unwrapSqlite(db).prepare('SELECT finding_type, severity, page_slug, details_json, created_at FROM health_findings ORDER BY severity DESC, finding_type, page_slug').all();
}

export async function upsertHostedBrainGitState(db, state) {
  const checkedAt = state.checkedAt || new Date().toISOString();
  const details = state.details || {};
  if (db.backend === 'postgres') {
    await db.query(`
      INSERT INTO hosted_brain_git_state (
        brain_key, brain_dir, canonical_remote, canonical_branch, canonical_head,
        runtime_branch, runtime_head, dirty, ahead_count, behind_count,
        sync_status, health_status, needs_attention, latest_error_code,
        latest_error_summary, checked_at, details_json
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT (brain_key) DO UPDATE SET
        brain_dir = EXCLUDED.brain_dir,
        canonical_remote = EXCLUDED.canonical_remote,
        canonical_branch = EXCLUDED.canonical_branch,
        canonical_head = EXCLUDED.canonical_head,
        runtime_branch = EXCLUDED.runtime_branch,
        runtime_head = EXCLUDED.runtime_head,
        dirty = EXCLUDED.dirty,
        ahead_count = EXCLUDED.ahead_count,
        behind_count = EXCLUDED.behind_count,
        sync_status = EXCLUDED.sync_status,
        health_status = EXCLUDED.health_status,
        needs_attention = EXCLUDED.needs_attention,
        latest_error_code = EXCLUDED.latest_error_code,
        latest_error_summary = EXCLUDED.latest_error_summary,
        checked_at = EXCLUDED.checked_at,
        details_json = EXCLUDED.details_json
    `, [
      state.brainKey,
      state.brainDir,
      state.canonicalRemote ?? null,
      state.canonicalBranch ?? null,
      state.canonicalHead ?? null,
      state.runtimeBranch ?? null,
      state.runtimeHead ?? null,
      Boolean(state.dirty),
      state.aheadCount ?? null,
      state.behindCount ?? null,
      state.syncStatus,
      state.healthStatus,
      Boolean(state.needsAttention),
      state.latestErrorCode ?? null,
      state.latestErrorSummary ?? null,
      checkedAt,
      JSON.stringify(details),
    ]);
    return;
  }
  unwrapSqlite(db).prepare(`
    INSERT INTO hosted_brain_git_state (
      brain_key, brain_dir, canonical_remote, canonical_branch, canonical_head,
      runtime_branch, runtime_head, dirty, ahead_count, behind_count,
      sync_status, health_status, needs_attention, latest_error_code,
      latest_error_summary, checked_at, details_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brain_key) DO UPDATE SET
      brain_dir = excluded.brain_dir,
      canonical_remote = excluded.canonical_remote,
      canonical_branch = excluded.canonical_branch,
      canonical_head = excluded.canonical_head,
      runtime_branch = excluded.runtime_branch,
      runtime_head = excluded.runtime_head,
      dirty = excluded.dirty,
      ahead_count = excluded.ahead_count,
      behind_count = excluded.behind_count,
      sync_status = excluded.sync_status,
      health_status = excluded.health_status,
      needs_attention = excluded.needs_attention,
      latest_error_code = excluded.latest_error_code,
      latest_error_summary = excluded.latest_error_summary,
      checked_at = excluded.checked_at,
      details_json = excluded.details_json
  `).run(
    state.brainKey,
    state.brainDir,
    state.canonicalRemote ?? null,
    state.canonicalBranch ?? null,
    state.canonicalHead ?? null,
    state.runtimeBranch ?? null,
    state.runtimeHead ?? null,
    Boolean(state.dirty) ? 1 : 0,
    state.aheadCount ?? null,
    state.behindCount ?? null,
    state.syncStatus,
    state.healthStatus,
    Boolean(state.needsAttention) ? 1 : 0,
    state.latestErrorCode ?? null,
    state.latestErrorSummary ?? null,
    checkedAt,
    JSON.stringify(details),
  );
}

export async function getHostedBrainGitState(db, brainKey) {
  if (db.backend === 'postgres') {
    const row = (await db.query('SELECT * FROM hosted_brain_git_state WHERE brain_key = $1', [brainKey])).rows[0];
    return normalizeHostedBrainGitState(row);
  }
  const row = unwrapSqlite(db).prepare('SELECT * FROM hosted_brain_git_state WHERE brain_key = ?').get(brainKey);
  return normalizeHostedBrainGitState(row);
}

export async function insertMcpAuditLog(db, record) {
  const { actorEmail = null, action, details = {}, createdAt = null } = record;
  const created = createdAt || new Date().toISOString();
  const values = [record.eventId || `evt_${crypto.randomUUID()}`, record.requestId || null, actorEmail,
    record.actorType || null, record.actorId || null, action, record.resourceType || null,
    record.resourceId || null, record.outcome || 'success', record.errorCode || null,
    record.authMode || null, record.serviceName || null, record.brainId || null, record.brainName || null,
    JSON.stringify(details || {}), created];
  if (db.backend === 'postgres') {
    await db.query(`
      INSERT INTO mcp_audit_log (event_id, request_id, actor_email, actor_type, actor_id, action,
        resource_type, resource_id, outcome, error_code, auth_mode, service_name, brain_id, brain_name, details_json, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    `, values);
    return;
  }
  unwrapSqlite(db).prepare(`INSERT INTO mcp_audit_log (event_id, request_id, actor_email, actor_type, actor_id, action,
    resource_type, resource_id, outcome, error_code, auth_mode, service_name, brain_id, brain_name, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ).run(...values);
}

export async function listMcpAuditLog(db, { limit = 20, cursor = null } = {}) {
  const boundedLimit = normalizeLimit(limit, 20);
  if (db.backend === 'postgres') {
    return (await db.query(`
      SELECT *
      FROM mcp_audit_log
      WHERE ($2::bigint IS NULL OR id < $2)
      ORDER BY created_at DESC, id DESC
      LIMIT $1
    `, [boundedLimit, cursor])).rows.map((row) => ({
      ...row,
      created_at: normalizeTimestamp(row.created_at),
      details_json: JSON.stringify(row.details_json ?? {}),
    }));
  }
  return unwrapSqlite(db).prepare(`
    SELECT *
    FROM mcp_audit_log
    WHERE (? IS NULL OR id < ?)
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(cursor, cursor, boundedLimit);
}

export async function pruneMcpAuditLog(db, { before, limit = 1000 } = {}) {
  const boundedLimit = normalizeLimit(limit, 1000);
  if (!before) throw new Error('Audit retention cleanup requires a before timestamp.');
  if (db.backend === 'postgres') {
    return (await db.query(`DELETE FROM mcp_audit_log WHERE id IN (
      SELECT id FROM mcp_audit_log WHERE created_at < $1 ORDER BY created_at LIMIT $2
    ) RETURNING id`, [before, boundedLimit])).rowCount;
  }
  return unwrapSqlite(db).prepare(`DELETE FROM mcp_audit_log WHERE id IN (
    SELECT id FROM mcp_audit_log WHERE created_at < ? ORDER BY created_at LIMIT ?
  )`).run(before, boundedLimit).changes;
}

export async function getMcpAuditAnalytics(db, { recentLimit = 12 } = {}) {
  const boundedLimit = normalizeLimit(recentLimit, 12);
  if (db.backend === 'postgres') {
    const [summary, actions, outcomes, resources, recent] = await Promise.all([
      db.query(`SELECT count(*)::int AS total_events, count(DISTINCT actor_email)::int AS distinct_actors,
        min(created_at) AS first_event_at, max(created_at) AS last_event_at FROM mcp_audit_log`),
      db.query(`SELECT action, count(*)::int AS count FROM mcp_audit_log GROUP BY action ORDER BY count DESC, action LIMIT 10`),
      db.query(`SELECT coalesce(outcome, 'legacy') AS outcome, count(*)::int AS count FROM mcp_audit_log GROUP BY outcome ORDER BY count DESC`),
      db.query(`SELECT coalesce(resource_type, 'unspecified') AS resource_type, count(*)::int AS count FROM mcp_audit_log GROUP BY resource_type ORDER BY count DESC`),
      db.query(`SELECT event_id, action, actor_type, resource_type, resource_id, outcome, service_name, brain_name, created_at
        FROM mcp_audit_log ORDER BY created_at DESC, id DESC LIMIT $1`, [boundedLimit]),
    ]);
    return normalizeAuditAnalytics(summary.rows[0], actions.rows, outcomes.rows, resources.rows, recent.rows);
  }
  const raw = unwrapSqlite(db);
  return normalizeAuditAnalytics(
    raw.prepare(`SELECT count(*) AS total_events, count(DISTINCT actor_email) AS distinct_actors,
      min(created_at) AS first_event_at, max(created_at) AS last_event_at FROM mcp_audit_log`).get(),
    raw.prepare(`SELECT action, count(*) AS count FROM mcp_audit_log GROUP BY action ORDER BY count DESC, action LIMIT 10`).all(),
    raw.prepare(`SELECT coalesce(outcome, 'legacy') AS outcome, count(*) AS count FROM mcp_audit_log GROUP BY outcome ORDER BY count DESC`).all(),
    raw.prepare(`SELECT coalesce(resource_type, 'unspecified') AS resource_type, count(*) AS count FROM mcp_audit_log GROUP BY resource_type ORDER BY count DESC`).all(),
    raw.prepare(`SELECT event_id, action, actor_type, resource_type, resource_id, outcome, service_name, brain_name, created_at
      FROM mcp_audit_log ORDER BY created_at DESC, id DESC LIMIT ?`).all(boundedLimit),
  );
}

function normalizeAuditAnalytics(summary, actions, outcomes, resources, recent) {
  const normalizeCounts = (rows) => rows.map((row) => ({ ...row, count: Number(row.count) }));
  return {
    summary: {
      total_events: Number(summary?.total_events || 0),
      distinct_actors: Number(summary?.distinct_actors || 0),
      first_event_at: normalizeTimestamp(summary?.first_event_at),
      last_event_at: normalizeTimestamp(summary?.last_event_at),
    },
    actions: normalizeCounts(actions),
    outcomes: normalizeCounts(outcomes),
    resources: normalizeCounts(resources),
    recent: recent.map((row) => ({ ...row, created_at: normalizeTimestamp(row.created_at) })),
  };
}

export async function dbDoctor(config) {
  const db = await openDatabase(config);
  if (db.backend === 'sqlite') {
    const report = {
      backend: 'sqlite',
      ok: true,
      sqlite_path: config.sqlitePath,
      page_count: (await listPageSlugs(db)).length,
      embedding_count: (await allEmbeddings(db)).length,
      hosted_brain_git_state_count: unwrapSqlite(db).prepare('SELECT count(*) AS count FROM hosted_brain_git_state').get().count,
      audit_log_count: (await listMcpAuditLog(db, { limit: 100 })).length,
      warnings: [],
    };
    await db.close?.();
    return report;
  }
  const extension = await db.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
  const counts = await db.query(`
    SELECT
      (SELECT count(*)::int FROM pages) AS page_count,
      (SELECT count(*)::int FROM links) AS link_count,
      (SELECT count(*)::int FROM embeddings) AS embedding_count,
      (SELECT count(*)::int FROM hosted_brain_git_state) AS hosted_brain_git_state_count,
      (SELECT count(*)::int FROM mcp_audit_log) AS audit_log_count,
      (SELECT count(*)::int FROM mcp_oauth_tokens) AS token_count
  `).catch(async () => db.query(`
    SELECT
      (SELECT count(*)::int FROM pages) AS page_count,
      (SELECT count(*)::int FROM links) AS link_count,
      (SELECT count(*)::int FROM embeddings) AS embedding_count,
      0 AS hosted_brain_git_state_count,
      0 AS audit_log_count,
      0 AS token_count
  `));
  const report = {
    backend: 'postgres',
    ok: extension.rows.length === 1,
    vector_extension: extension.rows.length === 1,
    page_count: counts.rows[0].page_count,
    link_count: counts.rows[0].link_count,
    embedding_count: counts.rows[0].embedding_count,
    hosted_brain_git_state_count: counts.rows[0].hosted_brain_git_state_count,
    audit_log_count: counts.rows[0].audit_log_count,
    token_count: counts.rows[0].token_count,
    warnings: extension.rows.length === 1 ? [] : ['pgvector extension is not installed.'],
  };
  await db.close?.();
  return report;
}

export function sqliteRawDatabase(db) {
  return unwrapSqlite(db);
}

async function openPostgresDatabase(config) {
  const envName = config.databaseUrlEnv || 'DATABASE_URL';
  const connectionString = process.env[envName];
  if (!connectionString) throw new Error(`Postgres storage requires ${envName} to be set.`);
  const { Pool } = await import('pg');
  const key = postgresPoolKey(envName, connectionString);
  let entry = postgresPoolEntries.get(key);
  if (!entry) {
    const pool = new Pool({
      connectionString,
      max: Number(process.env.BIGBRAIN_PG_POOL_MAX || 8),
      allowExitOnIdle: true,
    });
    const db = {
      backend: 'postgres',
      raw: pool,
      query: (text, params) => pool.query(text, params),
      // Pool ownership belongs to the process, not an individual request.
      close: async () => {},
    };
    entry = { pool, db, schemaPromise: null };
    entry.schemaPromise = initializePostgresSchema(db).catch(async (error) => {
      if (postgresPoolEntries.get(key) === entry) postgresPoolEntries.delete(key);
      await pool.end().catch(() => {});
      throw error;
    });
    postgresPoolEntries.set(key, entry);
  }
  await entry.schemaPromise;
  return entry.db;
}

function postgresPoolKey(envName, connectionString) {
  const digest = crypto.createHash('sha256')
    .update(`${envName}\0${connectionString}`)
    .digest('hex');
  return `${envName}:${digest}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function unwrapSqlite(db) {
  return db?.backend === 'sqlite' ? db.raw : db;
}

function unwrapPostgres(db) {
  if (db?.backend !== 'postgres') throw new Error('Expected Postgres database.');
  return db;
}

function vectorLiteral(vector) {
  return `[${vector.map((value) => Number(value)).join(',')}]`;
}

function normalizeTimestampRow(row) {
  return row ? { ...row, updated_at: normalizeTimestamp(row.updated_at) } : row;
}

function normalizePageRecord(row) {
  if (!row) return row;
  return {
    ...row,
    frontmatter_json: JSON.stringify(row.frontmatter_json ?? {}),
    updated_at: normalizeTimestamp(row.updated_at),
    last_indexed_at: normalizeTimestamp(row.last_indexed_at),
  };
}

function normalizeHostedBrainGitState(row) {
  if (!row) return row;
  return {
    ...row,
    dirty: row.dirty === true || row.dirty === 1,
    needs_attention: row.needs_attention === true || row.needs_attention === 1,
    checked_at: normalizeTimestamp(row.checked_at),
    details_json: JSON.stringify(row.details_json ?? {}),
  };
}

function normalizeTimestamp(value) {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function normalizeLimit(value, fallback) {
  const number = Number(value || fallback);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.floor(number), 100);
}
