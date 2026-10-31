import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { startDashboard } from '../../src/bigbrain/dashboard.js';
import { syncBrain } from '../../src/bigbrain/sync.js';

test('Outreach messaging HTTP preserves sampled attribution, confirmed sends, and response evidence across restart', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outreach-messaging-http-'));
  let server;
  try {
    const brainHome = path.join(root, 'brain');
    const init = await initializeBrainHome(brainHome, { env: {
      ...process.env, BIGBRAIN_POINTER_PATH: path.join(root, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(root, 'state'),
    } });
    const personPath = path.join(brainHome, 'people/alice.md');
    const personContent = '# Alice Example\n\nInvestment responsibility verified.\n';
    await fs.mkdir(path.dirname(personPath), { recursive: true });
    await fs.writeFile(personPath, personContent);
    const config = await loadConfig({ configPath: init.configPath });
    await syncBrain({ config, apiKey: null });
    server = await startDashboard(config, { host: '127.0.0.1', port: 0 });
    let base = `http://127.0.0.1:${server.address().port}`;
    const api = async (route, body, status = 200) => {
      const res = await fetch(`${base}/api/overlays/outreach${route}`, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const payload = await res.json();
      assert.equal(res.status, status, `${route}: ${JSON.stringify(payload)}`);
      return payload;
    };
    await api('/audiences', { id: 'investors', name: 'Investors', description: 'Verified investment decision makers.' });
    let payload = await api('/prospects', {
      audience_id: 'investors', page_slug: 'people/alice', fit_reason: 'Verified role', source_url: 'https://example.com/alice',
    });
    const prospect = payload.prospects[0];
    await api('/messages/sample', { id: 'sample-1', prospect_id: prospect.id, channel: 'linkedin' }, 409);
    await api('/prospects/review', { id: prospect.id, expected_revision: 1, status: 'qualified', review_note: 'Verified' });
    await api('/templates', { id: 'template-a', audience_id: 'investors', name: 'A', body: ' Template A\n', channel: 'linkedin' });
    await api('/templates', { id: 'template-b', audience_id: 'investors', name: 'B', body: ' Template B\n', channel: 'linkedin' });
    const sampling = { id: 'sample-1', prospect_id: prospect.id, channel: 'linkedin' };
    payload = await api('/messages/sample', sampling);
    const draft = payload.messages.find((row) => row.id === sampling.id);
    assert.ok(['template-a', 'template-b'].includes(draft.template_id));
    assert.equal(draft.template_revision, 1);
    assert.equal(draft.message, draft.template_body);
    assert.equal(draft.status, 'draft');
    assert.equal(payload.template_stats.reduce((sum, row) => sum + row.sent, 0), 0);
    await api('/templates/update', {
      id: draft.template_id, expected_revision: 1, body: 'Edited template', status: 'paused',
    });
    payload = await api('/messages/sample', sampling);
    assert.deepEqual(payload.messages.find((row) => row.id === draft.id), draft);
    await api('/messages/sample', { ...sampling, id: 'second-draft' }, 409);

    await api('/audiences', { id: 'other-audience', name: 'Another audience', description: 'Overlapping audience.' });
    payload = await api('/prospects', {
      audience_id: 'other-audience', page_slug: 'people/alice', fit_reason: 'Same investor', source_url: 'https://example.com/alice',
    });
    const overlap = payload.prospects.find((row) => row.audience_id === 'other-audience');
    await api('/prospects/review', { id: overlap.id, expected_revision: 1, status: 'qualified' });
    await api('/messages/sample', { id: 'overlap-draft', prospect_id: overlap.id, channel: 'linkedin' }, 409);

    const send = {
      id: draft.id, expected_revision: 1, message: ' Exact sent text.\n',
      recipient_url: 'https://www.linkedin.com/in/alice-example/',
      sent_at: new Date().toISOString(), send_evidence: 'Sent text visible in the recipient thread.',
    };
    await api('/messages/sent', { ...send, sent_at: null }, 400);
    await api('/messages/sent', { ...send, sent_at: send.sent_at.replace(/Z$/, '') }, 400);
    await api('/messages/sent', { ...send, sent_at: '2026-02-30T10:00:00.000Z' }, 400);
    await api('/messages/sent', { ...send, sent_at: '2020-01-01T10:00:00.000Z' }, 400);
    // Logging confirms past reality even if qualification changed after the send.
    await api('/prospects/review', { id: prospect.id, expected_revision: 2, status: 'rejected', review_note: 'New information after sending.' });
    payload = await api('/messages/sent', send);
    const sent = payload.messages.find((row) => row.id === draft.id);
    assert.equal(sent.message, send.message);
    assert.equal(sent.template_body, draft.template_body);
    assert.equal(sent.template_revision, 1);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.response_status, 'unchecked');
    payload = await api('/messages/sent', send);
    assert.equal(payload.messages.length, 1);
    assert.deepEqual(payload.messages[0], sent);
    await api('/messages/sent', { ...send, message: 'Overwrite sent history' }, 409);
    const stats = (state) => state.template_stats.find((row) => row.template_id === draft.template_id && row.template_revision === 1);
    assert.equal(stats(payload).sent, 1);
    assert.equal(stats(payload).reviewed, 0);
    assert.equal(stats(payload).reply_rate, null);

    const review = {
      id: draft.id, expected_revision: sent.revision, outcome: 'unavailable',
      checked_at: new Date().toISOString(), evidence_url: 'https://www.linkedin.com/messaging/', notes: 'Thread unavailable.',
    };
    payload = await api('/messages/review', review);
    assert.equal(payload.messages[0].response_status, 'unchecked');
    assert.equal(payload.messages[0].reviews[0].outcome, 'unavailable');
    assert.equal(stats(payload).reviewed, 0);
    await api('/messages/review', { ...review, expected_revision: payload.messages[0].revision, checked_at: '2020-01-01T10:00:00.000Z' }, 400);
    await api('/messages/review', { ...review, outcome: 'no_reply' }, 409);
    payload = await api('/messages/review', {
      ...review, expected_revision: payload.messages[0].revision, outcome: 'no_reply',
      checked_at: new Date().toISOString(), notes: 'Thread inspected; no reply visible.',
    });
    assert.equal(stats(payload).reviewed, 1);
    assert.equal(stats(payload).reply_rate, 0);
    payload = await api('/messages/review', {
      ...review, expected_revision: payload.messages[0].revision, outcome: 'replied',
      checked_at: new Date().toISOString(), response_at: send.sent_at,
      response_text: ' Reply evidence.\n', notes: 'Reply visible in thread.',
    });
    assert.equal(stats(payload).replied, 1);
    assert.equal(stats(payload).no_reply, 0);
    assert.equal(stats(payload).reviewed, 1);
    assert.equal(stats(payload).reply_rate, 1);
    payload = await api('/messages/review', {
      ...review, expected_revision: payload.messages[0].revision, checked_at: new Date().toISOString(),
    });
    assert.equal(payload.messages[0].response_status, 'replied');
    assert.equal(payload.messages[0].reviews.length, 4);
    assert.equal(payload.messages[0].reviews[2].response_text, ' Reply evidence.\n');
    assert.equal(stats(payload).reply_rate, 1);
    assert.equal(payload.template_stats.find((row) => row.template_id === draft.template_id && row.template_revision === 2).sent, 0);

    await server.close();
    server = await startDashboard(config, { host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${server.address().port}`;
    const restored = await api('');
    assert.deepEqual(restored.messages, payload.messages);
    assert.deepEqual(restored.template_stats, payload.template_stats);
    assert.equal(await fs.readFile(personPath, 'utf8'), personContent);
  } finally {
    await server?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
