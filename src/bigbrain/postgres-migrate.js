import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { openDatabase } from './db.js';
import { withDatabaseTransaction } from './database-transaction.js';

const INDEX_TABLES = [
  'page_provenance', 'mcp_audit_log', 'hosted_brain_git_state', 'health_findings',
  'activity_log', 'embeddings', 'sources', 'links', 'pages',
];

export async function migrateSqliteToPostgres(config, { dryRun = false, replace = null } = {}) {
  const sqlite = new DatabaseSync(config.sqlitePath, { readOnly: true });
  try {
    sqlite.exec('BEGIN');
    const source = Object.fromEntries(INDEX_TABLES.map(name => [
      name, tableExists(sqlite, name) ? sqlite.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get().count : 0,
    ]));
    if (!tableExists(sqlite, 'pages')) throw new Error('Source SQLite index is missing. Run sync before migrating.');
    const pool = await openDatabase({ ...config, storageBackend: 'postgres' });
    return await withDatabaseTransaction(pool, async postgres => {
      // Block concurrent changes between the inventory and replacement.
      if (!dryRun) await postgres.query(`LOCK TABLE ${INDEX_TABLES.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
      const destination = {};
      const versions = {};
      for (const name of INDEX_TABLES) {
        const result = await postgres.query(`SELECT COUNT(*) AS count,
          SUM(hashtextextended(tableoid::text || ':' || ctid::text || ':' || xmin::text, 0)) AS version
          FROM ${name}`);
        versions[name] = result.rows[0].version;
        destination[name] = Number(result.rows[0].count);
      }
      const occupied = Object.values(destination).some(count => count > 0);
      const replacementToken = occupied
        ? sha256(JSON.stringify([config.brainId, config.sqlitePath, source, destination, versions])).slice(0, 24)
        : null;
      if (dryRun) return { mode: 'dry-run', source, destination, replacement_token: replacementToken };
      if (occupied && replace !== replacementToken) {
        throw new Error('Destination contains index or audit rows. Run db migrate sqlite-to-postgres --dry-run and review the inventory before replacing.');
      }
      if (occupied) for (const name of INDEX_TABLES) await postgres.query(`DELETE FROM ${name}`);
      return copyIndex(sqlite, postgres, config);
    }, { readOnly: dryRun });
  } finally {
    sqlite.close();
  }
}

async function copyIndex(sqlite, postgres, config) {
  const pages = sqlite.prepare('SELECT * FROM pages ORDER BY slug').all();
  for (const page of pages) {
    await postgres.query(`
      INSERT INTO pages (
        slug, path, type, title, summary, frontmatter_json, compiled_truth, timeline,
        body_markdown, body_text, content_hash, updated_at, last_indexed_at, page_kind
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    `, [
      page.slug,
      page.path,
      page.type,
      page.title,
      page.summary,
      page.frontmatter_json || '{}',
      page.compiled_truth,
      page.timeline,
      page.body_markdown,
      page.body_text,
      page.content_hash,
      page.updated_at,
      page.last_indexed_at,
      page.page_kind ?? (page.slug.includes('/.raw/') ? 'attachment' : 'canonical'),
    ]);
  }

  const links = sqlite.prepare('SELECT * FROM links ORDER BY id').all();
  for (const link of links) {
    await postgres.query(`
      INSERT INTO links (from_slug, to_slug, link_text, link_kind, is_resolved)
      VALUES ($1,$2,$3,$4,$5)
    `, [link.from_slug, link.to_slug, link.link_text, link.link_kind, Boolean(link.is_resolved)]);
  }

  const sources = sqlite.prepare('SELECT * FROM sources ORDER BY id').all();
  for (const source of sources) {
    await postgres.query(`
      INSERT INTO sources (page_slug, source_type, source_ref, source_url, source_note)
      VALUES ($1,$2,$3,$4,$5)
    `, [source.page_slug, source.source_type, source.source_ref, source.source_url, source.source_note]);
  }

  const provenance = tableExists(sqlite, 'page_provenance')
    ? sqlite.prepare('SELECT * FROM page_provenance ORDER BY id').all()
    : [];
  for (const row of provenance) {
    await postgres.query(`
      INSERT INTO page_provenance (
        page_slug, event_id, origin_id, listener_id, source_type, source_label, source_message, source_icon,
        source_url, occurred_at, received_at, codex_execution_id, codex_thread_id, raw_ref, outcome, significance, commit_message, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (page_slug, event_id) DO UPDATE SET outcome = EXCLUDED.outcome, significance = EXCLUDED.significance
    `, [row.page_slug, row.event_id, row.origin_id, row.listener_id, row.source_type, row.source_label, row.source_message || row.source_label || 'Unknown source message', row.source_icon, row.source_url, row.occurred_at, row.received_at, row.codex_execution_id, row.codex_thread_id, row.raw_ref, row.outcome, row.significance || null, row.commit_message || 'Unknown mutation', row.created_at]);
  }

  const embeddings = sqlite.prepare('SELECT * FROM embeddings ORDER BY id').all();
  for (const embedding of embeddings) {
    const inputText = embedding.input_text ?? embedding.chunk_text;
    await postgres.query(`
      INSERT INTO embeddings (
        source_type, source_id, embedding_kind, embedding_key, input_text,
        input_hash, payload_version, embedding_model, embedding, embedding_json, source_revision
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10,$11)
    `, [
      embedding.source_type ?? 'page',
      embedding.source_id ?? embedding.page_slug,
      embedding.embedding_kind ?? 'compiled_truth_chunk',
      embedding.embedding_key ?? embedding.chunk_id,
      inputText,
      embedding.input_hash ?? sha256(inputText),
      embedding.payload_version ?? 1,
      embedding.embedding_model,
      vectorLiteral(JSON.parse(embedding.embedding_json)),
      embedding.embedding_json,
      embedding.source_revision ?? null,
    ]);
  }

  const findings = sqlite.prepare('SELECT * FROM health_findings ORDER BY id').all();
  for (const finding of findings) {
    await postgres.query(`
      INSERT INTO health_findings (finding_type, severity, page_slug, details_json, created_at)
      VALUES ($1,$2,$3,$4,$5)
    `, [finding.finding_type, finding.severity, finding.page_slug, finding.details_json || '{}', finding.created_at]);
  }

  const gitStates = tableExists(sqlite, 'hosted_brain_git_state')
    ? sqlite.prepare('SELECT * FROM hosted_brain_git_state ORDER BY brain_key').all()
    : [];
  for (const state of gitStates) {
    await postgres.query(`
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
      state.brain_key,
      state.brain_dir,
      state.canonical_remote,
      state.canonical_branch,
      state.canonical_head,
      state.runtime_branch,
      state.runtime_head,
      Boolean(state.dirty),
      state.ahead_count,
      state.behind_count,
      state.sync_status,
      state.health_status,
      Boolean(state.needs_attention),
      state.latest_error_code,
      state.latest_error_summary,
      state.checked_at,
      state.details_json || '{}',
    ]);
  }

  const auditRows = tableExists(sqlite, 'mcp_audit_log')
    ? sqlite.prepare('SELECT * FROM mcp_audit_log ORDER BY id').all()
    : [];
  const columns = tableColumns(sqlite, 'mcp_audit_log');
  for (const audit of auditRows) {
    const value = (name) => columns.has(name) ? audit[name] : null;
    await postgres.query(`
      INSERT INTO mcp_audit_log (event_id, request_id, actor_email, actor_type, actor_id, action,
        resource_type, resource_id, outcome, error_code, auth_mode, service_name, brain_id, brain_name,
        details_json, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    `, [value('event_id'), value('request_id'), audit.actor_email, value('actor_type'), value('actor_id'), audit.action,
      value('resource_type'), value('resource_id'), value('outcome'), value('error_code'), value('auth_mode'),
      value('service_name'), value('brain_id'), value('brain_name'), audit.details_json || '{}', audit.created_at]);
  }

  const activity = tableExists(sqlite, 'activity_log')
    ? sqlite.prepare('SELECT * FROM activity_log ORDER BY id').all() : [];
  for (const row of activity) {
    await postgres.query(`INSERT INTO activity_log (page_slug, activity_type, timestamp, details_json)
      VALUES ($1,$2,$3,$4)`, [row.page_slug, row.activity_type, row.timestamp, row.details_json]);
  }
  return {
    backend: 'postgres',
    source_sqlite_path: config.sqlitePath,
    pages: pages.length,
    links: links.length,
    sources: sources.length,
    provenance: provenance.length,
    embeddings: embeddings.length,
    health_findings: findings.length,
    hosted_brain_git_state: gitStates.length,
    mcp_audit_log_entries: auditRows.length,
    activity_log: activity.length,
  };
}

function vectorLiteral(vector) {
  return `[${vector.map((value) => Number(value)).join(',')}]`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db, name) {
  return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => row.name));
}
