import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { syncBrain } from '../../src/bigbrain/sync.js';
import { buildOutreachPayload, createOutreachAudience, addOutreachProspect, enrollOutreachEntity, setOutreachAffiliation, migrateOutreachEntities } from '../../src/bigbrain/overlays/outreach.js';
import { handleOutreachRequest } from '../../src/bigbrain/overlays/outreach-http.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-entities-'));
  const home = path.join(root, 'brain');
  const { configPath } = await initializeBrainHome(home, { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
  for (const [slug, title] of [['people/alice', 'Alice'], ['organizations/acme', 'Acme'], ['concepts/test', 'Test']]) {
    const file = path.join(home, slug + '.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `---\ntitle: ${title}\nsummary: Canonical ${title} summary.\n---\n# ${title}\n`);
  }
  const config = await loadConfig({ configPath });
  await syncBrain({ config, apiKey: null });
  return { root, home, config, db: await openDatabase(config) };
}
const affiliation = { person_slug: 'people/alice', organization_slug: 'organizations/acme', role: 'Investment director', source_url: 'https://example.com/team' };

test('Outreach page membership hydrates canonical entities and preserves affiliation revisions and history', async () => {
  const f = await fixture();
  try {
    const before = await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8');
    const owner = { actor: { email: 'one@example.com' } };
    const first = await setOutreachAffiliation(f.db, affiliation, owner);
    const again = await setOutreachAffiliation(f.db, affiliation, owner);
    assert.equal(again.revision, 1);
    let payload = await buildOutreachPayload(f.config, f.db, owner);
    assert.equal(payload.people[0].page.title, 'Alice');
    assert.equal(payload.people[0].organizations[0].title, 'Acme');
    assert.equal(payload.organizations[0].people[0].role, 'Investment director');
    assert.equal(payload.organizations[0].people_count, 1);
    assert.equal((await buildOutreachPayload(f.config, f.db)).people.length, 0);
    assert.equal(payload.entity_schema.entity.scope_key, 'canonical_page_slug');
    const raw = JSON.parse(f.db.raw.prepare("SELECT data_json FROM overlay_records WHERE record_type = 'entity' AND scope_key = 'people/alice'").get().data_json);
    assert.deepEqual(raw, { page_slug: 'people/alice', page_type: 'people', revision: 1 });
    await assert.rejects(() => setOutreachAffiliation(f.db, { ...affiliation, role: 'CIO' }, owner), { statusCode: 400 });
    await setOutreachAffiliation(f.db, { ...affiliation, status: 'ended', expected_revision: first.revision }, owner);
    await assert.rejects(() => setOutreachAffiliation(f.db, { ...affiliation, expected_revision: 1 }, owner), { statusCode: 409 });
    payload = await buildOutreachPayload(f.config, f.db, owner);
    assert.equal(payload.organizations[0].people_count, 0);
    assert.equal(payload.people[0].organizations.length, 0);
    assert.equal(payload.affiliations[0].history[0].status, 'active');
    assert.equal(payload.affiliations[0].revision, 2);
    assert.equal(await fs.readFile(path.join(f.home, 'people/alice.md'), 'utf8'), before);
    f.db.raw.prepare("DELETE FROM pages WHERE slug = 'organizations/acme'").run();
    assert.equal((await buildOutreachPayload(f.config, f.db, owner)).organizations[0].page, null);
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});

test('New prospects enroll people; legacy migration is explicit and idempotent, reads stay pure', async () => {
  const f = await fixture();
  try {
    await createOutreachAudience(f.db, { id: 'investors', name: 'Investors', description: 'Investors' });
    await addOutreachProspect(f.db, { audience_id: 'investors', page_slug: 'people/alice', fit_reason: 'Investment mandate', source_url: 'https://example.com/team' });
    let payload = await buildOutreachPayload(f.config, f.db);
    assert.equal(payload.people[0].revision, 1);
    assert.equal(payload.people[0].audiences[0].id, 'investors');
    f.db.raw.prepare("DELETE FROM overlay_records WHERE record_type = 'entity'").run();
    payload = await buildOutreachPayload(f.config, f.db);
    assert.equal(payload.people[0].revision, 0);
    assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM overlay_records WHERE record_type = 'entity'").get().n, 0);
    assert.deepEqual(await migrateOutreachEntities(f.db, {}), { enrolled: 1 });
    assert.deepEqual(await migrateOutreachEntities(f.db, {}), { enrolled: 0 });
    assert.equal((await buildOutreachPayload(f.config, f.db)).organizations.length, 0, 'No inferred employer from a page link or summary');
    await assert.rejects(() => enrollOutreachEntity(f.db, { page_slug: 'concepts/test' }), { statusCode: 400 });
    await assert.rejects(() => setOutreachAffiliation(f.db, { ...affiliation, organization_slug: 'people/alice' }), { statusCode: 400 });
    await assert.rejects(() => setOutreachAffiliation(f.db, { ...affiliation, source_url: 'javascript:alert(1)' }), { statusCode: 400 });
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});

test('Entity HTTP contract exposes canonical choices, membership and sourced affiliations', async () => {
  const f = await fixture();
  const call = (route, method = 'GET', body = {}) => handleOutreachRequest(f.config, f.db, { method }, new URL('http://localhost/api/overlays/outreach' + route), { readJsonRequest: async () => body });
  try {
    assert.equal((await call('/entities/candidates?type=organizations')).pages[0].slug, 'organizations/acme');
    await assert.rejects(() => call('/entities/candidates?type=concepts'), { statusCode: 400 });
    assert.equal((await call('/entities/enroll', 'POST', { page_slug: 'organizations/acme' })).organizations.length, 1);
    assert.equal((await call('/affiliations', 'POST', affiliation)).people.length, 1);
    await assert.rejects(() => call('/entities/enroll'), { statusCode: 405 });
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});

test('Organization review persists notes with revision and owner guards and rejects unavailable qualification', async () => {
  const f = await fixture();
  const owner = { actor: { email: 'one@example.com' } };
  const call = (method, body, options = owner) => handleOutreachRequest(f.config, f.db, { method }, new URL('http://localhost/api/overlays/outreach/entities/review'), { ...options, readJsonRequest: async () => body });
  try {
    const before = await fs.readFile(path.join(f.home, 'organizations/acme.md'), 'utf8');
    await enrollOutreachEntity(f.db, { page_slug: 'organizations/acme' }, owner);
    let organization = (await buildOutreachPayload(f.config, f.db, owner)).organizations[0];
    assert.equal(organization.status, 'pending');
    const input = { page_slug: organization.page_slug, expected_revision: organization.revision, status: 'qualified', review_note: 'Verified mandate and current location.' };
    await assert.rejects(() => call('GET', input), { statusCode: 405 });
    await assert.rejects(() => call('POST', input, { actor: { email: 'two@example.com' } }), { statusCode: 404 });
    organization = (await call('POST', input)).organizations[0];
    assert.equal(organization.status, 'qualified');
    assert.equal(organization.review_note, input.review_note);
    assert.ok(organization.reviewed_at);
    assert.equal(organization.revision, 2);
    await assert.rejects(() => call('POST', input), { statusCode: 409 });
    organization = (await call('POST', { ...input, expected_revision: 2, status: 'pending', review_note: '' })).organizations[0];
    assert.equal(organization.status, 'pending');
    assert.equal(organization.reviewed_at, null);
    assert.equal(await fs.readFile(path.join(f.home, 'organizations/acme.md'), 'utf8'), before);
    await enrollOutreachEntity(f.db, { page_slug: 'people/alice' }, owner);
    await assert.rejects(() => call('POST', { ...input, page_slug: 'people/alice', expected_revision: 1 }), { statusCode: 400 });
    f.db.raw.prepare("DELETE FROM pages WHERE slug = 'organizations/acme'").run();
    await assert.rejects(() => call('POST', { ...input, expected_revision: 3 }), { statusCode: 409 });
    organization = (await call('POST', { ...input, status: 'rejected', expected_revision: 3 })).organizations[0];
    assert.equal(organization.status, 'rejected');
    assert.equal(organization.page, null);
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});

test('Contact routes use attributed personal fields, normalize profiles and exclude unrelated or unsafe links', async () => {
  const { outreachContactChannels } = await import('../../src/bigbrain/overlays/outreach.js');
  const channels = outreachContactChannels({ frontmatter_json: JSON.stringify({
    contact_channels: [{ type: 'linkedin', value: 'https://sa.linkedin.com/in/alice/ar', verified_at: '2026-10-31', primary: true }],
    socials: { x: 'https://twitter.com/Alice_Investor?ref=source' },
    email: 'Alice@Example.com',
    unrelated: 'https://linkedin.com/in/bob/',
  }), compiled_truth: 'LinkedIn: https://www.linkedin.com/in/alice/\n- Email: second@example.com\nMet Bob https://linkedin.com/in/bob/\nSource: https://x.com/someoneelse\nX: https://x.com/home\nLinkedIn: https://linkedin.com/company/acme\nEmail: javascript:alert(1)' },
  [{ source_url: 'https://linkedin.com/in/alice/' }, { source_url: 'https://x.com/alice/status/123' }],
  [{ recipient_url: 'mailto:alice@example.com' }]);
  assert.equal(channels.length, 4);
  assert.equal(channels[0].url, 'https://www.linkedin.com/in/alice/');
  assert.equal(channels[0].primary, true);
  assert.equal(channels[0].verified_at, '2026-10-31');
  assert.equal(channels[1].url, 'https://x.com/alice_investor');
  assert.deepEqual(channels.filter(channel => channel.channel === 'email').map(channel => channel.url), ['mailto:alice@example.com', 'mailto:second@example.com']);
  assert.ok(channels.every(channel => channel.source === 'canonical_page'));
});

test('People payload derives canonical and prospect contact routes without writing inferred data', async () => {
  const f = await fixture();
  try {
    f.db.raw.prepare('UPDATE pages SET frontmatter_json = ? WHERE slug = ?').run(JSON.stringify({ contact_channels: [{ type: 'x', value: 'https://x.com/alice' }] }), 'people/alice');
    await createOutreachAudience(f.db, { id: 'contacts', name: 'Contacts', description: 'Contacts' });
    await addOutreachProspect(f.db, { audience_id: 'contacts', page_slug: 'people/alice', fit_reason: 'Investor', source_url: 'https://linkedin.com/in/alice/' });
    const payload = await buildOutreachPayload(f.config, f.db);
    assert.deepEqual(payload.people[0].contact_channels.map(item => item.channel), ['linkedin', 'x']);
    assert.equal(payload.people[0].contact_channels[0].source, 'prospect_source');
    assert.deepEqual(payload.prospects[0].person.contact_channels, payload.people[0].contact_channels);
    assert.deepEqual(payload.people[0].page.contact_channels, payload.people[0].contact_channels);
    assert.deepEqual(JSON.parse(f.db.raw.prepare('SELECT frontmatter_json FROM pages WHERE slug = ?').get('people/alice').frontmatter_json), { contact_channels: [{ type: 'x', value: 'https://x.com/alice' }] });
  } finally { f.db.raw.close(); await fs.rm(f.root, { recursive: true, force: true }); }
});
