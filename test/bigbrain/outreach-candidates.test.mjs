import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase, listPages } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import { createOutreachAudience } from '../../src/bigbrain/overlays/outreach.js';
import { handleOutreachRequest } from '../../src/bigbrain/overlays/outreach-http.js';
import { createOutreachCandidate, resolveOutreachCandidate, updateOutreachCandidateDraft, buildCandidatePayload } from '../../src/bigbrain/overlays/outreach-candidates.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-candidates-'));
  const home = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(home, { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  await fs.mkdir(path.join(home, 'people'), { recursive: true });
  await fs.mkdir(path.join(home, 'organizations'), { recursive: true });
  await fs.mkdir(path.join(home, 'meetings'), { recursive: true });
  await fs.writeFile(path.join(home, 'meetings/research-note.md'), '---\ntitle: Research discussion\nsummary: Discussion mentioning Alice, participation unconfirmed.\n---\n# Research discussion\nReference to [[people/alice|Alice Smith]]; this is not proof she attended.\n');
  await fs.writeFile(path.join(home, 'people/alice.md'), '---\ntitle: Alice Smith\naliases: [Alice Jones]\ncontact_channels:\n  - type: linkedin\n    value: https://www.linkedin.com/in/alice-smith/\n---\n# Alice\n');
  await fs.writeFile(path.join(home, 'organizations/acme.md'), '---\ntitle: Acme\n---\n# Acme\n');
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  const db = await openDatabase(config);
  await createOutreachAudience(db, { id: 'riyadh', name: 'Riyadh', description: 'Riyadh investors' });
  return { db, home, config, cleanup: async () => { db.raw.close(); await fs.rm(root, { recursive: true, force: true }); } };
}
const discovery = { id: 'new-person', kind: 'people', audience_id: 'riyadh', name: 'New Person', role: 'CIO', organization_name: 'Acme', location: 'Riyadh', source_url: 'https://example.com/team', fit_reason: 'Current CIO based in Riyadh' };

test('Candidates stage before canonical pages and preserve explicit approval before linking', async () => {
  const f = await fixture();
  try {
    const before = await listPages(f.db);
    const staged = await createOutreachCandidate(f.db, discovery);
    assert.equal(staged.status, 'pending');
    assert.equal((await createOutreachCandidate(f.db, discovery)).revision, 1);
    assert.deepEqual(await listPages(f.db), before);
    const approved = await resolveOutreachCandidate(f.db, { id: staged.id, expected_revision: 1, decision: 'approve_new', resolution_note: 'Verified new person and source; approve page creation.' });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.page_slug, '');
    assert.deepEqual(await listPages(f.db), before, 'Approval does not bypass owning Brain page creation');
    const linked = await resolveOutreachCandidate(f.db, { id: staged.id, expected_revision: 2, decision: 'link', page_slug: 'people/alice', resolution_note: 'After additional identity review this is Alice.' });
    assert.equal(linked.status, 'linked');
    assert.equal(linked.history[0].decision, 'approve_new');
    assert.equal(linked.history[1].page_slug, 'people/alice');
    assert.equal((await buildCandidatePayload(f.db))[0].page_slug, 'people/alice');
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: staged.id, expected_revision: 3, decision: 'reject', resolution_note: 'Reject' }), { statusCode: 409 });
  } finally { await f.cleanup(); }
});

test('Matching uses aliases and exact personal routes, blocks duplicate creation and requires dismissal evidence', async () => {
  const f = await fixture();
  try {
    await createOutreachCandidate(f.db, { ...discovery, name: 'Alice Jones' });
    let [candidate] = await buildCandidatePayload(f.db);
    assert.deepEqual(candidate.matches[0].reasons, ['alias']);
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: candidate.id, expected_revision: 1, decision: 'approve_new', resolution_note: 'Approve' }), { statusCode: 409 });
    await resolveOutreachCandidate(f.db, { id: candidate.id, expected_revision: 1, decision: 'approve_new', resolution_note: 'Distinct identity verified', match_dismissal_note: 'Same name, different current organization and identity evidence.' });
    await createOutreachCandidate(f.db, { ...discovery, id: 'contact-match', name: 'A Different Spelling', contact_channels: [{ channel: 'linkedin', value: 'https://sa.linkedin.com/in/alice-smith' }] });
    candidate = (await buildCandidatePayload(f.db)).find(item => item.id === 'contact-match');
    assert.ok(candidate.matches[0].reasons.includes('contact'));
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: candidate.id, expected_revision: 1, decision: 'approve_new', resolution_note: 'Approve', match_dismissal_note: 'Ignore duplicate' }), { statusCode: 409 });
    const linked = await resolveOutreachCandidate(f.db, { id: candidate.id, expected_revision: 1, decision: 'link', page_slug: 'people/alice', resolution_note: 'Exact personal URL confirmed.' });
    assert.equal(linked.page_slug, 'people/alice');
  } finally { await f.cleanup(); }
});

test('Candidate owner, revision, kind, evidence and URL validation reject unsafe changes', async () => {
  const f = await fixture();
  try {
    await createOutreachCandidate(f.db, discovery);
    assert.deepEqual(await buildCandidatePayload(f.db, { actor: { email: 'other@example.com' } }), []);
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: discovery.id, expected_revision: 1, decision: 'reject', resolution_note: 'Reject' }, { actor: { email: 'other@example.com' } }), { statusCode: 404 });
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: discovery.id, expected_revision: 3, decision: 'reject', resolution_note: 'Reject' }), { statusCode: 409 });
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: discovery.id, expected_revision: 1, decision: 'link', page_slug: 'organizations/acme', resolution_note: 'Matches firm' }), { statusCode: 400 });
    await assert.rejects(() => resolveOutreachCandidate(f.db, { id: discovery.id, expected_revision: 1, decision: 'reject' }), { statusCode: 400 });
    await assert.rejects(() => createOutreachCandidate(f.db, { ...discovery, id: 'unsafe', source_url: 'javascript:alert(1)' }), { statusCode: 400 });
    await assert.rejects(() => createOutreachCandidate(f.db, { ...discovery, id: 'unsafe', contact_channels: [{ channel: 'linkedin', value: 'https://linkedin.com/company/acme' }] }), { statusCode: 400 });
    await assert.rejects(() => createOutreachCandidate(f.db, { ...discovery, name: 'Replace existing' }), { statusCode: 409 });
  } finally { await f.cleanup(); }
});


test('Candidate HTTP flow links existing pages into owner-local outreach and exposes attributed context', async () => {
  const f = await fixture();
  const call = (route, method = 'GET', body = {}, actor = null) => handleOutreachRequest(f.config, f.db, { method }, new URL('http://localhost/api/overlays/outreach' + route), { actor, readJsonRequest: async () => body });
  try {
    const before = await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8');
    const staged = await call('/candidates', 'POST', { ...discovery, name: 'Alice Smith' });
    assert.equal(staged.candidates[0].status, 'pending');
    assert.equal(staged.people.length, 0, 'Staging does not enroll a canonical person');
    assert.equal(staged.candidates[0].matches[0].page_slug, 'people/alice');
    const resolved = await call('/candidates/resolve', 'POST', { id: discovery.id, expected_revision: 1, decision: 'link', page_slug: 'people/alice', resolution_note: 'Reviewed current organization, role and canonical identity evidence.' });
    assert.equal(resolved.candidates[0].status, 'linked');
    assert.equal(resolved.people[0].page_slug, 'people/alice');
    assert.equal(resolved.prospects[0].page_slug, 'people/alice');
    assert.equal(resolved.prospects[0].status, 'pending', 'Identity matching is not qualification approval');
    assert.equal(resolved.prospects[0].fit_reason, discovery.fit_reason);
    const linkedCandidate = resolved.candidates[0];
    const summarized = await call('/candidates/update_summary', 'POST', { id: linkedCandidate.id, expected_revision: linkedCandidate.revision, summary: 'Current investment lead at Acme.' });
    assert.equal(summarized.candidates[0].summary, 'Current investment lead at Acme.');
    assert.equal(summarized.candidates[0].status, linkedCandidate.status);
    assert.equal(summarized.candidates[0].fit_reason, linkedCandidate.fit_reason);
    assert.deepEqual(summarized.candidates[0].history, linkedCandidate.history);
    const context = await call('/context?page_slug=people/alice');
    assert.equal(context.page_slug, 'people/alice');
    assert.equal(context.sources[0].page_slug, 'people/alice');
    assert.ok(context.sources.some(source => source.page_slug === 'meetings/research-note'));
    assert.equal(context.coverage.external_conversations_checked, false);
    assert.ok(context.warnings.some(warning => warning.includes('do not establish a personal relationship')));
    assert.equal(context.outreach.prospects.length, 1);
    await call('/templates', 'POST', { id: 'intro', audience_id: 'riyadh', name: 'Introduction', channel: 'linkedin', body: 'Hello Alice, would you like to connect?' });
    const prospect = resolved.prospects[0];
    await call('/prospects/review', 'POST', { id: prospect.id, expected_revision: prospect.revision, status: 'qualified', review_note: 'Role and location checked against current evidence.' });
    const sampled = await call('/messages/sample', 'POST', { id: 'draft-context', prospect_id: prospect.id, channel: 'linkedin' });
    const draft = sampled.messages[0];
    assert.ok(draft.brain_context.sources.some(source => source.page_slug === 'meetings/research-note'));
    assert.equal(draft.message, 'Hello Alice, would you like to connect?', 'Internal context is not concatenated into outbound copy');
    await fs.appendFile(path.join(f.home, 'meetings/research-note.md'), '\nAdditional attributed relationship evidence for review.\n');
    await syncBrain({ config: f.config, apiKey: null });
    const approved = await call('/messages/approve', 'POST', { id: draft.id, expected_revision: draft.revision });
    const approvedDraft = approved.messages[0];
    assert.equal(approvedDraft.status, 'draft');
    assert.equal(approvedDraft.approved_message, draft.message);
    assert.equal(approvedDraft.brain_context.snapshot_id, draft.brain_context.snapshot_id, 'Preparation snapshot remains immutable');
    assert.notEqual(approvedDraft.approved_brain_context.snapshot_id, draft.brain_context.snapshot_id, 'Approval captures refreshed canonical context');
    assert.equal(approvedDraft.approved_brain_context.coverage.external_conversations_checked, false);
    const other = { email: 'other@example.com' };
    assert.equal((await call('', 'GET', {}, other)).candidates.length, 0);
    assert.equal((await call('', 'GET', {}, other)).people.length, 0);
    assert.equal((await call('/context?page_slug=people/alice', 'GET', {}, other)).outreach.prospects.length, 0);
    assert.equal(await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8'), before, 'Staging and linking preserve canonical source files');
    await assert.rejects(() => call('/candidates'), { statusCode: 405 });
    await assert.rejects(() => call('/candidates/resolve'), { statusCode: 405 });
    await assert.rejects(() => call('/context?page_slug=people/alice', 'POST'), { statusCode: 405 });
    await assert.rejects(() => call('/candidates/resolve', 'POST', { id: discovery.id, expected_revision: 2, decision: 'reject', resolution_note: 'Reject' }, other), { statusCode: 404 });
  } finally { await f.cleanup(); }
});

test('Personalized staged draft persists before page creation without approving identity or delivery', async () => {
  const f = await fixture();
  try {
    const before = await listPages(f.db);
    const staged = await createOutreachCandidate(f.db, discovery);
    const input = { id: staged.id, expected_revision: staged.revision, channel: 'linkedin', message: ' Hello New Person,\nWould you be open to a conversation? ' };
    const draft = await updateOutreachCandidateDraft(f.db, input);
    assert.equal(draft.draft_message, input.message);
    assert.equal(draft.status, 'pending');
    assert.equal(draft.page_slug, '');
    assert.deepEqual(await listPages(f.db), before);
    assert.equal((await updateOutreachCandidateDraft(f.db, { ...input, expected_revision: draft.revision })).revision, draft.revision);
    await assert.rejects(() => updateOutreachCandidateDraft(f.db, input), { statusCode: 409 });
    await assert.rejects(() => updateOutreachCandidateDraft(f.db, { ...input, expected_revision: draft.revision }, { actor: { email: 'other@example.com' } }), { statusCode: 404 });
    const rejected = await resolveOutreachCandidate(f.db, { id: draft.id, expected_revision: draft.revision, decision: 'reject', resolution_note: 'Outside audience.' });
    await assert.rejects(() => updateOutreachCandidateDraft(f.db, { ...input, expected_revision: rejected.revision }), { statusCode: 409 });
  } finally { await f.cleanup(); }
});
