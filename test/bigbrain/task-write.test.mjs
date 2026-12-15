import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase, listPageProvenance } from '../../src/bigbrain/db.js';
import { createTaskPage, getTaskPage, updateTaskPage } from '../../src/bigbrain/task-ops.js';
import { runRecordedWrite } from '../../src/bigbrain/write-receipts.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-task-writes-'));
  const init = await initializeBrainHome(path.join(root, 'brain'), { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  const config = await loadConfig({ configPath: init.configPath });
  const db = await openDatabase(config);
  t.after(async () => {
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const provenance = { event_id: 'test-1', source_type: 'assistant_chat', source_label: 'Test actor', source_message: 'Requested a task.' };
  const task = await createTaskPage({ config, db, title: 'Original', body: '# Original\n\nSome task.', timelineEntry: 'Create test task.', timelineProvenance: provenance });
  const args = { path: task.path, operation_id: 'rename', expected_revision: task.revision, title: 'Revised', commit_message: 'Rename the task', provenance };
  return {
    config, db, name: 'tasks/update', args, actor: { email: 'test@example.org' },
    apply: (beforeWrite) => updateTaskPage({ config, db, beforeWrite, path: task.path, expectedRevision: args.expected_revision, title: args.title, timelineEntry: 'Changed the title.', timelineProvenance: provenance }),
    read: (path) => getTaskPage({ config, db, path }),
    index: async () => {},
  };
}

test('a saved task survives failed maintenance and replays only unfinished steps', async (t) => {
  const options = await fixture(t);
  let backups = 0;
  const fail = async () => { throw new Error('offline'); };
  const first = await runRecordedWrite({ ...options, backup: fail, index: fail, record: fail });
  assert.equal(first.receipt.status, 'saved');
  assert.equal(first.receipt.backup, 'pending');
  assert.equal(first.receipt.index, 'pending');
  assert.equal(first.receipt.provenance, 'pending');
  assert.equal(first.title, 'Revised');
  assert.match(first.body, /^# Revised/);
  assert.equal(first.slug, 'tasks/original');
  const backup = async () => { backups += 1; };
  const retry = await runRecordedWrite({ ...options, backup });
  assert.equal(retry.receipt.replayed, true);
  assert.equal(retry.receipt.index, 'complete');
  assert.equal(retry.receipt.backup, 'complete');
  assert.equal(retry.receipt.provenance, 'complete');
  assert.equal(retry.revision, first.revision);
  assert.equal(retry.timeline_entries.filter((entry) => entry.text === 'Changed the title.').length, 1);
  assert.equal((await listPageProvenance(options.db)).length, 1);
  await runRecordedWrite({ ...options, backup });
  assert.equal(backups, 1);
  await assert.rejects(runRecordedWrite({ ...options, args: { ...options.args, title: 'Different' } }), /different change/);
  await assert.rejects(runRecordedWrite({ ...options, args: { ...options.args, operation_id: 'stale' } }), /latest revision/);
});

test('a prepared write can be recovered after a committed file replacement', async (t) => {
  const options = await fixture(t);
  const first = await runRecordedWrite(options);
  const db = options.db.raw;
  const state = JSON.parse(db.prepare('SELECT receipt_json FROM write_receipts').get().receipt_json);
  db.prepare('UPDATE write_receipts SET receipt_json=?').run(JSON.stringify({ ...state, status: 'prepared', provenance: 'pending' }));
  const retry = await runRecordedWrite({ ...options, apply: () => assert.fail('duplicate edit') });
  assert.equal(retry.receipt.replayed, true);
  assert.equal(retry.receipt.saved_revision, first.revision);
  assert.equal((await listPageProvenance(options.db)).length, 1);
});

test('concurrent duplicate requests yield a single revision', async (t) => {
  const options = await fixture(t);
  const results = await Promise.all([runRecordedWrite(options), runRecordedWrite(options)]);
  assert.equal(results[0].revision, results[1].revision);
  assert.equal(results.filter((result) => result.receipt.replayed).length, 1);
});

test('a missing embedding can be retried without duplicating a successful lexical write', async (t) => {
  const options = await fixture(t);
  const first = await runRecordedWrite({ ...options, index: async () => ({ outstanding_work: { pages_needing_embeddings: 1 } }) });
  assert.equal(first.receipt.index, 'complete');
  assert.equal(first.receipt.embeddings, 'pending');
  const second = await runRecordedWrite({ ...options, apply: () => assert.fail('duplicate task update') });
  assert.equal(second.receipt.embeddings, 'complete');
  assert.equal(second.revision, first.revision);
});

test('a repeated implicit write cannot silently report success after a different revision', async (t) => {
  const options = await fixture(t);
  delete options.args.expected_revision;
  delete options.args.operation_id;
  await runRecordedWrite(options);
  await updateTaskPage({ config: options.config, db: options.db, path: options.args.path, title: 'Later', timelineEntry: 'Later change.', timelineProvenance: options.args.provenance });
  await assert.rejects(runRecordedWrite(options), /new operation_id/);
  const next = await runRecordedWrite({ ...options, args: { ...options.args, operation_id: 'intentional-repeat' } });
  assert.equal(next.title, 'Revised');
  assert.equal(next.receipt.replayed, false);
});
