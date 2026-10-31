import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import {
  buildOutreachPayload, createOutreachAudience, updateOutreachAudience, addOutreachProspect, reviewOutreachProspect,
  createOutreachTemplate, updateOutreachTemplate, sampleOutreachMessage, approveOutreachMessage, recordOutreachSent, reviewOutreachResponse, cancelOutreachMessage,
} from '../../src/bigbrain/overlays/outreach.js';

import { handleOutreachRequest } from '../../src/bigbrain/overlays/outreach-http.js';

const now = '2026-10-31T12:00:00Z';
const options = { now };
const preparationOptions = { now: '2026-10-31T09:00:00Z' };
const audience = { id: 'investors', name: 'Investors', description: 'Principal investment decision makers.' };
const template = { id: 'intro', audience_id: audience.id, name: 'Introduction', body: ' Hello,\n\nLet’s connect.\n', channel: 'linkedin' };
const sentInput = { message: '  Hello Alice,\n\nLet’s connect.\n  ', recipient_url: 'https://www.linkedin.com/in/alice/', thread_url: 'https://www.linkedin.com/messaging/thread/abc/', sent_at: '2026-10-31T10:00:00Z', send_evidence: 'Confirmed sent message in the conversation.' };

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-outreach-messages-'));
  const brainHome = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(brainHome, {
    env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') },
  });
  await fs.mkdir(path.join(brainHome, 'people'), { recursive: true });
  for (const name of ['alice', 'bob', 'cara', 'dan']) {
    await fs.writeFile(path.join(brainHome, 'people', `${name}.md`), `---\ntitle: ${name}\ntype: people\n---\n# ${name}\n`);
  }
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  const db = await openDatabase(config);
  t.after(async () => { db.raw.close(); await fs.rm(root, { recursive: true, force: true }); });
  await createOutreachAudience(db, audience, options);
  const prospects = {};
  for (const name of ['alice', 'bob', 'cara', 'dan']) {
    const row = await addOutreachProspect(db, { audience_id: audience.id, page_slug: `people/${name}`, fit_reason: 'Documented investing role.', source_url: `https://example.com/${name}` }, options);
    prospects[name] = await reviewOutreachProspect(db, { id: row.id, expected_revision: row.revision, status: 'qualified' }, options);
  }
  await createOutreachTemplate(db, template, options);
  return { db, config, prospects };
}

async function draft(db, prospects, person = 'alice', id = `draft-${person}`, channel = 'linkedin') {
  return sampleOutreachMessage(db, { id, prospect_id: prospects[person].id, channel }, preparationOptions);
}
async function sent(db, prospects, person = 'alice') {
  const row = await draft(db, prospects, person);
  return recordOutreachSent(db, { id: row.id, expected_revision: row.revision, ...sentInput }, options);
}
async function review(db, row, outcome, extra = {}) {
  return reviewOutreachResponse(db, { id: row.id, expected_revision: row.revision, outcome, checked_at: '2026-10-31T11:00:00Z', evidence_url: sentInput.thread_url, ...extra }, options);
}

test('Sampling uses only active audience/channel templates and preserves its snapshot on retries and edits', async (t) => {
  const { db, config, prospects } = await setup(t);
  await createOutreachTemplate(db, { ...template, id: 'second', name: 'Second', body: 'Another introduction.' }, options);
  await createOutreachTemplate(db, { ...template, id: 'paused', status: 'paused' }, options);
  await createOutreachTemplate(db, { ...template, id: 'email', channel: 'email' }, options);
  await createOutreachAudience(db, { ...audience, id: 'other' }, options);
  await createOutreachTemplate(db, { ...template, id: 'other', audience_id: 'other' }, options);
  const row = await draft(db, prospects);
  assert.ok(['intro', 'second'].includes(row.template_id));
  assert.equal(row.template_revision, 1);
  assert.equal(row.message, row.template_body);
  await updateOutreachTemplate(db, { id: row.template_id, expected_revision: 1, body: 'Changed later', name: 'Edited', status: 'paused' }, options);
  await updateOutreachAudience(db, { id: audience.id, expected_revision: 1, status: 'paused' }, options);
  const retry = await draft(db, prospects);
  assert.deepEqual(retry, row, 'retry does not resample, refresh snapshot or fail after pausing');
  await assert.rejects(() => draft(db, prospects, 'bob', row.id), { statusCode: 409 });
  await assert.rejects(() => draft(db, prospects, 'bob'), { statusCode: 409 });
  const payload = await buildOutreachPayload(config, db);
  assert.equal(payload.messages[0].person.slug, 'people/alice');
  assert.equal(payload.messages[0].template_body, row.template_body);
  assert.equal(payload.template_stats.find((entry) => entry.template_id === row.template_id && entry.template_revision === 1).sent, 0);
});

test('Priority audiences persist and remain eligible for prospecting and message preparation', async (t) => {
  const { db, config, prospects } = await setup(t);
  const priority = await updateOutreachAudience(db, { id: audience.id, expected_revision: 1, status: 'priority' }, options);
  assert.equal(priority.status, 'priority');
  const added = await addOutreachProspect(db, { audience_id: audience.id, page_slug: 'people/alice', fit_reason: 'Documented investing role.', source_url: 'https://example.com/alice' }, options);
  assert.equal(added.id, prospects.alice.id);
  assert.equal((await draft(db, prospects)).status, 'draft');
  const secondConnection = await openDatabase(config);
  try {
    assert.equal((await buildOutreachPayload(config, secondConnection)).audiences[0].status, 'priority');
  } finally { secondConnection.raw.close(); }
  const created = await createOutreachAudience(db, { ...audience, id: 'new-priority', status: 'priority' }, options);
  assert.equal(created.status, 'priority');
  const newProspect = await addOutreachProspect(db, { audience_id: created.id, page_slug: 'people/bob', fit_reason: 'Documented investing role.', source_url: 'https://example.com/bob' }, options);
  assert.equal(newProspect.status, 'pending');
});

test('Initial contact deduplication crosses audiences and cancelled drafts can be replaced', async (t) => {
  const { db, prospects } = await setup(t);
  const first = await draft(db, prospects);
  await createOutreachAudience(db, { ...audience, id: 'other' }, options);
  const match = await addOutreachProspect(db, { audience_id: 'other', page_slug: 'people/alice', fit_reason: 'Also fits this audience.', source_url: 'https://example.com/alice' }, options);
  await reviewOutreachProspect(db, { id: match.id, expected_revision: 1, status: 'qualified' }, options);
  await createOutreachTemplate(db, { ...template, id: 'other', audience_id: 'other' }, options);
  await assert.rejects(() => sampleOutreachMessage(db, { id: 'new-audience-draft', prospect_id: match.id, channel: 'linkedin' }, preparationOptions), { statusCode: 409 });
  const cancelled = await cancelOutreachMessage(db, { id: first.id, expected_revision: 1 }, options);
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(() => recordOutreachSent(db, { id: first.id, expected_revision: 2, ...sentInput }, options), { statusCode: 409 });
  const replacement = await sampleOutreachMessage(db, { id: 'new-audience-draft', prospect_id: match.id, channel: 'linkedin' }, preparationOptions);
  assert.equal(replacement.status, 'draft');
  const confirmed = await recordOutreachSent(db, { id: replacement.id, expected_revision: 1, ...sentInput }, options);
  await assert.rejects(() => cancelOutreachMessage(db, { id: confirmed.id, expected_revision: confirmed.revision }, options), { statusCode: 409 });
  await assert.rejects(() => draft(db, prospects, 'alice', 'third-draft'), { statusCode: 409 });
});

test('Confirmed sends preserve exact text, survive reopening and reject replacements or stale changes', async (t) => {
  const { db, config, prospects } = await setup(t);
  const row = await sent(db, prospects);
  assert.equal(row.message, sentInput.message);
  assert.equal(row.template_body, template.body);
  assert.equal(row.revision, 2);
  assert.deepEqual(await recordOutreachSent(db, { id: row.id, expected_revision: 1, ...sentInput }, options), row);
  await assert.rejects(() => recordOutreachSent(db, { id: row.id, expected_revision: 2, ...sentInput, message: sentInput.message.trim() }, options), { statusCode: 409 });
  await updateOutreachTemplate(db, { id: template.id, expected_revision: 1, body: 'New template body.' }, options);
  const secondConnection = await openDatabase(config);
  try {
    const stored = (await buildOutreachPayload(config, secondConnection)).messages[0];
    assert.equal(stored.message, sentInput.message);
    assert.equal(stored.template_body, template.body);
    assert.equal(stored.template_revision, 1);
  } finally { secondConnection.raw.close(); }
  await assert.rejects(() => review(db, { ...row, revision: 1 }, 'no_reply'), { statusCode: 409 });
});

test('Response evidence appends history without downgrading a confirmed reply', async (t) => {
  const { db, config, prospects } = await setup(t);
  let row = await sent(db, prospects);
  row = await review(db, row, 'unavailable', { notes: 'Conversation could not be opened.' });
  assert.equal(row.response_status, 'unchecked');
  row = await review(db, row, 'no_reply');
  assert.equal(row.response_status, 'no_reply');
  row = await review(db, row, 'unavailable');
  assert.equal(row.response_status, 'no_reply');
  row = await review(db, row, 'replied', { response_at: '2026-10-31T10:30:00Z', response_text: '  Yes, happy to connect.\n' });
  row = await review(db, row, 'no_reply');
  row = await review(db, row, 'unavailable');
  assert.equal(row.response_status, 'replied');
  assert.equal(row.reviews.length, 6);
  assert.equal(row.reviews[3].response_text, '  Yes, happy to connect.\n');
  const payload = await buildOutreachPayload(config, db);
  const stats = payload.template_stats[0];
  assert.deepEqual({ sent: stats.sent, replied: stats.replied, no_reply: stats.no_reply, unchecked: stats.unchecked, reviewed: stats.reviewed, reply_rate: stats.reply_rate }, { sent: 1, replied: 1, no_reply: 0, unchecked: 0, reviewed: 1, reply_rate: 1 });
});

test('Reply rates exclude unchecked and unavailable sends and remain separated by sampled revision', async (t) => {
  const { db, config, prospects } = await setup(t);
  await review(db, await sent(db, prospects, 'alice'), 'replied');
  await review(db, await sent(db, prospects, 'bob'), 'no_reply');
  await review(db, await sent(db, prospects, 'cara'), 'unavailable');
  await updateOutreachTemplate(db, { id: template.id, expected_revision: 1, body: 'Version two' }, options);
  await sent(db, prospects, 'dan');
  const stats = (await buildOutreachPayload(config, db)).template_stats;
  const v1 = stats.find((row) => row.template_revision === 1);
  const v2 = stats.find((row) => row.template_revision === 2);
  assert.equal(v1.sent, 3);
  assert.equal(v1.reviewed, 2);
  assert.equal(v1.unchecked, 1);
  assert.equal(v1.reply_rate, 0.5);
  assert.equal(v2.sent, 1);
  assert.equal(v2.reviewed, 0);
  assert.equal(v2.reply_rate, null);
});

test('Message mutations validate evidence, dates, qualified prospects and owner boundaries', async (t) => {
  const { db, config, prospects } = await setup(t);
  const row = await draft(db, prospects);
  const stranger = { ...options, actor: { email: 'other@example.com' } };
  await assert.rejects(() => sampleOutreachMessage(db, { id: row.id, prospect_id: prospects.alice.id, channel: 'linkedin' }, stranger), { statusCode: 404 });
  await assert.rejects(() => recordOutreachSent(db, { id: row.id, expected_revision: 1, ...sentInput }, stranger), { statusCode: 404 });
  assert.deepEqual((await buildOutreachPayload(config, db, stranger)).messages, []);
  await assert.rejects(() => updateOutreachTemplate(db, { id: template.id, expected_revision: 1, body: 'Hijack' }, stranger), { statusCode: 404 });
  await assert.rejects(() => review(db, row, 'no_reply'), { statusCode: 409 });
  for (const patch of [{ sent_at: null }, { sent_at: true }, { sent_at: '2026-02-30T10:00:00Z' }, { sent_at: '2026-10-31T10:00:00' }, { sent_at: '2026-10-31T08:59:00Z' }, { sent_at: '2026-11-01T12:00:00Z' }, { send_evidence: '' }, { message: ' ' }, { recipient_url: 'javascript:alert(1)' }]) {
    await assert.rejects(() => recordOutreachSent(db, { id: row.id, expected_revision: 1, ...sentInput, ...patch }, options), { statusCode: 400 });
  }
  const confirmed = await recordOutreachSent(db, { id: row.id, expected_revision: 1, ...sentInput }, options);
  for (const patch of [{ checked_at: null }, { checked_at: '2026-10-31T09:00:00Z' }, { checked_at: '2026-11-01T10:00:00Z' }, { evidence_url: '' }, { response_at: '2026-10-31T09:59:00Z' }, { response_at: '2026-10-31T11:01:00Z' }]) {
    await assert.rejects(() => review(db, confirmed, 'replied', patch), { statusCode: 400 });
  }
  const checked = await review(db, confirmed, 'no_reply');
  await assert.rejects(() => review(db, checked, 'no_reply', { checked_at: '2026-10-31T10:30:00Z' }), { statusCode: 400 });
  await reviewOutreachProspect(db, { id: prospects.bob.id, expected_revision: prospects.bob.revision, status: 'pending' }, options);
  await assert.rejects(() => draft(db, prospects, 'bob'), { statusCode: 409 });
  await assert.rejects(() => draft(db, prospects, 'cara', 'email-draft', 'email'), { statusCode: 409 });
  await createOutreachTemplate(db, { ...template, id: 'email', channel: 'email' }, options);
  const email = await draft(db, prospects, 'cara', 'email-draft', 'email');
  const logged = await recordOutreachSent(db, { id: email.id, expected_revision: 1, ...sentInput, recipient_url: 'mailto:cara@example.com' }, options);
  assert.equal(logged.recipient_url, 'cara@example.com');
  const emailTwo = await draft(db, prospects, 'dan', 'email-two', 'email');
  await assert.rejects(() => recordOutreachSent(db, { id: emailTwo.id, expected_revision: 1, ...sentInput, recipient_url: 'https://example.com' }, options), { statusCode: 400 });
  await createOutreachAudience(db, { ...audience, id: 'another-audience' }, options);
  await assert.rejects(() => updateOutreachTemplate(db, { id: template.id, expected_revision: 1, audience_id: 'another-audience' }, options), { statusCode: 400 });
});


test('Draft approval persists independently of sending and enforces owner, revision and lifecycle guards', async t => {
  const { db, config, prospects } = await setup(t);
  const row = await draft(db, prospects);
  assert.equal(row.approval_status, 'pending');
  await assert.rejects(() => approveOutreachMessage(db, { id: row.id, expected_revision: row.revision }, { ...options, actor: { email: 'other@example.com' } }), { statusCode: 404 });
  await assert.rejects(() => approveOutreachMessage(db, { id: row.id, expected_revision: 100 }, options), { statusCode: 409 });
  const approved = await approveOutreachMessage(db, { id: row.id, expected_revision: row.revision }, options);
  assert.equal(approved.approval_status, 'approved');
  assert.equal(approved.approved_at, new Date(now).toISOString());
  assert.equal(approved.status, 'draft');
  assert.equal(approved.sent_at, null);
  assert.equal(approved.message, row.message);
  assert.equal(approved.approved_message, row.message);
  assert.equal(approved.revision, row.revision + 1);
  const reopened = await openDatabase(config);
  try {
    const payload = await buildOutreachPayload(config, reopened);
    assert.equal(payload.messages.find(message => message.id === row.id).approval_status, 'approved');
    assert.equal(payload.template_stats.reduce((total, stats) => total + stats.sent, 0), 0);
  } finally { reopened.raw.close(); }
  await assert.rejects(() => approveOutreachMessage(db, { id: row.id, expected_revision: row.revision }, options), { statusCode: 409 });
  assert.deepEqual(await approveOutreachMessage(db, { id: row.id, expected_revision: approved.revision }, options), approved);
  const sent = await recordOutreachSent(db, { id: row.id, expected_revision: approved.revision, ...sentInput }, options);
  assert.equal(sent.approved_message, row.message);
  assert.equal(sent.message, sentInput.message);
  assert.notEqual(sent.message, sent.approved_message);
  await assert.rejects(() => approveOutreachMessage(db, { id: row.id, expected_revision: sent.revision }, options), { statusCode: 409 });
  const cancelledDraft = await draft(db, prospects, 'bob');
  const cancelled = await cancelOutreachMessage(db, { id: cancelledDraft.id, expected_revision: cancelledDraft.revision }, options);
  await assert.rejects(() => approveOutreachMessage(db, { id: cancelled.id, expected_revision: cancelled.revision }, options), { statusCode: 409 });
});


test('Draft approval HTTP requires POST and returns the updated message payload', async t => {
  const { db, config, prospects } = await setup(t);
  const row = await draft(db, prospects);
  const url = new URL('http://localhost/api/overlays/outreach/messages/approve');
  await assert.rejects(() => handleOutreachRequest(config, db, { method: 'GET' }, url), { statusCode: 405 });
  const payload = await handleOutreachRequest(config, db, { method: 'POST' }, url, { readJsonRequest: async () => ({ id: row.id, expected_revision: row.revision }) });
  const approved = payload.messages.find(message => message.id === row.id);
  assert.equal(approved.approval_status, 'approved');
  assert.equal(approved.status, 'draft');
  assert.equal(approved.sent_at, null);
});
