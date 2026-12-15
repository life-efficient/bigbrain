import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSharedGroup, openDatabase, upsertSharedGroup } from '../../src/bigbrain/db.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, sqlitePath: path.join(root, 'data.sqlite'), brainId: 'brain_fixture' };
}

test('failed group replacement restores header, visibility and ordered members', async t => {
  const config = await fixture(t);
  const db = await openDatabase(config);
  try {
    for (const slug of ['people/one', 'people/two']) {
      db.raw.prepare(`INSERT INTO pages (slug,path,type,title,frontmatter_json,compiled_truth,timeline,
        body_markdown,body_text,content_hash,updated_at,last_indexed_at)
        VALUES (?,?,'people',?,'{}','','','','','','','')`).run(slug, slug, slug);
    }
    const original = await upsertSharedGroup(db, { slug: 'team', title: 'Old', pages: ['people/one', 'people/two'] });
    db.raw.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON shared_group_pages
      WHEN NEW.page_slug = 'people/one' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    await assert.rejects(upsertSharedGroup(db, { slug: 'team', title: 'New', visibility: 'public', pages: ['people/two', 'people/one'] }), /injected/);
    assert.deepEqual(await getSharedGroup(db, 'team'), original);
  } finally {
    db.close();
  }
  assert.equal(db.raw.isOpen, false);
});
