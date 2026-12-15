import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { createBrainPage, updateBrainPage, readBrainPage, updatePageVisibility, renameBrainPage } from '../../src/bigbrain/page-ops.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-writer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const init = await initializeBrainHome(path.join(root, 'brain'), { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  const config = await loadConfig({ configPath: init.configPath });
  const params = {
    config, pagePath: 'ideas/example', timelineEntry: 'Created example.',
    timelineProvenance: { event_id: 'example-1', source_type: 'assistant_chat', source_label: 'Example', source_message: 'Example fixture.' },
  };
  const page = await createBrainPage({ ...params, title: 'Example', body: 'Initial record.', frontmatter: { visibility: 'public' } });
  return { params, page, target: path.join(config.brainDir, page.path) };
}

test('an overlapping body edit preserves the visibility reduction and both timeline changes', async (t) => {
  const { params, target } = await fixture(t);
  await fs.chmod(target, 0o640);
  const read = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const edit = updateBrainPage({ ...params, body: 'Updated record.', timelineEntry: 'Updated body.', validateExisting: async () => {
    read.resolve();
    await resume.promise;
  } });
  await read.promise;
  const hide = updatePageVisibility({ ...params, visibility: 'internal', timelineEntry: 'Hide this record.' });
  resume.resolve();
  await Promise.all([edit, hide]);
  const current = await readBrainPage(params);
  assert.equal(current.frontmatter.visibility, 'internal');
  assert.match(current.timeline, /Hide this record/);
  assert.match(current.timeline, /Updated body/);
  assert.match(current.body, /Updated record/);
  assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
});

test('stale revisions and external edits conflict before writing', async (t) => {
  const { params, page, target } = await fixture(t);
  const current = await updatePageVisibility({ ...params, expectedRevision: page.revision, visibility: 'internal' });
  assert.notEqual(current.revision, page.revision);
  const conflict = { statusCode: 409 };
  await assert.rejects(updateBrainPage({ ...params, expectedRevision: page.revision }), conflict);
  await assert.rejects(renameBrainPage({ ...params, fromPagePath: params.pagePath, toPagePath: 'ideas/next', expectedRevision: page.revision }), conflict);
  await assert.rejects(updateBrainPage({ ...params, validateExisting: () => fs.appendFile(target, '\nexternal edit\n') }), conflict);
  assert.match(await fs.readFile(target, 'utf8'), /external edit/);
});

test('a killed writer releases its lock for the next process', async (t) => {
  const { params, target } = await fixture(t);
  const writer = new URL('../../src/bigbrain/content-writer.js', import.meta.url).href;
  const script = path.join(path.dirname(target), 'lock.mjs');
  await fs.writeFile(script, `import { withWriterLock } from ${JSON.stringify(writer)};
    await withWriterLock({brainDir: process.argv[2]}, () => new Promise(() => {
      process.send('locked');
      setInterval(() => {}, 1000);
    }));`);
  const child = fork(script, [params.config.brainDir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'message');
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  assert.equal((await updatePageVisibility({ ...params, visibility: 'internal' })).frontmatter.visibility, 'internal');
});
