import { createHash } from 'node:crypto';
import { withDatabaseTransaction } from './database-transaction.js';
import { parseMarkdownPage } from './markdown.js';
import { buildEmbeddingTree } from './embedding-payload.js';

const managedKinds = "('full_document','overview','page_summary','section','timeline_entry')";
const hash = text => createHash('sha256').update(text).digest('hex');

export function embeddingRows(page) {
  const desired = new Map();
  for (const row of buildEmbeddingTree(page)) {
    const digest = hash(row.text);
    const key = row.key || row.kind + ':' + digest;
    desired.set(key, { ...row, key, digest });
  }
  return desired;
}

export function readPassage(page, key, expectedRevision) {
  const { slug, path, page_id, title, revision } = page;
  if (expectedRevision !== undefined && revision !== expectedRevision) throw new Error('Page changed. Search again.');
  const row = embeddingRows(parseMarkdownPage(page.markdown, slug)).get(key);
  if (!row) throw new Error('No matching passage in the current page. Search again.');
  return { slug, path, page_id, title, revision, passage_key: key, kind: row.kind, text: row.text };
}

export async function planEmbeddings(db, page, model) {
  const select = `SELECT embedding_kind, embedding_key, input_hash, payload_version, embedding_model, source_revision
    FROM embeddings WHERE source_type = 'page' AND embedding_kind IN ${managedKinds} AND source_id = `;
  const stored = db.backend === 'postgres'
    ? (await db.query(select + '$1', [page.slug])).rows
    : db.raw.prepare(select + '?').all(page.slug);
  const previous = new Map(stored.map(row => [row.embedding_key, row]));
  const desired = embeddingRows(page);
  const pending = [];
  const promote = [];
  for (const row of desired.values()) {
    const existing = previous.get(row.key);
    if (existing?.input_hash !== row.digest || existing.embedding_kind !== row.kind
      || existing.embedding_model !== model || Number(existing.payload_version) !== 1) pending.push(row);
    else if (existing.source_revision !== page.contentHash) promote.push(row);
  }
  const obsolete = stored.filter(row => !desired.has(row.embedding_key));
  const reason = !stored.length ? 'missing'
    : stored.some(row => row.embedding_model !== model) ? 'model_changed' : 'content_changed';
  return { page, model, pending, promote, obsolete, reason };
}

export async function* embeddingBatches(plan, embedder, apiKey) {
  let dimensions;
  // At most 32 x 8,000 bytes per request, below the aggregate token budget.
  for (let i = 0; i < plan.pending.length; i += 32) {
    const batch = plan.pending.slice(i, i + 32);
    const vectors = await embedder(batch.map(row => row.text), plan.model, apiKey);
    if (vectors.length !== batch.length) throw new Error('Embedding provider returned an incomplete batch.');
    for (const [index, vector] of vectors.entries()) {
      if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)
        || (dimensions !== undefined && vector.length !== dimensions)) {
        throw new Error('Embedding provider returned an invalid vector.');
      }
      dimensions = vector.length;
      batch[index] = { ...batch[index], vector };
    }
    yield batch;
  }
}

// The provider runs outside the transaction. An older response must never
// replace the index for a more recent edit.
export async function commitEmbeddings(db, plan, { includeGenerated = false } = {}) {
  const { page, model, pending, promote, obsolete } = plan;
  if (!promote.length && !obsolete.length && !includeGenerated) return;
  await withDatabaseTransaction(db, async tx => {
    const pg = tx.backend === 'postgres';
    const execute = async (sql, params) => {
      if (!pg) return tx.raw.prepare(sql).run(...params);
      let index = 0;
      return tx.query(sql.replace(/\?/g, () => '$' + ++index), params);
    };
    const current = pg
      ? (await tx.query('SELECT content_hash FROM pages WHERE slug = $1 FOR UPDATE', [page.slug])).rows[0]
      : tx.raw.prepare('SELECT content_hash FROM pages WHERE slug = ?').get(page.slug);
    if (current?.content_hash !== page.contentHash) throw new Error('Page changed during indexing. Retry sync.');
    for (const row of obsolete) {
      await execute("DELETE FROM embeddings WHERE source_type='page' AND source_id=? AND embedding_kind=? AND embedding_key=?",
        [page.slug, row.embedding_kind, row.embedding_key]);
    }
    for (const row of promote) {
      await execute(`UPDATE embeddings SET source_revision=? WHERE source_type='page' AND source_id=?
        AND embedding_kind=? AND embedding_key=? AND input_hash=? AND embedding_model=?`,
      [page.contentHash, page.slug, row.kind, row.key, row.digest, model]);
    }
    if (!pending.length || includeGenerated) {
      await execute("DELETE FROM embeddings WHERE source_type='page' AND source_id=? AND embedding_kind='compiled_truth_chunk'", [page.slug]);
    }
    if (!includeGenerated) return;
    for (const row of pending) {
      const vector = JSON.stringify(row.vector);
      await execute(`INSERT INTO embeddings (source_type, source_id, embedding_kind, embedding_key, input_text,
          input_hash, payload_version, embedding_model, source_revision, embedding_json${pg ? ', embedding' : ''})
        VALUES ('page', ?, ?, ?, ?, ?, 1, ?, ?, ?${pg ? ', ?::vector' : ''})
        ON CONFLICT(source_type, source_id, embedding_kind, embedding_key) DO UPDATE SET
          input_text=excluded.input_text, input_hash=excluded.input_hash, payload_version=excluded.payload_version,
          embedding_model=excluded.embedding_model, source_revision=excluded.source_revision,
          embedding_json=excluded.embedding_json${pg ? ', embedding=excluded.embedding' : ''}`,
      [page.slug, row.kind, row.key, row.text, row.digest, model, page.contentHash, vector, ...(pg ? [vector] : [])]);
    }
  });
}
