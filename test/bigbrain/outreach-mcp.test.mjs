import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { startMcpServer } from '../../src/bigbrain/mcp-server.js';
import { openDatabase } from '../../src/bigbrain/db.js';
import { upsertMember } from '../../src/bigbrain/members.js';

async function fixture(run, { hosted = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-mcp-'));
  let server;
  try {
    const init = await initializeBrainHome(path.join(root, 'brain'), { env: { ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state') } });
    const config = await loadConfig({ configPath: init.configPath });
    for (const [slug, title] of [['people/alice', 'Alice'], ['organizations/acme', 'Acme']]) {
      const filename = path.join(config.brainDir, `${slug}.md`);
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, `---\ntitle: ${title}\nsummary: ${title} summary\n${slug.startsWith('people/') ? 'contact_channels:\n  - type: linkedin\n    value: https://www.linkedin.com/in/alice/\n' : ''}---\n# ${title}\n`);
    }
    let authConfig;
    if (hosted) {
      const tokenStorePath = path.join(root, 'tokens.json');
      const tokens = [['reader', 'brain:read'], ['writer', 'brain:read brain:write'], ['other', 'brain:read brain:write']].map(([user, scope]) => ({ token_hash: crypto.createHash('sha256').update(`bbmcp_${user}`).digest('hex'), email: `${user}@example.com`, name: user, provider: 'google', created_at: new Date().toISOString(), last_used_at: null, revoked_at: null, scope }));
      await fs.writeFile(tokenStorePath, JSON.stringify({ tokens, states: [], clients: [], codes: [] }));
      const db = await openDatabase(config);
      for (const user of ['reader', 'writer', 'other']) await upsertMember(db, { email: `${user}@example.com`, name: user, person_slug: `people/${user}`, role: user === 'reader' ? 'viewer' : 'editor', status: 'active' });
      await db.close?.();
      authConfig = { mode: 'oauth_allowlist', authToken: null, publicUrl: 'https://brain.example.test', provider: 'google', googleClientId: 'client-id', googleClientSecret: 'client-secret', allowedEmails: ['reader@example.com', 'writer@example.com', 'other@example.com'], allowedDomains: [], tokenStorePath, allowSharedToken: false, serviceName: 'Brain', appName: 'Brain' };
    }
    server = await startMcpServer({ config, host: '127.0.0.1', port: 0, syncIntervalMs: 0, gitBackupEnabled: false, ...(hosted ? { authConfig } : { authToken: 'secret' }) });
    const rpc = async (method, params, token = 'secret') => {
      const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(response.status, 200); return response.json();
    };
    const call = async (action, args = {}, token) => {
      const name = action.startsWith('overlays_') ? action : `overlays/outreach/${action}`;
      return rpc('tools/call', { name, arguments: args }, token);
    };
    await run({ rpc, call, config });
  } finally { await server?.close(); await fs.rm(root, { recursive: true, force: true }); }
}
function value(reply) { assert.equal(reply.error, undefined, JSON.stringify(reply.error)); assert.notEqual(reply.result?.isError, true); return reply.result.structuredContent; }
function failure(reply, pattern) { assert.ok(reply.error || reply.result?.isError, JSON.stringify(reply)); assert.match(JSON.stringify(reply), pattern); }

test('Outreach MCP advertises slash/flat aliases, pagination and revision-safe workflow transitions', async () => fixture(async ({ rpc, call }) => {
  const tools = (await rpc('tools/list', {})).result.tools;
  const names = tools.filter(tool => tool.name.startsWith('overlays/outreach/')).map(tool => tool.name);
  assert.ok(names.includes('overlays/outreach/candidates/segments'));
  assert.ok(names.includes('overlays/outreach/prospects/segments'));
  for (const name of names) assert.ok(tools.some(tool => tool.name === name.replaceAll('/', '_')), name);
  const audience = value(await call('audiences/create', { id: 'riyadh', name: 'Riyadh', description: 'Riyadh', target_organization_slugs: ['organizations/acme'] }));
  value(await call('audiences/create', { id: 'other', name: 'Other', description: 'Other' }));
  const first = value(await call('overlays_outreach_audiences_list', { limit: 1 }));
  assert.equal(first.audiences.length, 1); assert.equal(first.next_cursor, 1);
  assert.equal(value(await call('audiences/list', { limit: 1, cursor: first.next_cursor })).next_cursor, null);
  failure(await call('audiences/list', { limit: 0 }), /limit/);
  const candidate = value(await call('candidates/create', { id: 'new-person', kind: 'people', name: 'New researcher', audience_id: audience.id, source_url: 'https://example.com/team', fit_reason: 'Current Riyadh role' }));
  const candidateDraft = value(await call('candidates/update_draft', { id: candidate.id, expected_revision: candidate.revision, message: 'Hello, your Riyadh work is relevant.', channel: 'linkedin' }));
  assert.equal(candidateDraft.draft_message, 'Hello, your Riyadh work is relevant.');
  assert.equal(candidateDraft.page_slug, '');
  assert.equal(value(await call('candidates/list', {})).candidates[0].draft_channel, 'linkedin');
  const enrolled = value(await call('entities/enroll', { page_slug: 'organizations/acme' }));
  value(await call('entities/review', { page_slug: enrolled.page_slug, expected_revision: enrolled.revision, status: 'qualified' }));
  const readyOrg = value(await call('organizations/ready', { audience_id: audience.id })).organizations[0];
  assert.equal(readyOrg.page_slug, 'organizations/acme');
  const checked = new Date(Date.now() - 1000).toISOString();
  const marker = value(await call('organizations/record_discovery', { audience_id: audience.id, page_slug: readyOrg.page_slug, expected_revision: 0, checked_at: checked, notes: 'Verified team page and identified Alice.' }));
  assert.equal(marker.revision, 1);
  assert.equal(value(await call('organizations/ready', { audience_id: audience.id })).total, 0);
  assert.equal(value(await call('organizations/discovery_history', {})).discoveries[0].revision, 1);
  failure(await call('organizations/record_discovery', { audience_id: audience.id, page_slug: readyOrg.page_slug, expected_revision: 0, checked_at: checked, notes: 'Stale' }), /changed/);
  const prospect = value(await call('prospects/add', { audience_id: audience.id, page_slug: 'people/alice', fit_reason: 'Riyadh decision maker', source_url: 'https://example.com/alice' }));
  assert.equal(value(await call('people/ready', {})).prospects[0].status, 'pending');
  value(await call('templates/create', { id: 'intro', audience_id: audience.id, name: 'Intro', channel: 'linkedin', body: 'Hello from template' }));
  let draft = value(await call('messages/sample', { id: 'draft', prospect_id: prospect.id, channel: 'linkedin' }));
  draft = value(await call('messages/update_draft', { id: draft.id, expected_revision: draft.revision, message: 'Hello Alice, personalized.' }));
  draft = value(await call('messages/approve', { id: draft.id, expected_revision: draft.revision }));
  assert.equal(value(await call('messages/ready', {})).total, 0, 'pending person is not sendable');
  value(await call('prospects/review', { id: prospect.id, expected_revision: prospect.revision, status: 'qualified' }));
  assert.equal(value(await call('messages/ready', {})).messages[0].message, 'Hello Alice, personalized.');
  assert.equal(value(await call('messages/ready', {})).messages[0].delivery_contact.channel, 'linkedin');
  assert.equal(value(await call('people/list', { status: 'qualified' })).people[0].audience_reviews[0].status, 'qualified');
  failure(await call('messages/update_draft', { id: draft.id, expected_revision: 1, message: 'stale' }), /changed/);
  await new Promise(resolve => setTimeout(resolve, 10));
  let sent = value(await call('messages/record_sent', { id: draft.id, expected_revision: draft.revision, message: draft.message, recipient_url: 'https://www.linkedin.com/in/alice/', sent_at: new Date().toISOString(), send_evidence: 'Visible sent bubble matches.' }));
  const due = value(await call('messages/due', { as_of: new Date(Date.now() + 2 * 86400000).toISOString() }));
  assert.equal(due.messages[0].id, sent.id); assert.ok(due.messages[0].next_check_at);
  sent = value(await call('messages/review_response', { id: sent.id, expected_revision: sent.revision, outcome: 'no_reply', checked_at: new Date().toISOString(), evidence_url: 'https://www.linkedin.com/messaging/thread/example/', notes: 'Actual thread checked.' }));
  assert.equal(sent.response_check_count, 1); assert.ok(Date.parse(sent.next_check_at) > Date.now());
  assert.equal(value(await call('messages/due', {})).total, 0);
  assert.equal(value(await call('people/list', {})).people[0].response_status, 'no_reply');
  const context = value(await call('context', { page_slug: 'people/alice' }));
  assert.ok(context.sources.length); assert.equal(context.coverage.external_conversations_checked, false);
}));

test('Outreach MCP hides mutation tools from readers and isolates private owner records', async () => fixture(async ({ rpc, call }) => {
  const readerTools = (await rpc('tools/list', {}, 'bbmcp_reader')).result.tools;
  assert.ok(readerTools.some(t => t.name === 'overlays/outreach/messages/due'));
  assert.ok(!readerTools.some(t => t.name === 'overlays/outreach/messages/approve'));
  failure(await call('audiences/create', { name: 'Denied', description: 'Denied' }, 'bbmcp_reader'), /scope|allowed|requires/i);
  const created = value(await call('audiences/create', { id: 'private', name: 'Private owner audience', description: 'Private' }, 'bbmcp_writer'));
  assert.equal(value(await call('audiences/list', {}, 'bbmcp_writer')).total, 1);
  assert.equal(value(await call('audiences/list', {}, 'bbmcp_other')).total, 0);
  failure(await call('audiences/update', { id: created.id, expected_revision: created.revision, status: 'paused' }, 'bbmcp_other'), /not found/i);
}, { hosted: true }));

test('Audience dimensions combine disjunctive values and conjunctive dimensions while archive preserves history', async () => fixture(async ({ call }) => {
  const audience = value(await call('audiences/create', {
    id: 'investors', name: 'Investors', description: 'Investor discovery',
    segments: { location: ['Riyadh', 'New York'], title: ['CIO', 'Director'], company: ['Acme'] },
  }));
  const input = { kind: 'people', audience_id: audience.id, source_url: 'https://example.com/team', fit_reason: 'Current professional role' };
  failure(await call('candidates/create', { ...input, name: 'Unverified', segment_values: { location: ['London'] } }), /configured values/i);
  const alice = value(await call('candidates/create', { ...input, name: 'Alice', segment_values: { location: ['Riyadh'], title: ['CIO'] } }));
  const bob = value(await call('candidates/create', { ...input, name: 'Bob', segment_values: { location: ['New York'], title: ['Director'] } }));
  assert.equal(value(await call('candidates/list', { audience_id: audience.id, segment_filters: { location: ['Riyadh', 'New York'], title: ['CIO'] } })).candidates[0].id, alice.id);
  assert.equal(value(await call('candidates/list', { audience_id: audience.id, segment_filters: { location: ['New York'], title: ['CIO'] } })).total, 0);
  assert.equal(value(await call('candidates/list', { audience_id: audience.id, segment_filters: { title: [] } })).total, 2);
  failure(await call('audiences/update', { id: audience.id, expected_revision: 1, segments: { location: ['Riyadh'] } }), /configured values/i);
  const revised = value(await call('candidates/segments', { id: bob.id, expected_revision: bob.revision, segment_values: { location: ['New York'], title: ['CIO'], company: ['Acme'] } }));
  assert.equal(revised.revision, bob.revision + 1);
  failure(await call('candidates/segments', { id: bob.id, expected_revision: bob.revision, segment_values: {} }), /changed/i);
  value(await call('candidates/resolve', { id: alice.id, expected_revision: alice.revision, decision: 'link', page_slug: 'people/alice', resolution_note: 'Name and role confirmed.' }));
  const [prospect] = value(await call('prospects/list', { audience_id: audience.id, segment_filters: { title: ['CIO'] } })).prospects;
  assert.deepEqual(prospect.segment_values, alice.segment_values);
  const assigned = value(await call('prospects/segments', { id: prospect.id, expected_revision: prospect.revision, segment_values: { location: ['New York'], title: ['CIO'] } }));
  assert.equal(assigned.segment_values.location[0], 'New York');
  assert.equal(value(await call('people/ready', { audience_id: audience.id, segment_filters: { title: ['CIO'] } })).total, 1);
  value(await call('templates/create', { id: 'intro', audience_id: audience.id, name: 'Intro', body: 'Hello', channel: 'linkedin' }));
  value(await call('prospects/review', { id: prospect.id, expected_revision: assigned.revision, status: 'qualified' }));
  const draft = value(await call('messages/sample', { id: 'draft', prospect_id: prospect.id, channel: 'linkedin' }));
  const approved = value(await call('messages/approve', { id: draft.id, expected_revision: draft.revision }));
  assert.equal(value(await call('messages/ready', { audience_id: audience.id, segment_filters: { location: ['New York'] } })).total, 1);
  value(await call('audiences/update', { id: audience.id, expected_revision: 1, status: 'archived' }));
  failure(await call('candidates/create', { ...input, name: 'New Candidate' }), /resume/i);
  assert.equal(value(await call('messages/ready', { audience_id: audience.id })).total, 0);
  const history = value(await call('messages/list', { audience_id: audience.id })).messages;
  assert.equal(history[0].approved_message, approved.approved_message);
  assert.equal(value(await call('prospects/list', { audience_id: audience.id })).total, 1);
}));
