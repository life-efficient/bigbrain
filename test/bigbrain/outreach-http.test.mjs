import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { startDashboard } from '../../src/bigbrain/dashboard.js';
import { syncBrain } from '../../src/bigbrain/sync.js';

test('Outreach HTTP persists audience review state without changing canonical pages', async () => {
  const fixture = await createFixture();
  let server;
  try {
    const sources = {
      'people/alice.md': '---\ntitle: Alice Example\n---\n# Alice Example\n\nInvestment director.\n',
      'people/bob.md': '# Bob Example\n\nFamily office investor.\n',
      'organizations/example.md': '# Example Firm\n\nOrganization context.\n',
    };
    for (const [relativePath, content] of Object.entries(sources)) {
      const filePath = path.join(fixture.brainHome, relativePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    server = await startDashboard(config, { host: '127.0.0.1', port: 0 });
    let base = serverUrl(server);

    const empty = await request(base, '');
    assert.deepEqual(empty.audiences, []);
    assert.deepEqual(empty.prospects, []);
    assert.equal(empty.summary.audiences, 0);
    const options = await request(base, '/people');
    assert.deepEqual(options.people.map((person) => person.slug).sort(), ['people/alice', 'people/bob']);

    let payload = await request(base, '/audiences', {
      id: 'family-offices', name: 'Family offices', description: 'People making family office investment decisions.',
      inclusion_criteria: 'Verified investment responsibility', exclusion_criteria: 'Service providers',
      relevance: 'Learn investment preferences',
    });
    assert.equal(payload.audiences.length, 1);
    assert.deepEqual(payload.prospects, []);
    const audience = payload.audiences[0];
    assert.equal(audience.revision, 1);
    payload = await request(base, '/audiences/update', {
      id: audience.id, expected_revision: audience.revision, description: 'Family office investment decision makers.',
    });
    assert.equal(payload.audiences[0].revision, 2);
    assert.equal(payload.audiences[0].description, 'Family office investment decision makers.');
    await request(base, '/audiences/update', {
      id: audience.id, expected_revision: 1, name: 'Stale overwrite',
    }, 409);

    const candidate = {
      audience_id: audience.id, page_slug: 'people/alice',
      fit_reason: 'Profile shows investment responsibility.', source_url: 'https://www.linkedin.com/in/alice-example/',
    };
    payload = await request(base, '/prospects', candidate);
    assert.equal(payload.audiences.length, 1);
    assert.equal(payload.summary.pending, 1);
    const prospect = payload.prospects[0];
    assert.equal(prospect.person.title, 'Alice Example');
    assert.equal(prospect.audience_name, 'Family offices');
    payload = await request(base, '/prospects', { ...candidate, fit_reason: 'Duplicate must not replace evidence.' });
    assert.equal(payload.prospects.length, 1);
    assert.equal(payload.prospects[0].id, prospect.id);
    assert.equal(payload.prospects[0].fit_reason, candidate.fit_reason);
    await request(base, '/prospects', { ...candidate, page_slug: 'organizations/example' }, 400);

    payload = await request(base, '/prospects/review', {
      id: prospect.id, expected_revision: prospect.revision, status: 'qualified', review_note: 'Reviewed the profile.',
    });
    assert.equal(payload.summary.qualified, 1);
    assert.equal(payload.summary.pending, 0);
    assert.equal(payload.prospects[0].revision, 2);
    assert.equal(payload.prospects[0].review_note, 'Reviewed the profile.');
    await request(base, '/prospects/review', {
      id: prospect.id, expected_revision: 1, status: 'rejected', review_note: 'Stale review',
    }, 409);

    await server.close();
    server = await startDashboard(config, { host: '127.0.0.1', port: 0 });
    base = serverUrl(server);
    const persisted = await request(base, '');
    assert.deepEqual(persisted.audiences, payload.audiences);
    assert.deepEqual(persisted.prospects, payload.prospects);
    assert.deepEqual(persisted.summary, payload.summary);
    for (const [relativePath, content] of Object.entries(sources)) {
      assert.equal(await fs.readFile(path.join(fixture.brainHome, relativePath), 'utf8'), content);
    }

    const summary = await request(base, '/summary');
    assert.deepEqual(summary.summary, persisted.summary);
    for (const [key, count] of Object.entries(summary.counts)) assert.equal(count, persisted[key].length);
    await request(base, '/prospects', {...candidate, page_slug: 'people/bob'});
    const route = '/audience-members?audience_id=family-offices&limit=1';
    const first = await request(base, route);
    assert.equal(first.next_cursor, 1);
    const second = await request(base, route + '&cursor=' + first.next_cursor);
    assert.equal(second.next_cursor, null);
    assert.deepEqual([...first.members, ...second.members].map(row => row.person.slug).sort(), ['people/alice', 'people/bob']);
    await request(base, route + '&cursor=-1', undefined, 400);
    await request(base, '/summary', {}, 405);
    await request(base, '', {}, 405);
    await request(base, '/people', {}, 405);
    for (const route of ['/audiences', '/audiences/update', '/prospects', '/prospects/review']) {
      await request(base, route, undefined, 405);
    }
    await request(base, '/not-an-action', undefined, 404);
    await request(base, '/not-an-action', {}, 404);
    const invalid = await fetch(`${base}/api/overlays/outreach/audiences`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid',
    });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /JSON/i);
    assert.deepEqual((await request(base, '')).audiences, persisted.audiences);
  } finally {
    await server?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('Outreach is mounted in the overlay shell, not primary dashboard navigation', async () => {
  const [main, shell, registry] = await Promise.all([
    fs.readFile(new URL('../../src/dashboard-client/main.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../src/dashboard-client/overlays/shell.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../src/dashboard-client/overlays/registry.js', import.meta.url), 'utf8'),
  ]);
  assert.match(main, /OverlaysController/);
  assert.doesNotMatch(main, /OutreachPanel|['"]outreach['"]|api\/overlays\/outreach/);
  assert.match(shell, /import\s*\{\s*OutreachPanel\s*\}\s*from\s*['"]\.\/outreach\.jsx['"]/);
  assert.match(shell, /activeView === 'outreach'/);
  assert.match(registry, /id:\s*['"]outreach['"]/);
});

async function request(base, route, body, expectedStatus = 200) {
  const response = await fetch(`${base}/api/overlays/outreach${route}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.status, expectedStatus, `${route || '/'}: ${JSON.stringify(payload)}`);
  return payload;
}

function serverUrl(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

async function createFixture() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-outreach-http-'));
  const brainHome = path.join(rootDir, 'brain');
  const env = {
    ...process.env,
    BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
    BIGBRAIN_STATE_ROOT: path.join(rootDir, 'state'),
  };
  const init = await initializeBrainHome(brainHome, { env });
  return { rootDir, brainHome, configPath: init.configPath };
}
