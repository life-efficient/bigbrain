import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase, listPages } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import { createOutreachAudience } from '../../src/bigbrain/overlays/outreach.js';
import { createOutreachCandidate, resolveOutreachCandidate, buildCandidatePayload } from '../../src/bigbrain/overlays/outreach-candidates.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-candidates-'));
  const home = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(home, { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  await fs.mkdir(path.join(home, 'people'), { recursive: true });
  await fs.mkdir(path.join(home, 'organizations'), { recursive: true });
  await fs.writeFile(path.join(home, 'people/alice.md'), '---\ntitle: Alice Smith\naliases: [Alice Jones]\ncontact_channels:\n  - type: linkedin\n    value: https://www.linkedin.com/in/alice-smith/\n---\n# Alice\n');
  await fs.writeFile(path.join(home, 'organizations/acme.md'), '---\ntitle: Acme\n---\n# Acme\n');
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  const db = await openDatabase(config);
  await createOutreachAudience(db, { id: 'riyadh', name: 'Riyadh', description: 'Riyadh investors' });
  return { db, home, cleanup: async () => { db.raw.close(); await fs.rm(root, { recursive: true, force: true }); } };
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
