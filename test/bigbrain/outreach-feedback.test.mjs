import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import {
  buildOutreachPayload, createOutreachAudience, addOutreachProspect, reviewOutreachProspect,
  createOutreachTemplate, updateOutreachTemplate, sampleOutreachMessage, cancelOutreachMessage,
  createOutreachAnnotation, updateOutreachAnnotationStatus,
} from '../../src/bigbrain/overlays/outreach.js';
import { handleOutreachRequest } from '../../src/bigbrain/overlays/outreach-http.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-outreach-feedback-'));
  const brainHome = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(brainHome, {
    env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') },
  });
  await fs.mkdir(path.join(brainHome, 'people'), { recursive: true });
  await fs.writeFile(path.join(brainHome, 'people/alice.md'), '---\ntitle: Alice\ntype: people\nsummary: Investment partner based in Example City.\n---\n# Alice\n');
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  const db = await openDatabase(config);
  t.after(async () => { db.raw.close(); await fs.rm(root, { recursive: true, force: true }); });
  const audience = await createOutreachAudience(db, { id: 'investors', name: 'Investors', description: 'Investment decision makers.' });
  const other = await createOutreachAudience(db, { id: 'other', name: 'Other investors', description: 'Other investment decision makers.' });
  const prospect = await addOutreachProspect(db, { audience_id: audience.id, page_slug: 'people/alice', fit_reason: 'Documented investing role.', source_url: 'https://example.com/alice' });
  const qualified = await reviewOutreachProspect(db, { id: prospect.id, expected_revision: 1, status: 'qualified' });
  const template = await createOutreachTemplate(db, { id: 'intro', audience_id: audience.id, name: 'Introduction', body: 'Hello 👋, let’s connect.', channel: 'linkedin' });
  return { root, brainHome, config, db, audience, other, prospect: qualified, template };
}

function annotation(target, overrides = {}) {
  return {
    id: 'feedback-1', target_type: 'template', target_id: target.id, expected_revision: target.revision,
    field: 'body', source_text: target.body, quote: '👋', start: 6, end: 8, body: 'Keep the opening more formal.',
    ...overrides,
  };
}

async function sample(db, prospect, id = 'draft') {
  return sampleOutreachMessage(db, { id, prospect_id: prospect.id, channel: 'linkedin' });
}

test('Anchored feedback persists exact source and version, supports safe retries and owner isolation', async (t) => {
  const { db, config, template } = await setup(t);
  const input = annotation(template);
  const result = await createOutreachAnnotation(db, input);
  assert.equal(result.quote, '👋');
  assert.equal(result.source_text.slice(result.start, result.end), result.quote);
  assert.equal(result.target_revision, 1);
  assert.equal(result.template_revision, 1);
  assert.deepEqual(await createOutreachAnnotation(db, input), result);
  await assert.rejects(() => createOutreachAnnotation(db, { ...input, body: 'Different comment.' }), { statusCode: 409 });
  await updateOutreachTemplate(db, { id: template.id, expected_revision: 1, body: 'A new opening.' });
  assert.deepEqual(await createOutreachAnnotation(db, input), result, 'a retry retains its original source after edits');
  const reopened = await openDatabase(config);
  try {
    assert.deepEqual((await buildOutreachPayload(config, reopened)).annotations[0], result);
    assert.equal((await buildOutreachPayload(config, reopened, { actor: { email: 'other@example.com' } })).annotations.length, 0);
  } finally { reopened.raw.close(); }
});

test('Feedback rejects stale, forged or out-of-range selected text and unavailable targets', async (t) => {
  const { db, template, prospect } = await setup(t);
  for (const changes of [{ start: -1 }, { end: 99 }, { start: 6.2 }, { quote: 'not the quote' }, { source_text: 'Other source text' }, { field: 'unknown' }]) {
    await assert.rejects(() => createOutreachAnnotation(db, annotation(template, changes)), { statusCode: 400 });
  }
  await assert.rejects(() => createOutreachAnnotation(db, annotation(template, { expected_revision: 2 })), { statusCode: 409 });
  await assert.rejects(() => createOutreachAnnotation(db, annotation(template, { target_id: 'missing' })), { statusCode: 404 });
  await assert.rejects(() => createOutreachAnnotation(db, annotation(template, { source_text: 'Hello 👋, changed source.' })), { statusCode: 409 });
  await assert.rejects(() => createOutreachAnnotation(db, {
    id: 'stale-summary', target_type: 'prospect', target_id: prospect.id, expected_revision: prospect.revision,
    field: 'summary', source_text: 'Outdated profile summary.', quote: 'Outdated', start: 0, end: 8, body: 'Please update this.',
  }), { statusCode: 409 });
});

test('Future drafts retain relevant feedback without inserting guidance into outbound messages', async (t) => {
  const { db, config, template, prospect, audience, other } = await setup(t);
  const comment = await createOutreachAnnotation(db, annotation(template));
  const audienceComment = await createOutreachAnnotation(db, {
    id: 'audience-note', target_type: 'audience', target_id: audience.id, expected_revision: audience.revision,
    field: 'description', source_text: audience.description, quote: 'Investment', start: 0, end: 10, body: 'Use a specific opening.',
  });
  await createOutreachAnnotation(db, {
    id: 'unrelated-note', target_type: 'audience', target_id: other.id, expected_revision: other.revision,
    field: 'description', source_text: other.description, quote: 'Other', start: 0, end: 5, body: 'Unrelated guidance.',
  });
  const draft = await sample(db, prospect);
  assert.equal(draft.message, template.body);
  const draftNote = await createOutreachAnnotation(db, annotation(template, {
    id: 'draft-note', target_type: 'message', target_id: draft.id, expected_revision: draft.revision,
    field: 'message', source_text: draft.message, body: 'Make future drafts more concise.',
  }));
  assert.equal(draftNote.source_text, draft.message);
  await updateOutreachAnnotationStatus(db, { id: draftNote.id, expected_revision: draftNote.revision, status: 'resolved' });
  assert.deepEqual(new Set(draft.feedback_context.map((row) => row.id)), new Set([comment.id, audienceComment.id]));
  const resolved = await updateOutreachAnnotationStatus(db, { id: comment.id, expected_revision: comment.revision, status: 'resolved' });
  await assert.rejects(() => updateOutreachAnnotationStatus(db, { id: comment.id, expected_revision: 1, status: 'active' }), { statusCode: 409 });
  const payload = await buildOutreachPayload(config, db);
  assert.deepEqual(payload.audiences.find((row) => row.id === audience.id).applicable_feedback.map((row) => row.id), [audienceComment.id], 'new template editor receives audience writing guidance');
  assert.equal(payload.messages[0].feedback_context.length, 2, 'prepared context is immutable');
  assert.deepEqual(payload.messages[0].applicable_feedback.map((row) => row.id), [audienceComment.id]);
  await cancelOutreachMessage(db, { id: draft.id, expected_revision: draft.revision });
  const next = await sample(db, prospect, 'new-draft');
  assert.deepEqual(next.feedback_context.map((row) => row.id), [audienceComment.id]);
  assert.equal(resolved.status, 'resolved');
});

test('Profile feedback follows the canonical person across audiences and leaves the person page untouched', async (t) => {
  const { db, config, brainHome, prospect, other } = await setup(t);
  const before = await fs.readFile(path.join(brainHome, 'people/alice.md'), 'utf8');
  const payload = await buildOutreachPayload(config, db);
  const summary = payload.prospects[0].person.summary;
  const result = await createOutreachAnnotation(db, {
    id: 'profile-note', target_type: 'prospect', target_id: prospect.id, expected_revision: prospect.revision,
    field: 'summary', source_text: summary, quote: summary, start: 0, end: summary.length, body: 'Confirm the current role before personalizing.',
  });
  const another = await addOutreachProspect(db, { audience_id: other.id, page_slug: 'people/alice', fit_reason: 'Also fits.', source_url: 'https://example.com/alice' });
  const updated = await buildOutreachPayload(config, db);
  assert.equal(updated.prospects.find((row) => row.id === another.id).applicable_feedback[0].id, result.id);
  assert.equal(await fs.readFile(path.join(brainHome, 'people/alice.md'), 'utf8'), before);
});

test('HTTP annotation actions return fresh payload and require POST', async (t) => {
  const { db, config, template } = await setup(t);
  const url = new URL('http://localhost/api/overlays/outreach/annotations');
  await assert.rejects(() => handleOutreachRequest(config, db, { method: 'GET' }, url), { statusCode: 405 });
  const payload = await handleOutreachRequest(config, db, { method: 'POST' }, url, { readJsonRequest: async () => annotation(template) });
  assert.equal(payload.annotations.length, 1);
  assert.equal(payload.templates[0].applicable_feedback.length, 1);
  const result = await handleOutreachRequest(config, db, { method: 'POST' }, new URL(`${url}/status`), {
    readJsonRequest: async () => ({ id: 'feedback-1', expected_revision: 1, status: 'resolved' }),
  });
  assert.equal(result.annotations[0].status, 'resolved');
  assert.equal(result.templates[0].applicable_feedback.length, 0);
});
