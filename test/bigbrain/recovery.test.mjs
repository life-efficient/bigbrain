import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { getSharedGroup, openDatabase, upsertSharedGroup } from '../../src/bigbrain/db.js';
import { exportWorkflowState, importWorkflowState } from '../../src/bigbrain/workflow-state.js';
import { EventInboxStore, EventRegistryStore } from '../../src/bigbrain/inbound-events.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const brainDir = path.join(root, 'brain');
  await fs.mkdir(brainDir);
  return { root, brainDir, sqlitePath: path.join(root, 'data.sqlite'), brainId: 'brain_fixture' };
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

test('workflow bundle is private, identity-bound, verified and restores atomically', async t => {
  const source = await fixture(t);
  const target = await fixture(t);
  const file = path.join(source.root, 'workflow.json');
  const db = await openDatabase(source);
  const destination = await openDatabase(target);
  try {
    const page = `INSERT INTO pages (slug,path,type,title,frontmatter_json,compiled_truth,timeline,
      body_markdown,body_text,content_hash,updated_at,last_indexed_at)
      VALUES ('people/example','people/example.md','people','Example','{}','','','','','','','')`;
    db.raw.exec(page);
    await upsertSharedGroup(db, {slug: 'group', title: 'Team', pages: ['people/example']});
    db.raw.exec(`
      INSERT INTO roles VALUES ('team','Team','',0,'{"read":true}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO role_path_permissions VALUES ('team','people',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO members (email,name,person_slug,role,created_at,updated_at) VALUES ('x@example.test','X','people/example','team',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO overlay_records VALUES ('local','outreach','record','id','{"z":1,"a":2}',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
      INSERT INTO automation_state VALUES ('feed',NULL,NULL,NULL,'{"offset":3}');
      CREATE TABLE write_receipts (operation_key TEXT PRIMARY KEY, receipt_json TEXT NOT NULL);
      INSERT INTO write_receipts VALUES ('key','{"status":"prepared"}');
      CREATE TABLE mcp_oauth_tokens (token TEXT);
      INSERT INTO mcp_oauth_tokens VALUES ('secret_token');
    `);
    await assert.rejects(exportWorkflowState(source, path.join(source.brainDir, 'backup.json')), /outside/);
    const manifest = await exportWorkflowState(source, file);
    assert.equal((await fs.stat(file)).mode & 0o077, 0);
    await assert.rejects(exportWorkflowState(source, file), {code: 'EEXIST'});
    const bundle = await fs.readFile(file, 'utf8');
    assert.doesNotMatch(bundle, /secret_token/);
    await assert.rejects(importWorkflowState({...target, brainId: 'elsewhere'}, file), /Brain ID/);
    await fs.writeFile(file, bundle.replace('x@example.test', 'y@example.test'));
    await assert.rejects(importWorkflowState(target, file), /checksum/);
    await fs.writeFile(file, bundle);
    await assert.rejects(importWorkflowState(target, file, {apply:true}), /Missing shared/);
    destination.raw.exec(page);
    assert.equal((await importWorkflowState(target, file)).mode, 'dry-run');
    destination.raw.exec("CREATE TRIGGER inject BEFORE INSERT ON overlay_records BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await assert.rejects(importWorkflowState(target, file, {apply:true}), /injected/);
    assert.equal(destination.raw.prepare('SELECT count(*) AS n FROM members').get().n, 0);
    destination.raw.exec('DROP TRIGGER inject');
    assert.equal((await importWorkflowState(target, file, {apply:true})).mode, 'restored');
    assert.deepEqual((await exportWorkflowState(target, path.join(target.root, 'roundtrip.json'))).tables, manifest.tables);
    await assert.rejects(importWorkflowState(target, file, {apply:true}), /Occupied/);
  } finally {
    db.close();
    destination.close();
  }
});

test('a delivery trace distinguishes saved pages from pending backup without duplicating readbacks', async t => {
  const { root } = await fixture(t);
  const filePath = path.join(root, 'inbox.json');
  const { ScopedFilingBroker } = await import('../../src/bigbrain/inbound-events.js');
  const broker = new ScopedFilingBroker({
    brainRegistry: [{id: 'brain_fixture'}],
    mcpFactory: async () => ({
      callTool: async name => {
        if (name === 'events/provenance_list') return {provenance: []};
        if (name === 'read') return {body: 'private readback'};
        return {structuredContent: {receipt: {index:'complete',backup:'pending'}}};
      },
    }),
  });
  const event = {event_id:'sample', type:'webhook', listener_id:'fixture', allowed_brain_ids:['brain_fixture']};
  const filing = await broker.file(event, {status:'filed', destinations:[{brain_id:'brain_fixture', writes:[
    {tool:'update_page', commit_message:'Fixture update', arguments:{path:'people/example', body:'private edit'}},
  ]}]});
  assert.doesNotMatch(JSON.stringify(filing), /private/);
  await fs.writeFile(filePath, JSON.stringify({deliveries:{sample:{...event, state:'filed', outcome:{status:'filed', filing}}}}));
  const trace = await new EventInboxStore({filePath}).trace('sample');
  assert.equal(trace.needs_review, true);
  assert.equal(trace.destinations[0].indexed, true);
  assert.equal(trace.destinations[0].backup, 'pending');
  assert.deepEqual(trace.destinations[0].paths, ['people/example']);
});

test('atomic event replacement with identical size and mtime cannot leave the previous delivery cached', async t => {
  const { root } = await fixture(t);
  const filePath = path.join(root, 'inbox.json');
  const inbox = new EventInboxStore({ filePath });
  const write = async state => {
    const next = filePath + '.new';
    await fs.writeFile(next, JSON.stringify({ deliveries: { one: { state } } }));
    await fs.utimes(next, 1700000000, 1700000000);
    await fs.rename(next, filePath);
  };
  await write('running');
  assert.equal((await inbox.get()).deliveries.one.state, 'running');
  await write('ignored');
  assert.equal((await inbox.get()).deliveries.one.state, 'ignored');
});
