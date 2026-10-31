import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { getOverlayRecord, upsertOverlayRecord } from '../../src/bigbrain/overlay-store.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import {
  buildOutreachPayload, createOutreachAudience, updateOutreachAudience,
  addOutreachProspect, reviewOutreachProspect,
} from '../../src/bigbrain/overlays/outreach.js';

const audienceInput = {
  id: 'middle-eastern-real-estate-investors',
  name: 'Middle Eastern real estate investors',
  description: 'Decision makers investing in real estate across the Middle East.',
  inclusion_criteria: 'Principal investors and investment decision makers.',
  exclusion_criteria: 'Brokers without an investment mandate.',
  relevance: 'Explore shared real estate investment interests.',
};
const prospectInput = {
  audience_id: audienceInput.id,
  page_slug: 'people/alice',
  fit_reason: 'Investment director with a documented regional property mandate.',
  source_url: 'https://example.com/alice',
};

test('Outreach persists audiences and page-linked reviews without modifying canonical people', async () => {
  const fixture = await createFixture();
  let db = await openDatabase(fixture.config);
  try {
    const actor = { email: 'Member@Example.com' };
    const before = await fs.readFile(fixture.personPath, 'utf8');
    const empty = await buildOutreachPayload(fixture.config, db, { actor });
    assert.deepEqual(empty.audiences, []);
    assert.deepEqual(empty.prospects, []);
    assert.equal(db.raw.prepare('SELECT count(*) AS count FROM overlay_records').get().count, 0, 'GET must not initialize personal data');

    const audience = await createOutreachAudience(db, audienceInput, { actor });
    const prospect = await addOutreachProspect(db, prospectInput, { actor, now: '2026-10-31T12:00:00Z' });
    assert.equal(audience.revision, 1);
    assert.equal(prospect.status, 'pending');
    const qualified = await reviewOutreachProspect(db, {
      id: prospect.id, expected_revision: 1, status: 'qualified', review_note: 'Confirmed principal investment role.',
    }, { actor, now: '2026-10-31T12:01:00Z' });
    assert.equal(qualified.revision, 2);
    assert.equal(qualified.reviewed_at, '2026-10-31T12:01:00.000Z');

    db.raw.close();
    db = await openDatabase(fixture.config);
    const payload = await buildOutreachPayload(fixture.config, db, { actor: { email: 'member@example.com' } });
    assert.equal(payload.audiences[0].id, audience.id);
    assert.equal(payload.prospects[0].status, 'qualified');
    assert.equal(payload.prospects[0].person.title, 'Alice');
    assert.equal(payload.prospects[0].audience_name, audience.name);
    assert.deepEqual(payload.summary, { audiences: 1, pending: 0, qualified: 1, rejected: 0 });
    const stored = await getOverlayRecord(db, {
      ownerKey: 'member:member@example.com', overlayId: 'outreach', recordType: 'prospect', scopeKey: prospect.id,
    });
    assert.equal(stored.data.person, undefined, 'identity facts stay on canonical people');
    assert.equal(stored.data.name, undefined);
    assert.equal(await fs.readFile(fixture.personPath, 'utf8'), before);
  } finally { db.raw.close(); await fs.rm(fixture.root, { recursive: true, force: true }); }
});

test('Outreach separates owners and refuses cross-owner identifiers', async () => {
  const fixture = await createFixture();
  const db = await openDatabase(fixture.config);
  try {
    const actor = { email: 'owner@example.com' };
    await createOutreachAudience(db, audienceInput, { actor });
    const prospect = await addOutreachProspect(db, prospectInput, { actor });
    assert.equal((await buildOutreachPayload(fixture.config, db)).audiences.length, 0);
    await assert.rejects(() => updateOutreachAudience(db, { id: audienceInput.id, expected_revision: 1, name: 'Hijack' }), { statusCode: 404 });
    await assert.rejects(() => reviewOutreachProspect(db, { id: prospect.id, expected_revision: 1, status: 'rejected' }), { statusCode: 404 });
    await assert.rejects(() => addOutreachProspect(db, prospectInput), { statusCode: 404 });
    assert.equal((await buildOutreachPayload(fixture.config, db, { actor })).prospects[0].status, 'pending');
  } finally { db.raw.close(); await fs.rm(fixture.root, { recursive: true, force: true }); }
});

test('Outreach retries do not duplicate prospects or reset reviews; concurrent edits reject stale revisions', async () => {
  const fixture = await createFixture();
  const db = await openDatabase(fixture.config);
  try {
    await createOutreachAudience(db, audienceInput);
    const added = await Promise.all([addOutreachProspect(db, prospectInput), addOutreachProspect(db, prospectInput)]);
    assert.equal(added[0].id, added[1].id);
    assert.equal((await buildOutreachPayload(fixture.config, db)).prospects.length, 1);
    const outcomes = await Promise.allSettled([
      reviewOutreachProspect(db, { id: added[0].id, expected_revision: 1, status: 'qualified' }),
      reviewOutreachProspect(db, { id: added[0].id, expected_revision: 1, status: 'rejected' }),
    ]);
    assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find((result) => result.status === 'rejected').reason.statusCode, 409);
    assert.equal((await addOutreachProspect(db, prospectInput)).status, 'qualified');
    await assert.rejects(() => reviewOutreachProspect(db, { id: added[0].id, status: 'pending' }), { statusCode: 400 });
    const paused = await updateOutreachAudience(db, { id: audienceInput.id, expected_revision: 1, status: 'paused' });
    assert.equal(paused.revision, 2);
    await assert.rejects(() => updateOutreachAudience(db, { id: audienceInput.id, expected_revision: 1, name: 'Stale' }), { statusCode: 409 });
    assert.equal((await createOutreachAudience(db, audienceInput)).status, 'paused', 'initialization cannot undo user edits');
    await assert.rejects(() => addOutreachProspect(db, { ...prospectInput, page_slug: 'people/bob' }), { statusCode: 409 });
    const reopened = await reviewOutreachProspect(db, { id: added[0].id, expected_revision: 2, status: 'pending' });
    assert.equal(reopened.reviewed_at, null);
    assert.equal(reopened.revision, 3);
  } finally { db.raw.close(); await fs.rm(fixture.root, { recursive: true, force: true }); }
});

test('Outreach validates people, evidence, fields and review states before persistence', async () => {
  const fixture = await createFixture();
  const db = await openDatabase(fixture.config);
  try {
    await assert.rejects(() => createOutreachAudience(db, { ...audienceInput, name: ' ' }), { statusCode: 400 });
    await assert.rejects(() => createOutreachAudience(db, { ...audienceInput, channel: 'email' }), { statusCode: 400 });
    await createOutreachAudience(db, audienceInput);
    for (const patch of [
      { page_slug: 'people/unknown' }, { page_slug: 'concepts/investing' }, { page_slug: 'people/.raw/alice' },
      { fit_reason: '' }, { source_url: 'javascript:alert(1)' }, { source_url: 'https://user:secret@example.com' },
      { discovered_at: 'not-a-date' },
    ]) await assert.rejects(() => addOutreachProspect(db, { ...prospectInput, ...patch }), { statusCode: 400 });
    assert.equal((await buildOutreachPayload(fixture.config, db)).prospects.length, 0);
    const prospect = await addOutreachProspect(db, { ...prospectInput, page_slug: 'people/alice.md' });
    assert.equal(prospect.page_slug, 'people/alice');
    await assert.rejects(() => reviewOutreachProspect(db, { id: prospect.id, expected_revision: 1, status: 'sent' }), { statusCode: 400 });
    db.raw.prepare('DELETE FROM pages WHERE slug = ?').run('people/alice');
    assert.equal((await buildOutreachPayload(fixture.config, db)).prospects[0].person, null);
    await assert.rejects(() => reviewOutreachProspect(db, { id: prospect.id, expected_revision: 1, status: 'qualified' }), { statusCode: 409 });
  } finally { db.raw.close(); await fs.rm(fixture.root, { recursive: true, force: true }); }
});

test('Outreach reads beyond the overlay store page size', async () => {
  const fixture = await createFixture();
  const db = await openDatabase(fixture.config);
  try {
    const { id, ...fields } = audienceInput;
    for (let index = 0; index < 501; index += 1) {
      await upsertOverlayRecord(db, {
        ownerKey: 'local', overlayId: 'outreach', recordType: 'audience', scopeKey: `audience-${index}`,
        data: { ...fields, name: `Audience ${index}`, revision: 1, status: 'active' },
      });
    }
    assert.equal((await buildOutreachPayload(fixture.config, db)).audiences.length, 501);
  } finally { db.raw.close(); await fs.rm(fixture.root, { recursive: true, force: true }); }
});

async function createFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-outreach-'));
  const brainHome = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(brainHome, {
    env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') },
  });
  for (const [slug, body] of [
    ['people/alice', '---\ntitle: Alice\ntype: people\n---\n# Alice\n\nInvestor.\n'],
    ['people/bob', '---\ntitle: Bob\ntype: people\n---\n# Bob\n'],
    ['concepts/investing', '# Investing\n'],
    ['people/.raw/alice', '# Alice source\n'],
  ]) {
    const file = path.join(brainHome, `${slug}.md`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  return { root, config, personPath: path.join(brainHome, 'people/alice.md') };
}
