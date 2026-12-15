import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSharedGroup, openDatabase, upsertSharedGroup } from '../../src/bigbrain/db.js';

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { EventInboxStore, EventRegistryStore } from '../../src/bigbrain/inbound-events.js';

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

test('registry updates lock before reading and reject stale snapshots', async t => {
  const { root } = await fixture(t);
  const filePath = path.join(root, 'registry.json');
  const stores = [new EventRegistryStore({filePath}), new EventRegistryStore({filePath})];
  const old = await stores[0].save({brains: []});
  await stores[1].get();
  await Promise.all(stores.map((store, index) => store.update(async current => {
    current.brains.push({ id: 'brain_' + index });
    return current;
  })));
  const latest = await stores[0].load();
  assert.deepEqual(latest.brains.map(row => row.id).sort(), ['brain_0', 'brain_1']);
  assert.equal(latest.revision, 3);
  await assert.rejects(stores[1].save(old), {statusCode: 409});
});

test('a killed event writer releases the lock, but an active writer cannot be displaced', async t => {
  const { root } = await fixture(t);
  const filePath = path.join(root, 'registry.json');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { EventRegistryStore } from './src/bigbrain/inbound-events.js';
    await new EventRegistryStore({ filePath: process.argv[1] }).update(async () => {
      console.log('locked');
      await new Promise(resolve => setTimeout(resolve, 5000));
    });
  `, filePath], {stdio: ['ignore','pipe','inherit']});
  t.after(() => holder.kill());
  await once(holder.stdout, 'data', { signal: AbortSignal.timeout(4000) });
  const store = new EventRegistryStore({ filePath });
  const pending = store.save({brains: []});
  await new Promise(resolve => setTimeout(resolve, 50));
  await assert.rejects(fs.stat(filePath), {code: 'ENOENT'});
  holder.kill('SIGKILL');
  assert.equal((await pending).revision, 1);
});

test('delivery trace exposes outcomes without write bodies and flags unresolved captures', async t => {
  const { root } = await fixture(t);
  const filePath = path.join(root, 'inbox.json');
  await fs.writeFile(filePath, JSON.stringify({deliveries: { sample: {
    state: 'filed', payload: 'secret', outcome: {status: 'filed', capture_mode: 'partial', destinations: [
      {brain_id: 'brain_fixture', paths: ['writing/file'], writes: [{arguments: {body:'secret'}}]},
    ]},
  }}}));
  const trace = await new EventInboxStore({filePath}).trace('sample');
  assert.equal(trace.needs_review, true);
  assert.equal(trace.destinations[0].indexed, null);
  assert.deepEqual(trace.destinations[0].paths, ['writing/file']);
  assert.doesNotMatch(JSON.stringify(trace), /secret/);
});

test('timeline migration rejects conflicting flags in either order before opening a Brain', async t => {
  const { root } = await fixture(t);
  for (const args of [['--apply','--dry-run'], ['--dry-run','--apply']]) {
    const result = spawnSync(process.execPath, ['bin/bigbrain.js', 'migrate', 'timeline', ...args],
      { env: {HOME: root}, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Choose either --dry-run or --apply/);
  }
});
