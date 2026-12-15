import { contentRevision, withWriterLock } from './content-writer.js';
import { readBrainPage } from './page-ops.js';
import { upsertPageProvenance } from './db.js';

function fingerprint(value) {
  return contentRevision(JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  }));
}

async function receiptStore(db, key) {
  const schema = 'CREATE TABLE IF NOT EXISTS write_receipts (operation_key TEXT PRIMARY KEY, receipt_json TEXT NOT NULL)';
  const select = 'SELECT receipt_json FROM write_receipts WHERE operation_key = ';
  const insert = 'INSERT INTO write_receipts (operation_key, receipt_json) VALUES ';
  const conflict = ' ON CONFLICT (operation_key) DO UPDATE SET receipt_json = excluded.receipt_json';
  if (db.backend === 'postgres') {
    await db.query(schema);
    return {
      read: async () => (await db.query(select + '$1', [key])).rows[0]?.receipt_json,
      save: async (value) => db.query(insert + '($1, $2)' + conflict, [key, JSON.stringify(value)]),
    };
  }
  db.raw.exec(schema);
  return {
    read: () => db.raw.prepare(select + '?').get(key)?.receipt_json,
    save: (value) => db.raw.prepare(insert + '(?, ?)' + conflict).run(key, JSON.stringify(value)),
  };
}

function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

async function currentRevision(config, pagePath) {
  try {
    return (await readBrainPage({ config, pagePath })).revision;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Persist the before/after hashes before replacing Markdown. A retry after a
// crash can distinguish an uncommitted write from a completed replacement.
// Keep page content out of the journal. Recheck the page when replaying.
export async function runRecordedWrite({ config, db, actor, name, args, apply, read, index, backup, record = upsertPageProvenance }) {
  const { operation_id: requested, ...payload } = args;
  if (requested !== undefined && (typeof requested !== 'string' || !requested.trim() || requested.length > 200)) {
    throw new Error('operation_id must be a nonempty string of at most 200 characters.');
  }
  const digest = fingerprint([name, payload]);
  const id = requested || digest;
  const key = fingerprint([config.brainId, actor?.email ?? 'local', id]);
  // A fixed number of lock files bounds local resources across all requests.
  return withWriterLock(config, async () => {
    const store = await receiptStore(db, key);
    const previous = await store.read();
    let state = previous ? JSON.parse(previous) : null;
    if (state && state.digest !== digest) throw conflict('operation_id was already used for a different change.');
    if (state?.status === 'prepared') {
      const revision = await currentRevision(config, state.path);
      if (revision === state.after) state.status = 'saved';
      else if (revision !== state.before) throw conflict('Page changed after an interrupted write. Review its history before retrying.');
    }
    const replayed = state?.status === 'saved';
    let saved;
    if (replayed) {
      // A path may have been edited, renamed or reused. Verify the saved
      // revision before retrying maintenance or returning any page content.
      try {
        saved = await read(state.path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (saved?.revision !== state.after) {
        throw conflict('This change was already saved and the page has since changed or moved. Read the latest page and use a new operation_id for a new edit.');
      }
    } else {
      const prepare = async ({ path, before, after }) => {
        if (state && (state.before !== before || state.path !== path)) throw conflict('The page changed before retry. Read the page again.');
        state = {
          path, before, after, digest, status: 'prepared',
          provenance: 'pending', index: 'pending', backup: backup ? 'pending' : 'disabled',
          created_at: new Date().toISOString(),
        };
        await store.save(state);
      };
      try {
        saved = await apply(prepare, state?.path);
      } catch (error) {
        if (!state || await currentRevision(config, state.path) !== state.after) throw error;
      }
      state.status = 'saved';
    }

    // Each post-write action can be retried independently. A failure here must
    // never invite an agent to append the same change a second time.
    let persisted = true;
    const save = async () => {
      try { await store.save(state); }
      catch { persisted = false; }
    };
    await save();
    const attempt = async (step, action) => {
      if (state[step] !== 'pending' || !action) return;
      try {
        await action();
        state[step] = 'complete';
        await save();
      } catch {
        // The pending stage remains visible in the receipt and on retry.
      }
    };
    await attempt('provenance', () => record(db, {
      ...args.provenance, ...(args.significance ? { significance: args.significance } : {}), path: state.path, commit_message: args.commit_message,
      received_at: args.provenance.received_at || state.created_at,
    }));
    if (state.embeddings === 'pending') state.index = 'pending';
    await attempt('index', async () => {
      const result = await index(state.path);
      state.embeddings = result?.outstanding_work?.pages_needing_embeddings ? 'pending' : 'complete';
    });
    await attempt('backup', backup);
    if (!saved) saved = await read(state.path).catch(() => null);
    return {
      ...(saved || { path: state.path }),
      receipt: {
        operation_id: id, saved_revision: state.after, status: 'saved', replayed,
        provenance: state.provenance, index: state.index, embeddings: state.embeddings || 'pending', backup: state.backup,
        ...(!persisted ? { journal: 'pending' } : {}),
      },
    };
  }, 'operation-' + key.slice(0, 2));
}
