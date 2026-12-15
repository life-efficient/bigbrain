import { loadState, persistState } from './config.js';
import { withWriterLock } from './content-writer.js';
import { syncBrain } from './sync.js';

// Only full scans can publish a corpus-wide checkpoint. A successful single
// page write cannot clear an unrelated backlog. Keep this lock distinct from
// the short index lock so edits can still proceed during provider requests.
export async function syncAndPersist(config, { mode = 'auto', apiKey = process.env.OPENAI_API_KEY, embedder } = {}) {
  if (!['auto', 'offline', 'batch'].includes(mode)) throw new Error('Unknown embedding mode.');
  return withWriterLock(config, async () => {
    const startedAt = new Date().toISOString();
    let result;
    try {
      result = await syncBrain({ config, apiKey: mode === 'offline' ? null : apiKey, batch: mode === 'batch', embedder });
    } catch (error) {
      // Never advance the recent-files cursor on a failed scan or persist
      // provider messages, filenames or private page content in the report.
      const previous = await loadState(config).catch(() => null);
      await persistState(config.statePath, {
        last_checked_at: previous?.lastCheckedAt ?? null,
        last_run_status: 'failed',
        last_run_summary: 'Index scan failed. Retry sync.',
        last_seen_files: previous?.lastSeenFiles ?? [],
        last_full_sync: { status: 'failed', started_at: startedAt, finished_at: new Date().toISOString() },
      }).catch(() => {});
      throw error;
    }
    const { pages_needing_embeddings, embeddings_pending, pages_with_embedding_failures } = result.outstanding_work;
    const pages = result.index_totals_after_sync.pages;
    const summary = `Indexed ${pages} page(s). ${embeddings_pending} embedding(s) pending across ${pages_needing_embeddings} page(s).`;
    await persistState(config.statePath, {
      // Changes made during the scan should still appear in the recent window.
      last_checked_at: startedAt,
      last_run_status: result.status,
      last_run_summary: summary,
      last_seen_files: [],
      last_full_sync: {
        status: result.status, started_at: startedAt, finished_at: new Date().toISOString(),
        pages, pages_needing_embeddings, embeddings_pending, pages_with_embedding_failures,
        pending_reason: result.pending_reason,
      },
    });
    return result;
  }, 'full-sync');
}
