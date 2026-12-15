// Keep one bounded working set per process. No Markdown, snippets or queries
// live here. The database selects current revisions and models on every read.
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_ROWS = 50000;
let active;

export function vectorReader(raw, model, currentEmbeddings) {
  const file = raw.prepare('PRAGMA database_list').get().file;
  const identity = file || raw;
  if (active?.identity !== identity || active.model !== model) {
    active = { identity, model, rows: new Map(), bytes: 0 };
  }
  const cache = active;
  const read = raw.prepare('SELECT embedding_json FROM embeddings WHERE id = ?');
  function decode(row) {
    const hit = cache.rows.get(row.id);
    if (hit && hit.hash === row.input_hash && hit.version === row.vector_version) return hit.vector;
    const vector = Float32Array.from(JSON.parse(row.embedding_json ?? read.get(row.id).embedding_json));
    if (hit) {
      cache.rows.delete(row.id);
      cache.bytes -= hit.vector.byteLength;
    }
    if (cache.rows.size < MAX_ROWS && cache.bytes + vector.byteLength <= MAX_BYTES) {
      cache.rows.set(row.id, { hash: row.input_hash, version: row.vector_version, vector });
      cache.bytes += vector.byteLength;
    }
    return vector;
  }

  // First use reads in physical row order. Random lookups by page slug can
  // otherwise turn this into tens of thousands of scattered large reads.
  function* primeVectors() {
    if (cache.rows.size) return;
    const prime = raw.prepare(`SELECT id, input_hash, vector_version, embedding_json
      FROM embeddings WHERE id IN (
        SELECT e.id ${currentEmbeddings} AND e.embedding_model = ?
      ) ORDER BY id`);
    for (const row of prime.iterate(model)) {
      if (active !== cache) break;
      const vector = decode(row);
      yield;
      if (cache.bytes + vector.byteLength > MAX_BYTES || cache.rows.size >= MAX_ROWS) break;
    }
  }
  return { decode, primeVectors };
}
