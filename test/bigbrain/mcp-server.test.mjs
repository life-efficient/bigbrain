import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { getPageRecord, listMcpAuditLog, openDatabase } from '../../src/bigbrain/db.js';
import { upsertOverlayRecord } from '../../src/bigbrain/overlay-store.js';
import { upsertMember } from '../../src/bigbrain/members.js';
import { startMcpServer } from '../../src/bigbrain/mcp-server.js';
import {
  BIGBRAIN_API_CONTRACT_VERSION,
  BIGBRAIN_APP_VERSION,
  BIGBRAIN_MCP_PROTOCOL_VERSION,
  BIGBRAIN_STORAGE_SCHEMA_VERSION,
  runtimeMetadata,
} from '../../src/bigbrain/runtime-metadata.js';

test('runtime metadata reports release and compatibility information without reflecting arbitrary environment values', () => {
  const metadata = runtimeMetadata({
    BIGBRAIN_BUILD_COMMIT: 'abc1234',
    BIGBRAIN_BUILD_TIMESTAMP: '2026-07-22T10:30:00Z',
    BIGBRAIN_SERVICE_MANAGER: 'desktop',
    BIGBRAIN_SERVICE_SOURCE: 'desktop-bundle',
    DATABASE_URL: 'postgres://secret@example.test/brain',
    BIGBRAIN_MCP_TOKEN: 'super-secret',
  });

  assert.equal(metadata.application.version, BIGBRAIN_APP_VERSION);
  assert.equal(metadata.build.commit, 'abc1234');
  assert.equal(metadata.build.built_at, '2026-07-22T10:30:00.000Z');
  assert.equal(metadata.contracts.mcp_protocol, BIGBRAIN_MCP_PROTOCOL_VERSION);
  assert.equal(metadata.contracts.api, BIGBRAIN_API_CONTRACT_VERSION);
  assert.equal(metadata.storage_schema, BIGBRAIN_STORAGE_SCHEMA_VERSION);
  assert.deepEqual(metadata.compatibility.api_contract, { minimum: 1, maximum: 1 });
  assert.deepEqual(metadata.compatibility.storage_schema, {
    minimum: BIGBRAIN_STORAGE_SCHEMA_VERSION,
    maximum: BIGBRAIN_STORAGE_SCHEMA_VERSION,
  });
  assert.deepEqual(metadata.compatibility.mcp_protocols, ['2024-11-05']);
  assert.deepEqual(metadata.installation, {
    owner: 'desktop_bundle',
    management: 'desktop',
    source: 'desktop-bundle',
    release_version: BIGBRAIN_APP_VERSION,
  });
  assert.doesNotMatch(JSON.stringify(metadata), /secret|postgres/);
  assert.equal(runtimeMetadata({ BIGBRAIN_BUILD_COMMIT: 'not-a-commit' }).build.commit, null);
  assert.equal(runtimeMetadata({
    BIGBRAIN_SERVICE_MANAGER: 'external',
    BIGBRAIN_SERVICE_SOURCE: 'untrusted-path',
  }).installation.owner, 'unknown');
});

test('readiness fails closed when the configured brain becomes unavailable while liveness remains healthy', async () => {
  const fixture = await createFixture('bigbrain-mcp-readiness-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
    });
    await fs.rename(fixture.brainHome, `${fixture.brainHome}-offline`);

    const readyResponse = await fetch(running.url.replace('/mcp', '/ready'));
    assert.equal(readyResponse.status, 503);
    assert.deepEqual(await readyResponse.json().then(({ ok, status, reason, checks }) => ({ ok, status, reason, checks })), {
      ok: false,
      status: 'not_ready',
      reason: 'brain_unavailable',
      checks: { brain: 'unavailable', storage: 'not_checked' },
    });

    const liveResponse = await fetch(running.url.replace('/mcp', '/live'));
    assert.equal(liveResponse.status, 200);
    assert.equal((await liveResponse.json()).status, 'live');
  } finally {
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('isolated MCP instances cannot read or search each other\'s brains', async () => {
  const first = await createFixture('bigbrain-isolation-a-');
  const second = await createFixture('bigbrain-isolation-b-');
  let firstServer;
  let secondServer;
  try {
    await fs.writeFile(path.join(first.brainHome, 'people', 'only-a.md'), '# Only Alpha\n\nalpha-isolation-token\n', 'utf8');
    await fs.writeFile(path.join(second.brainHome, 'people', 'only-b.md'), '# Only Beta\n\nbeta-isolation-token\n', 'utf8');
    const firstConfig = await loadConfig({ configPath: first.configPath });
    const secondConfig = await loadConfig({ configPath: second.configPath });
    firstServer = await startMcpServer({ config: firstConfig, host: '127.0.0.1', port: 0, authToken: 'first-secret', syncIntervalMs: 0 });
    secondServer = await startMcpServer({ config: secondConfig, host: '127.0.0.1', port: 0, authToken: 'second-secret', syncIntervalMs: 0 });

    const firstOwn = await rpc(firstServer.url, 'tools/call', { name: 'read', arguments: { path: 'people/only-a' } }, 'first-secret');
    const firstOther = await rpc(firstServer.url, 'tools/call', { name: 'read', arguments: { path: 'people/only-b' } }, 'first-secret');
    const secondOwn = await rpc(secondServer.url, 'tools/call', { name: 'read', arguments: { path: 'people/only-b' } }, 'second-secret');
    const secondOther = await rpc(secondServer.url, 'tools/call', { name: 'read', arguments: { path: 'people/only-a' } }, 'second-secret');
    assert.match(JSON.stringify(firstOwn), /alpha-isolation-token/);
    assert.ok(firstOther.error);
    assert.match(JSON.stringify(secondOwn), /beta-isolation-token/);
    assert.ok(secondOther.error);

    const escaped = await rpc(firstServer.url, 'tools/call', { name: 'read', arguments: { path: '../brain/people/only-b' } }, 'first-secret');
    assert.ok(escaped.error || /invalid|outside|not found/i.test(JSON.stringify(escaped)));

    const firstHealth = await fetch(firstServer.url.replace('/mcp', '/health')).then((response) => response.json());
    const secondHealth = await fetch(secondServer.url.replace('/mcp', '/health')).then((response) => response.json());
    assert.equal(firstHealth.brain_id, firstConfig.brainId);
    assert.equal(secondHealth.brain_id, secondConfig.brainId);
    assert.notEqual(firstHealth.brain_id, secondHealth.brain_id);

    const crossBrainRoute = firstServer.url.replace(
      '/mcp',
      `/dashboard/page/${secondConfig.brainId}/people/only-b`,
    );
    const crossBrainPage = await fetch(crossBrainRoute, {
      headers: { authorization: `Basic ${Buffer.from('user:first-secret').toString('base64')}` },
    });
    assert.equal(crossBrainPage.status, 404);
    assert.doesNotMatch(await crossBrainPage.text(), /beta-isolation-token/);
  } finally {
    await firstServer?.close();
    await secondServer?.close();
    await fs.rm(first.rootDir, { recursive: true, force: true });
    await fs.rm(second.rootDir, { recursive: true, force: true });
  }
});

test('MCP server lists tools and writes pages through tools/call', async () => {
  const fixture = await createFixture('bigbrain-mcp-server-');
  let running;
  try {
    await fs.mkdir(path.join(fixture.brainHome, 'people'), { recursive: true });
    await fs.mkdir(path.join(fixture.brainHome, 'people', '.raw'), { recursive: true });
    const publicPdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0a, 0x00, 0xff, 0x62, 0x79, 0x74, 0x65, 0x73]);
    await fs.writeFile(path.join(fixture.brainHome, 'people', '.raw', 'public.pdf'), publicPdfBytes);
    await fs.writeFile(path.join(fixture.brainHome, 'people', '.raw', 'active.svg'), '<svg><script>alert(1)</script></svg>');
    await fs.writeFile(path.join(fixture.brainHome, 'people', '.raw', 'unlinked.pdf'), 'unlinked public pdf bytes');
    await fs.writeFile(path.join(fixture.brainHome, 'people', '.raw', 'private.pdf'), 'private pdf bytes');
    await fs.writeFile(path.join(fixture.brainHome, 'people', '.raw', 'attached.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    await fs.writeFile(path.join(fixture.brainHome, 'people', 'public.md'), [
      '---',
      'title: Public MCP Page',
      'visibility: public',
      'public_raw_files: [people/.raw/public.pdf, people/.raw/active.svg, people/.raw/unlinked.pdf]',
      '---',
      '# Public MCP Page',
      '',
      'Public body through hosted MCP wrapper. [PDF](.raw/public.pdf) [Active SVG](.raw/active.svg) [Private PDF](.raw/private.pdf).',
      '',
      '---',
      '',
      '## Timeline',
      '',
      '- 2026-06-28 | Private timeline.',
    ].join('\n'), 'utf8');
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });
    const handshake = await rpc(running.url, 'initialize', { protocolVersion: '2024-11-05' }, 'secret');
    assert.equal(handshake.result.serverInfo.name, 'Brain');
    assert.equal(handshake.result.serverInfo.version, BIGBRAIN_APP_VERSION);
    assert.equal(handshake.result.protocolVersion, BIGBRAIN_MCP_PROTOCOL_VERSION);
    const unsupportedHandshake = await rpc(running.url, 'initialize', { protocolVersion: '2099-01-01' }, 'secret');
    assert.equal(unsupportedHandshake.result.protocolVersion, BIGBRAIN_MCP_PROTOCOL_VERSION);

    const liveResponse = await fetch(running.url.replace('/mcp', '/live'));
    assert.equal(liveResponse.status, 200);
    const live = await liveResponse.json();
    assert.equal(live.status, 'live');
    assert.equal(live.runtime.application.version, BIGBRAIN_APP_VERSION);
    assert.equal('brain_id' in live, false);

    const readyResponse = await fetch(running.url.replace('/mcp', '/ready'));
    assert.equal(readyResponse.status, 200);
    const ready = await readyResponse.json();
    assert.equal(ready.status, 'ready');
    assert.deepEqual(ready.checks, { brain: 'ok', storage: 'ok' });
    assert.equal(ready.brain_id, config.brainId);
    assert.equal(ready.runtime.contracts.api, BIGBRAIN_API_CONTRACT_VERSION);

    const publicPage = await fetch(running.url.replace('/mcp', '/public/people/public'), { redirect: 'manual' });
    assert.equal(publicPage.status, 200);
    const publicHtml = await publicPage.text();
    assert.match(publicHtml, /dashboard-client\.js/);
    assert.match(publicHtml, /\.public-main \{[^}]*height: 100vh;[^}]*overflow: auto;/);

    const publicApi = await fetch(running.url.replace('/mcp', '/api/public/page?slug=people/public'));
    assert.equal(publicApi.status, 200);
    const publicPayload = await publicApi.json();
    assert.equal(publicPayload.title, 'Public MCP Page');
    assert.match(publicPayload.markdown, /Public body through hosted MCP wrapper/);
    assert.match(publicPayload.markdown, /\[PDF\]\(\/api\/public\/raw\?slug=people%2Fpublic&path=people%2F\.raw%2Fpublic\.pdf\)/);
    assert.doesNotMatch(JSON.stringify(publicPayload), /active\.svg/);
    assert.doesNotMatch(publicPayload.markdown, /private\.pdf/);
    assert.doesNotMatch(JSON.stringify(publicPayload), /unlinked\.pdf/);
    assert.deepEqual(publicPayload.raw_files, [
      {
        filename: 'public.pdf',
        url: '/api/public/raw?slug=people%2Fpublic&path=people%2F.raw%2Fpublic.pdf',
      },
    ]);
    assert.doesNotMatch(publicPayload.markdown, /Private timeline/);

    const publicRaw = await fetch(running.url.replace('/mcp', '/api/public/raw?slug=people%2Fpublic&path=people%2F.raw%2Fpublic.pdf'));
    assert.equal(publicRaw.status, 200);
    assert.equal(publicRaw.headers.get('content-type'), 'application/pdf');
    assert.equal(Number(publicRaw.headers.get('content-length')), publicPdfBytes.length);
    assert.match(publicRaw.headers.get('content-disposition'), /^inline; filename="public\.pdf"/);
    assert.match(publicRaw.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(publicRaw.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await publicRaw.arrayBuffer()), publicPdfBytes);

    const activeRaw = await fetch(running.url.replace('/mcp', '/api/public/raw?slug=people%2Fpublic&path=people%2F.raw%2Factive.svg'));
    assert.equal(activeRaw.status, 404);
    assert.notEqual(activeRaw.headers.get('content-type'), 'image/svg+xml');
    assert.equal(activeRaw.headers.get('content-disposition'), null);

    const privateRaw = await fetch(running.url.replace('/mcp', '/api/public/raw?slug=people%2Fpublic&path=people%2F.raw%2Fprivate.pdf'));
    assert.equal(privateRaw.status, 404);

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    assert.equal(listed.result.tools.some((tool) => tool.name === 'create_page'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'attach_page_images'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'filing_rules'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'about'), true);
    const aboutUpdateTool = listed.result.tools.find((tool) => tool.name === 'about/update');
    assert.match(aboutUpdateTool.description, /concise and self-contained/);
    assert.match(aboutUpdateTool.description, /do not name a specific user or owner/);
    assert.match(aboutUpdateTool.description, /do not refer to other brains/);
    assert.match(aboutUpdateTool.description, /do not assume which other brains users can access/);
    assert.equal(aboutUpdateTool.inputSchema.properties.profile.properties.schema_version.const, 1);
    assert.deepEqual(aboutUpdateTool.inputSchema.properties.profile.required, ['schema_version', 'identity']);
    const routingDescriptionSchema = aboutUpdateTool.inputSchema.properties.profile.properties.identity.properties.description;
    assert.match(routingDescriptionSchema.description, /sharing or confidentiality boundary/);
    assert.match(routingDescriptionSchema.description, /Expand organization names before acronyms/);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'create_raw_file_with_page'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'create_raw_file'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'read_raw_file'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'update_raw_file'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'rename_raw_file'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'delete_raw_file'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'rename_page'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'get_page_visibility'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'set_page_visibility'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'groups_list'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'groups_get'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'groups_upsert'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'people/contact_channels/list'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'people/contact_channels/read'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'people/contact_channels/upsert'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'people/contact_channels/remove'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'people_contact_channels_upsert'), true);
    const visibilityTool = listed.result.tools.find((tool) => tool.name === 'set_page_visibility');
    assert.equal(visibilityTool.inputSchema.properties.public_raw_files.type, 'array');
    assert.match(visibilityTool.description, /absolute public_url/);
    const getVisibilityTool = listed.result.tools.find((tool) => tool.name === 'get_page_visibility');
    assert.match(getVisibilityTool.description, /public_url is a directly shareable absolute public URL/);

    const about = await rpc(running.url, 'tools/call', { name: 'about', arguments: {} }, 'secret');
    assert.equal(about.error, undefined, about.error?.message);
    assert.equal(about.result.structuredContent.brain_id, config.brainId);
    assert.equal(about.result.structuredContent.manifest.valid, true);
    assert.equal(about.result.structuredContent.manifest.reviewed, true);
    assert.equal(about.result.structuredContent.meeting_ingestion_approval_required, false);
    assert.equal(about.result.structuredContent.auth_state, 'local_trusted');
    assert.equal(typeof about.result.structuredContent.descriptor.identity.description, 'string');

    const unauthorized = await fetch(running.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(unauthorized.status, 401);

    const initialized = await fetch(running.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    });
    assert.equal(initialized.status, 202);
    assert.equal(await initialized.text(), '');

    const listedMutationTools = await rpc(running.url, 'tools/list', {}, 'secret');
    const createPageTool = listedMutationTools.result.tools.find((tool) => tool.name === 'create_page');
    const updatePageTool = listedMutationTools.result.tools.find((tool) => tool.name === 'update_page');
    assert.deepEqual(createPageTool.inputSchema.properties.significance.enum, ['patch', 'minor', 'major']);
    assert.match(createPageTool.inputSchema.properties.timeline_entry.description, /subject-first/);
    assert.match(createPageTool.inputSchema.properties.timeline.items.properties.text.description, /current user's name/);
    assert.match(createPageTool.inputSchema.properties.compiled_truth.description, /Legacy alias for body/);
    assert.match(updatePageTool.inputSchema.properties.compiled_truth.description, /Legacy alias for body/);
    assert.match(updatePageTool.inputSchema.properties.frontmatter.description, /arbitrary page metadata/);
    assert.match(createPageTool.inputSchema.properties.body.description, /Detailed subject-matter content/);
    assert.match(updatePageTool.inputSchema.properties.body.description, /Replacement detailed subject-matter content/);
    assert.equal(createPageTool.inputSchema.required.includes('significance'), true);
    assert.equal(updatePageTool.inputSchema.required.includes('significance'), true);
    assert.deepEqual(createPageTool.inputSchema.properties.timeline.items.required, ['text', 'provenance']);
    assert.deepEqual(
      createPageTool.inputSchema.properties.timeline.items.properties.provenance.required,
      ['event_id', 'source_type', 'source_label', 'source_message'],
    );

    const created = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'people/mcp-test',
        title: 'MCP Test',
        compiled_truth: 'Created through the MCP server. [PDF](.raw/public.pdf)',
        timeline_entry: 'Created through MCP endpoint test.',
      },
    }, 'secret');

    assert.equal(created.error, undefined, created.error?.message);
    assert.equal(created.result.structuredContent.slug, 'people/mcp-test');
    assert.match(created.result.structuredContent.compiled_truth, /Created through the MCP server/);
    assert.match(created.result.structuredContent.markdown, /Created through MCP endpoint test/);
    assert.equal(created.result.structuredContent.page_health.ok, true);
    assert.equal(created.result.structuredContent.page_health.assertions.single_timeline, true);
    assert.equal(created.result.structuredContent.frontmatter.visibility, undefined);
    assert.equal(created.result.structuredContent.frontmatter.source_type, undefined);
    assert.equal(created.result.structuredContent.frontmatter.source_label, undefined);
    assert.equal(created.result.structuredContent.frontmatter.commit_message, undefined);
    assert.equal(created.result.structuredContent.timeline_entries[0].provenance.source_type, 'assistant_chat');
    assert.equal(created.result.structuredContent.timeline_entries[0].provenance.source_label, 'MCP server test');
    assert.equal(created.result.structuredContent.timeline_entries[0].provenance.source_message, 'MCP server test source message');
    assert.equal(created.result.structuredContent.timeline_entries[0].provenance.commit_message, 'Test create_page');

    const readPage = await rpc(running.url, 'tools/call', {
      name: 'read',
      arguments: { path: 'people/mcp-test' },
    }, 'secret');
    assert.equal(readPage.error, undefined, readPage.error?.message);
    assert.equal(readPage.result.structuredContent.slug, 'people/mcp-test');

    const contactUpsert = await rpc(running.url, 'tools/call', {
      name: 'people/contact_channels/upsert',
      arguments: {
        path: 'people/mcp-test',
        channel: { type: 'email', value: 'Person@Example.com', label: 'work', primary: true },
        timeline_entry: 'Added the current work email address.',
      },
    }, 'secret');
    assert.equal(contactUpsert.error, undefined, contactUpsert.error?.message);
    assert.equal(contactUpsert.result.structuredContent.channel.value, 'person@example.com');
    assert.equal(contactUpsert.result.structuredContent.page_health.ok, true);
    const contactId = contactUpsert.result.structuredContent.channel.id;

    const contactList = await rpc(running.url, 'tools/call', {
      name: 'people/contact_channels/list',
      arguments: { path: 'people/mcp-test' },
    }, 'secret');
    assert.deepEqual(contactList.result.structuredContent.channels, [{
      id: contactId,
      type: 'email',
      value: 'person@example.com',
      label: 'work',
      primary: true,
    }]);

    const contactRead = await rpc(running.url, 'tools/call', {
      name: 'people/contact_channels/read',
      arguments: { path: 'people/mcp-test', channel_id: contactId },
    }, 'secret');
    assert.equal(contactRead.result.structuredContent.channel.id, contactId);

    const contactRemove = await rpc(running.url, 'tools/call', {
      name: 'people/contact_channels/remove',
      arguments: {
        path: 'people/mcp-test',
        channel_id: contactId,
        timeline_entry: 'Removed the outdated work email address.',
      },
    }, 'secret');
    assert.equal(contactRemove.error, undefined, contactRemove.error?.message);
    assert.deepEqual(contactRemove.result.structuredContent.channels, []);

    const updated = await rpc(running.url, 'tools/call', {
      name: 'update_page',
      arguments: {
        path: 'people/mcp-test',
        compiled_truth: 'Updated current content through MCP. [PDF](.raw/public.pdf)',
        timeline_entry: 'Updated through MCP endpoint test.',
        frontmatter: { review_state: 'current' },
      },
    }, 'secret');
    assert.equal(updated.error, undefined, updated.error?.message);
    assert.equal(updated.result.structuredContent.page_health.ok, true);
    assert.equal(updated.result.structuredContent.page_health.assertions.single_timeline, true);
    assert.equal(updated.result.structuredContent.frontmatter.review_state, 'current');

    const prohibitedFrontmatter = await rpc(running.url, 'tools/call', {
      name: 'update_page',
      arguments: {
        path: 'people/mcp-test',
        compiled_truth: 'This protected metadata mutation must not write.',
        timeline_entry: 'Attempted protected metadata mutation.',
        frontmatter: { visibility: 'public' },
      },
    }, 'secret');
    assert.equal(prohibitedFrontmatter.error.code, -32603);
    assert.match(prohibitedFrontmatter.error.message, /dedicated visibility tool or field/);

    const attached = await rpc(running.url, 'tools/call', {
      name: 'attach_page_images',
      arguments: {
        path: 'people/mcp-test',
        images: [{ path: 'people/.raw/attached.jpg', caption: 'Attached test image', timestamp: '00:10' }],
        timeline_entry: 'Attached one image through MCP.',
      },
    }, 'secret');
    assert.equal(attached.error, undefined, attached.error?.message);
    assert.deepEqual(attached.result.structuredContent.frontmatter.images, [{
      path: 'people/.raw/attached.jpg',
      caption: 'Attached test image',
      timestamp: '00:10',
    }]);
    assert.equal(attached.result.structuredContent.page_health.ok, true);

    const provenance = await rpc(running.url, 'tools/call', {
      name: 'events/provenance_list',
      arguments: { page_slugs: ['people/mcp-test'] },
    }, 'secret');
    assert.equal(provenance.result.structuredContent.provenance[0].significance, 'minor');

    const privateVisibility = await rpc(running.url, 'tools/call', {
      name: 'get_page_visibility',
      arguments: { path: 'people/mcp-test' },
    }, 'secret');
    assert.equal(privateVisibility.result.structuredContent.visibility, 'internal');
    assert.equal(privateVisibility.result.structuredContent.public_url, null);
    assert.equal(privateVisibility.result.structuredContent.public_url_path, null);
    assert.equal(privateVisibility.result.structuredContent.brain_id, config.brainId);
    assert.equal(
      privateVisibility.result.structuredContent.local_url,
      `http://127.0.0.1:55559/page/${config.brainId}/people/mcp-test`,
    );
    assert.equal(
      privateVisibility.result.structuredContent.page_url,
      running.url.replace('/mcp', `/dashboard/page/${config.brainId}/people/mcp-test`),
    );
    assert.equal(
      privateVisibility.result.structuredContent.page_url_path,
      `/dashboard/page/${config.brainId}/people/mcp-test`,
    );
    const unauthenticatedPrivatePage = await fetch(privateVisibility.result.structuredContent.page_url);
    assert.equal(unauthenticatedPrivatePage.status, 401);
    const authenticatedPrivatePage = await fetch(privateVisibility.result.structuredContent.page_url, {
      headers: { authorization: `Basic ${Buffer.from('user:secret').toString('base64')}` },
    });
    assert.equal(authenticatedPrivatePage.status, 200);
    assert.match(await authenticatedPrivatePage.text(), /dashboard-client\.js/);

    const published = await rpc(running.url, 'tools/call', {
      name: 'set_page_visibility',
      arguments: {
        path: 'people/mcp-test',
        visibility: 'public',
        public_raw_files: ['people/.raw/public.pdf'],
        timeline_entry: 'Published through MCP endpoint test.',
      },
    }, 'secret');
    assert.equal(published.error, undefined, published.error?.message);
    assert.equal(published.result.structuredContent.visibility, 'public');
    assert.equal(published.result.structuredContent.public_url, running.url.replace('/mcp', '/public/people/mcp-test'));
    assert.equal(published.result.structuredContent.public_url_path, '/public/people/mcp-test');
    assert.deepEqual(published.result.structuredContent.public_raw_files, ['people/.raw/public.pdf']);

    const visibility = await rpc(running.url, 'tools/call', {
      name: 'get_page_visibility',
      arguments: { path: 'people/mcp-test' },
    }, 'secret');
    assert.equal(visibility.result.structuredContent.visibility, 'public');
    assert.equal(visibility.result.structuredContent.public_url, running.url.replace('/mcp', '/public/people/mcp-test'));
    assert.equal(visibility.result.structuredContent.public_url_path, '/public/people/mcp-test');
    assert.equal(visibility.result.structuredContent.local_url, privateVisibility.result.structuredContent.local_url);
    assert.deepEqual(visibility.result.structuredContent.public_raw_files, ['people/.raw/public.pdf']);

    const group = await rpc(running.url, 'tools/call', {
      name: 'groups_upsert',
      arguments: {
        slug: 'mcp-group',
        title: 'MCP Group',
        description: 'Shared through MCP.',
        visibility: 'public',
        redirect_from: ['people/legacy-group-page'],
        pages: [{ page_slug: 'people/mcp-test', public_summary: 'Curated public member summary.', raw_files: ['people/.raw/public.pdf'] }],
      },
    }, 'secret');
    assert.equal(group.error, undefined, group.error?.message);
    assert.equal(group.result.structuredContent.public_url, running.url.replace('/mcp', '/shared/mcp-group'));
    assert.deepEqual(group.result.structuredContent.pages.map((page) => page.page_slug), ['people/mcp-test']);
    assert.deepEqual(group.result.structuredContent.pages[0].raw_files, ['people/.raw/public.pdf']);
    assert.equal(group.result.structuredContent.pages[0].public_summary, 'Curated public member summary.');

    const groupRead = await rpc(running.url, 'tools/call', {
      name: 'groups_get',
      arguments: { slug: 'people/legacy-group-page' },
    }, 'secret');
    assert.equal(groupRead.result.structuredContent.slug, 'mcp-group');
    assert.deepEqual(groupRead.result.structuredContent.pages[0].raw_files, ['people/.raw/public.pdf']);
    assert.equal(groupRead.result.structuredContent.pages[0].public_summary, 'Curated public member summary.');

    const sharedGroupApi = await fetch(running.url.replace('/mcp', '/api/shared/group?slug=mcp-group'));
    assert.equal(sharedGroupApi.status, 200);
    assert.equal((await sharedGroupApi.json()).slug, 'mcp-group');

    const sharedGroupPage = await fetch(running.url.replace('/mcp', '/shared/mcp-group'));
    assert.equal(sharedGroupPage.status, 200);
    assert.match(await sharedGroupPage.text(), /dashboard-client\.js/);

    const dashboardUrl = running.url.replace('/mcp', '/dashboard');
    const dashboardUnauthenticated = await fetch(dashboardUrl, { redirect: 'manual' });
    assert.equal(dashboardUnauthenticated.status, 401);
    assert.match(dashboardUnauthenticated.headers.get('www-authenticate'), /Basic realm="BigBrain Dashboard"/);

    const dashboardAuthenticated = await fetch(dashboardUrl, {
      headers: { authorization: `Basic ${Buffer.from('user:secret').toString('base64')}` },
    });
    assert.equal(dashboardAuthenticated.status, 200);
    assert.match(await dashboardAuthenticated.text(), /dashboard-client\.js/);

    const db = await openDatabase(config);
    const record = await getPageRecord(db, 'people/mcp-test');
    assert.equal(record.title, 'MCP Test');
    assert.match(record.compiled_truth, /Updated current content through MCP/);
    const auditRows = await listMcpAuditLog(db);
    const readAudit = auditRows.find((row) => row.action === 'mcp.tool.read');
    assert.equal(readAudit?.outcome, 'success');
    assert.equal(readAudit?.resource_id, 'people/mcp-test');
    const createdAudit = auditRows.find((row) => row.action === 'mcp.tool.create_page');
    assert.equal(createdAudit.actor_email, null);
    const details = JSON.parse(createdAudit.details_json);
    assert.equal('status' in details, false);
    assert.equal('category' in details, false);
    assert.equal(details.arguments.path, 'people/mcp-test');
    assert.deepEqual(details.arguments.compiled_truth, { redacted: true, length: 'Created through the MCP server. [PDF](.raw/public.pdf)'.length });
    assert.equal(JSON.stringify(details.arguments).includes('Created through the MCP server'), false);
    await db.close?.();
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP Git-backed mutations reject missing commit messages and provenance', async () => {
  const fixture = await createFixture('bigbrain-mcp-mutation-metadata-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({ config, host: '127.0.0.1', port: 0, authToken: 'secret', syncIntervalMs: 0, gitBackupEnabled: false });
    const response = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      __withoutMutationMetadata: true,
      arguments: { path: 'people/missing-metadata', title: 'Missing metadata', body: 'Should not write.' },
    }, 'secret');
    assert.equal(response.error.code, -32603);
    assert.match(response.error.message, /requires a valid commit_message and provenance/);
    await assert.rejects(() => fs.access(path.join(fixture.brainHome, 'people', 'missing-metadata.md')));
  } finally {
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP page mutations reject missing or invalid timeline significance', async () => {
  const fixture = await createFixture('bigbrain-mcp-significance-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({ config, host: '127.0.0.1', port: 0, authToken: 'secret', syncIntervalMs: 0, gitBackupEnabled: false });
    const baseArguments = {
      path: 'people/missing-significance',
      title: 'Missing significance',
      body: 'Should not write.',
      timeline_entry: 'Should not write.',
      commit_message: 'Test significance validation',
      provenance: {
        event_id: 'test:missing-significance',
        source_type: 'assistant_chat',
        source_label: 'MCP server test',
        source_message: 'MCP server test source message',
      },
    };
    const missing = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      __withoutTimelineSignificance: true,
      arguments: baseArguments,
    }, 'secret');
    assert.equal(missing.error.code, -32603);
    assert.match(missing.error.message, /create_page requires significance/);

    const updateMissing = await rpc(running.url, 'tools/call', {
      name: 'update_page',
      __withoutTimelineSignificance: true,
      arguments: {
        path: 'people/missing-significance',
        body: 'Should not write.',
        timeline_entry: 'Should not write.',
        ...baseArguments,
      },
    }, 'secret');
    assert.equal(updateMissing.error.code, -32603);
    assert.match(updateMissing.error.message, /update_page requires significance/);

    const invalid = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: { ...baseArguments, significance: 'trivial' },
    }, 'secret');
    assert.equal(invalid.error.code, -32603);
    assert.match(invalid.error.message, /create_page requires significance/);
    await assert.rejects(() => fs.access(path.join(fixture.brainHome, 'people', 'missing-significance.md')));
  } finally {
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP advertises search with whole page context and keeps query as a deprecated retrieval-only alias', async () => {
  const fixture = await createFixture('bigbrain-mcp-search-query-');
  let running;
  const originalApiKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    await fs.mkdir(path.join(fixture.brainHome, 'people'), { recursive: true });
    await fs.writeFile(path.join(fixture.brainHome, 'people', 'mcp-query.md'), `---
title: MCP Query
---
# MCP Query

MCP query retrieval target.
`, 'utf8');
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    const search = listed.result.tools.find((tool) => tool.name === 'search');
    const query = listed.result.tools.find((tool) => tool.name === 'query');
    assert.deepEqual(search.inputSchema.properties.mode.enum, ['conservative', 'balanced', 'tokenmax']);
    assert.equal(search.inputSchema.properties.explain.type, 'boolean');
    assert.equal(query, undefined);
    assert.match(search.description, /retrieval_context/);

    const searched = await rpc(running.url, 'tools/call', {
      name: 'search',
      arguments: { query: 'MCP query retrieval target', mode: 'conservative' },
    }, 'secret');
    assert.equal(searched.error, undefined, searched.error?.message);
    assert.match(searched.result.structuredContent.retrieval_context.context, /MCP query retrieval target/);
    assert.equal(searched.result.structuredContent.answer, undefined);
    const compact = JSON.parse(searched.result.content[0].text);
    assert.deepEqual(compact.retrieval_context, searched.result.structuredContent.retrieval_context);
    assert.equal(compact.fused[0].revision, searched.result.structuredContent.fused[0].revision);
    assert.equal(compact.lexical, undefined);
    assert.ok(searched.result.structuredContent.lexical.length);
    assert.equal(searched.result.content[0].text.match(/MCP query retrieval target/g).length, 1);

    const queried = await rpc(running.url, 'tools/call', {
      name: 'query',
      arguments: {
        query: 'MCP query retrieval target',
        mode: 'conservative',
        explain: true,
      },
    }, 'secret');
    assert.equal(queried.error, undefined, queried.error?.message);
    assert.equal(queried.result.structuredContent.search.fused[0].slug, 'people/mcp-query');
    assert.equal(queried.result.structuredContent.search.fused[0].evidence.length > 0, true);
    assert.equal(queried.result.structuredContent.answer, null);
    assert.match(queried.result.structuredContent.warnings.join('\n'), /query is deprecated/);
    assert.match(queried.result.structuredContent.search.retrieval_context.context, /MCP query retrieval target/);
  } finally {
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP pages/query filters indexed front matter and returns compact counts', async () => {
  const fixture = await createFixture('bigbrain-mcp-pages-query-');
  let running;
  try {
    await fs.mkdir(path.join(fixture.brainHome, 'people'), { recursive: true });
    await fs.mkdir(path.join(fixture.brainHome, 'deals'), { recursive: true });
    await fs.writeFile(path.join(fixture.brainHome, 'people', 'alice.md'), `---
title: Alice Example
status: active
relationship_importance: 1
next_touchpoint_at: 2026-08-27T09:00:00Z
---
# Alice Example

Active person.
`, 'utf8');
    await fs.writeFile(path.join(fixture.brainHome, 'people', 'bob.md'), `---
title: Bob Example
status: inactive
relationship_importance: 4
next_touchpoint_at: 2026-09-10T09:00:00Z
---
# Bob Example

Inactive person.
`, 'utf8');
    await fs.writeFile(path.join(fixture.brainHome, 'deals', 'deal-a.md'), `---
title: Active Deal
status: active
---
# Active Deal

Active deal.
`, 'utf8');

    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    const queryTool = listed.result.tools.find((tool) => tool.name === 'pages/query');
    assert.ok(queryTool);
    assert.equal(queryTool.inputSchema.properties.filters.type, 'array');
    assert.equal(queryTool.inputSchema.properties.count_only.type, 'boolean');

    const queried = await rpc(running.url, 'tools/call', {
      name: 'pages/query',
      arguments: {
        path_prefix: 'people',
        filters: [
          { field: 'status', operator: 'eq', value: 'active' },
          { field: 'next_touchpoint_at', operator: 'lte', value: '2026-08-27T12:00:00Z' },
        ],
        fields: ['status', 'relationship_importance', 'next_touchpoint_at'],
        order_by: [{ field: 'relationship_importance', direction: 'asc' }],
        as_of: '2026-08-27T12:00:00Z',
        limit: 10,
      },
    }, 'secret');
    assert.equal(queried.error, undefined, queried.error?.message);
    assert.equal(queried.result.structuredContent.total, 1);
    assert.equal(queried.result.structuredContent.pages[0].slug, 'people/alice');
    assert.deepEqual(queried.result.structuredContent.pages[0].frontmatter, {
      status: 'active',
      relationship_importance: 1,
      next_touchpoint_at: '2026-08-27T09:00:00Z',
    });

    const counted = await rpc(running.url, 'tools/call', {
      name: 'pages/query',
      arguments: {
        type: 'people',
        filters: [{ field: 'status', operator: 'exists' }],
        count_only: true,
      },
    }, 'secret');
    assert.equal(counted.error, undefined, counted.error?.message);
    assert.equal(counted.result.structuredContent.total, 2);
    assert.deepEqual(counted.result.structuredContent.pages, []);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP Keep in Touch tools manage overlay overlay state without hydrating person pages', async () => {
  const fixture = await createFixture('bigbrain-mcp-keep-in-touch-');
  let running;
  const originalApiKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    await fs.mkdir(path.join(fixture.brainHome, 'people'), { recursive: true });
    const personPath = path.join(fixture.brainHome, 'people', 'alice.md');
    await fs.writeFile(personPath, `---
title: Alice Example
---
# Alice Example

Active person.
`, 'utf8');
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    const listDue = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/list_due');
    const review = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/review');
    const recordReview = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/record_review');
    const setEnabled = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/set_enabled');
    const enroll = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/enroll');
    assert.ok(listDue);
    assert.ok(review);
    assert.ok(recordReview);
    assert.ok(setEnabled);
    assert.ok(enroll);
    assert.equal(enroll.inputSchema.properties.priority.maximum, 5);
    assert.equal(review.inputSchema.properties.limit.default, 20);
    assert.equal(review.inputSchema.properties.limit.maximum, 100);
    assert.equal(recordReview.inputSchema.properties.limit.default, 20);
    assert.equal(recordReview.inputSchema.required.includes('limit'), true);
    assert.deepEqual(recordReview.inputSchema.properties.decisions.items.properties.outcome.enum, ['added', 'frequency_changed', 'due', 'no_change', 'needs_review']);

    await fs.writeFile(path.join(fixture.brainHome, 'people', 'unindexed.md'), '# Unindexed person\n', 'utf8');

    const enrolled = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/enroll',
      arguments: {
        page_slug: 'people/alice',
        priority: 2,
        stage: 'new',
        cadence_days: 3,
        next_due_at: '2026-08-27T08:00:00Z',
      },
    }, 'secret');
    assert.equal(enrolled.error, undefined, enrolled.error?.message);
    assert.equal(enrolled.result.structuredContent.summary.enrolled, 1);

    const due = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/list_due',
      arguments: { as_of: '2026-08-27T12:00:00Z' },
    }, 'secret');
    assert.equal(due.error, undefined, due.error?.message);
    assert.equal(due.result.structuredContent.records[0].page_slug, 'people/alice');
    assert.equal(due.result.structuredContent.records[0].priority, 2);
    assert.equal(due.result.structuredContent.as_of, '2026-08-27T12:00:00.000Z');
    assert.equal(due.result.structuredContent.next_cursor, null);
    assert.equal(listDue.inputSchema.properties.cursor.minimum, 0);
    const emptyReview = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/review',
      arguments: { as_of: '1900-01-01T00:00:00Z' },
    }, 'secret');
    assert.equal(emptyReview.error, undefined, emptyReview.error?.message);
    const window = emptyReview.result.structuredContent.review;
    const recordedReview = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/record_review',
      arguments: {
        review_id: window.review_id, as_of: window.as_of,
        limit: window.limit, cursor_before: window.cursor_before, decisions: [],
      },
    }, 'secret');
    assert.equal(recordedReview.error, undefined, recordedReview.error?.message);
    assert.equal(recordedReview.result.structuredContent.review.status, 'recorded');
    const indexDb = await openDatabase(config);
    try {
      assert.equal(await getPageRecord(indexDb, 'people/unindexed') ?? null, null,
        'Overlay mutations must not trigger an unrelated Brain sync');
      for (let index = 0; index < 104; index += 1) {
        await upsertOverlayRecord(indexDb, {
          ownerKey: 'local', overlayId: 'keep-in-touch', recordType: 'person',
          scopeKey: `page:people/queue-${index}`,
          data: { next_due_at: '2026-08-27T08:00:00Z' },
        });
      }

    } finally {
      await indexDb.close?.();
    }


    const firstQueue = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/list_due',
      arguments: { as_of: '2026-08-27T12:00:00Z', limit: 100 },
    }, 'secret');
    const firstPage = firstQueue.result.structuredContent;
    assert.equal(firstPage.records.length, 100);
    assert.equal(firstPage.next_cursor, 100);
    const lastQueue = await rpc(running.url, 'tools/call', {
      name: 'overlays_keep_in_touch_list_due',
      arguments: { as_of: firstPage.as_of, limit: 100, cursor: firstPage.next_cursor },
    }, 'secret');
    const lastPage = lastQueue.result.structuredContent;
    assert.equal(lastPage.records.length, 5);
    assert.equal(lastPage.next_cursor, null);
    assert.equal(new Set([...firstPage.records, ...lastPage.records].map((row) => row.page_slug)).size, 105);

    const frequencyTool = listed.result.tools.find((tool) => tool.name === 'overlays/keep-in-touch/set_frequency');
    assert.ok(frequencyTool.inputSchema.properties.frequency_days.enum.includes(null));
    assert.ok(frequencyTool.inputSchema.required.includes('provenance'));
    const disabledFrequency = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/set_frequency',
      arguments: { page_slug: 'people/alice', frequency_days: null },
    }, 'secret');
    assert.equal(disabledFrequency.error, undefined, disabledFrequency.error?.message);
    const disabledPerson = disabledFrequency.result.structuredContent.records.find((row) => row.page_slug === 'people/alice');
    assert.equal(disabledPerson.frequency_days, null);
    assert.equal(disabledPerson.next_due_at, null);
    assert.equal(disabledPerson.is_due, false);
    const enabledFrequency = await rpc(running.url, 'tools/call', {
      name: 'overlays_keep_in_touch_set_frequency',
      arguments: { page_slug: 'people/alice', frequency_days: 3 },
    }, 'secret');
    assert.equal(enabledFrequency.error, undefined, enabledFrequency.error?.message);

    const contacted = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/log_contact',
      arguments: { page_slug: 'people/alice', contacted_at: '2026-08-27T12:00:00Z' },
    }, 'secret');
    assert.equal(contacted.error, undefined, contacted.error?.message);
    assert.equal(contacted.result.structuredContent.records[0].next_due_at, '2026-08-30T12:00:00.000Z');

    const markdown = await fs.readFile(personPath, 'utf8');
    assert.doesNotMatch(markdown, /Keep in Touch contact logged\./);
    assert.doesNotMatch(markdown, /keep_in_touch_/);

    const disabled = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/set_enabled',
      arguments: { enabled: false },
    }, 'secret');
    assert.equal(disabled.error, undefined, disabled.error?.message);
    assert.equal(disabled.result.structuredContent.overlay.enabled, false);
    const paused = await rpc(running.url, 'tools/call', {
      name: 'overlays/keep-in-touch/review',
      arguments: { as_of: '2026-08-27T12:00:00Z' },
    }, 'secret');
    assert.equal(paused.error, undefined, paused.error?.message);
    assert.equal(paused.result.structuredContent.review.status, 'disabled');
  } finally {
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP server exposes brain-specific filing rules for harness routing', async () => {
  const fixture = await createFixture('bigbrain-mcp-filing-rules-');
  let running;
  try {
    await fs.writeFile(path.join(fixture.brainHome, 'FILING.md'), `---
type: note
title: Filing Rules
created: 2026-06-19
---

# Filing Rules

Shared cross-folder routing guidance.

## Filing Principles

- File by primary subject, not recipient context.
- Use collection FILING files for folder-specific rules.

## Page Shape

- YAML frontmatter with title and optional metadata.
- Append-only timeline evidence.
`, 'utf8');

    await fs.mkdir(path.join(fixture.brainHome, 'organizations'), { recursive: true });
    await fs.writeFile(path.join(fixture.brainHome, 'organizations', 'FILING.md'), `---
type: note
title: Organizations
created: 2026-06-18
---

# Organizations

One page per organization.

## What Goes Here

- Institutional partners, government bodies, universities, vendors, companies, advisory groups, and other organizations.

## What Does Not Go Here

- Individual people; use [People](../people/README.md).
`, 'utf8');

    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const rules = await rpc(running.url, 'tools/call', {
      name: 'filing_rules',
      arguments: {},
    }, 'secret');

    assert.equal(rules.error, undefined, rules.error?.message);
    assert.match(rules.result.content[0].text, /# BigBrain Filing Rules/);
    assert.match(rules.result.content[0].text, /## Shared Guidance \(FILING.md\)/);
    assert.match(rules.result.content[0].text, /### organizations \(organizations\/FILING.md\)/);
    assert.doesNotMatch(rules.result.content[0].text, /recommendation/i);
    assert.equal(rules.result.structuredContent.recommendation, undefined);
    assert.equal(rules.result.structuredContent.shared_guidance.path, 'FILING.md');
    assert.match(rules.result.structuredContent.shared_guidance.markdown, /Shared cross-folder routing guidance/);
    assert.deepEqual(rules.result.structuredContent.filing_principles, [
      'File by primary subject, not recipient context.',
      'Use collection FILING files for folder-specific rules.',
    ]);
    assert.deepEqual(rules.result.structuredContent.page_shape, [
      'YAML frontmatter with title and optional metadata.',
      'Append-only timeline evidence.',
    ]);
    const organizations = rules.result.structuredContent.collections.find((collection) => collection.name === 'organizations');
    assert.equal(organizations.path, 'organizations/');
    assert.equal(organizations.filing_path, 'organizations/FILING.md');
    assert.equal(organizations.readme_path, null);
    assert.deepEqual(organizations.what_goes_here, [
      'Institutional partners, government bodies, universities, vendors, companies, advisory groups, and other organizations.',
    ]);
    assert.match(organizations.markdown, /One page per organization/);
    assert.equal(rules.result.structuredContent.raw_file_rules.create_with_page_tool, 'create_raw_file_with_page');
    assert.match(rules.result.content[0].text, /Use deliverables\/.raw when the raw file is an owned output/);
    assert.match(rules.result.content[0].text, /Every valuable raw artifact has exactly one same-basename Markdown sidecar/);
    assert.equal(
      rules.result.structuredContent.raw_file_rules.examples.some((example) => example.raw_path.startsWith('deliverables/.raw/')),
      true,
    );
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP server supports raw file CRUD tools', async () => {
  const fixture = await createFixture('bigbrain-mcp-raw-crud-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const created = await rpc(running.url, 'tools/call', {
      name: 'create_raw_file',
      arguments: {
        path: 'sources/.raw/mcp-crud.txt',
        raw_content_text: 'first version',
        mime_type: 'text/plain',
      },
    }, 'secret');
    assert.equal(created.error, undefined, created.error?.message);
    assert.equal(created.result.structuredContent.path, 'sources/.raw/mcp-crud.txt');
    assert.equal(created.result.structuredContent.size, 'first version'.length);

    const readInitial = await rpc(running.url, 'tools/call', {
      name: 'read_raw_file',
      arguments: { path: 'sources/.raw/mcp-crud.txt' },
    }, 'secret');
    assert.equal(Buffer.from(readInitial.result.structuredContent.content_base64, 'base64').toString('utf8'), 'first version');

    const updated = await rpc(running.url, 'tools/call', {
      name: 'update_raw_file',
      arguments: {
        path: 'sources/.raw/mcp-crud.txt',
        raw_content_text: 'second version',
        mime_type: 'text/plain',
      },
    }, 'secret');
    assert.equal(updated.result.structuredContent.size, 'second version'.length);

    const renamed = await rpc(running.url, 'tools/call', {
      name: 'rename_raw_file',
      arguments: {
        from_path: 'sources/.raw/mcp-crud.txt',
        to_path: 'sources/.raw/mcp-crud-renamed.txt',
      },
    }, 'secret');
    assert.equal(renamed.result.structuredContent.previous_path, 'sources/.raw/mcp-crud.txt');
    assert.equal(renamed.result.structuredContent.path, 'sources/.raw/mcp-crud-renamed.txt');

    const listed = await rpc(running.url, 'tools/call', {
      name: 'list_raw_files',
      arguments: { path: 'sources/.raw' },
    }, 'secret');
    assert.deepEqual(listed.result.structuredContent.files.map((entry) => entry.path), ['sources/.raw/mcp-crud-renamed.txt']);

    const deleted = await rpc(running.url, 'tools/call', {
      name: 'delete_raw_file',
      arguments: { path: 'sources/.raw/mcp-crud-renamed.txt' },
    }, 'secret');
    assert.deepEqual(deleted.result.structuredContent, { path: 'sources/.raw/mcp-crud-renamed.txt', deleted: true });
    await assert.rejects(() => fs.stat(path.join(fixture.brainHome, 'sources', '.raw', 'mcp-crud-renamed.txt')), /ENOENT/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP server rejects oversized raw uploads and oversized request bodies', async () => {
  const fixture = await createFixture('bigbrain-mcp-raw-limit-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    config.rawFileMaxBytes = 10;
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const oversizedRaw = await rpc(running.url, 'tools/call', {
      name: 'create_raw_file',
      arguments: {
        path: 'sources/.raw/too-large.txt',
        raw_content_text: 'this is too large',
        mime_type: 'text/plain',
      },
    }, 'secret');
    assert.match(oversizedRaw.error.message, /Raw file is too large/);
    await assert.rejects(() => fs.stat(path.join(fixture.brainHome, 'sources', '.raw', 'too-large.txt')), /ENOENT/);

    const response = await fetch(running.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'create_raw_file',
          arguments: {
            path: 'sources/.raw/request-too-large.txt',
            raw_content_text: 'x'.repeat(1_100_000),
          },
        },
      }),
    });
    assert.equal(response.status, 413);
    const payload = await response.json();
    assert.equal(payload.error.code, -32013);
    assert.match(payload.error.message, /MCP request body is too large/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP server uploads raw files with associated brain pages', async () => {
  const fixture = await createFixture('bigbrain-mcp-raw-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const pdfBytes = Buffer.from('%PDF-1.4\nmcp upload\n%%EOF\n', 'utf8');
    const created = await rpc(running.url, 'tools/call', {
      name: 'create_raw_file_with_page',
      arguments: {
        raw_path: 'sources/.raw/mcp-upload.pdf',
        raw_content_base64: pdfBytes.toString('base64'),
        mime_type: 'application/pdf',
        page_path: 'sources/.raw/mcp-upload',
        title: 'MCP Upload',
        body: 'Uploaded through the MCP raw file tool.',
        timeline_entry: 'Uploaded source PDF through MCP.',
        frontmatter: { tags: ['mcp', 'source'] },
      },
    }, 'secret');

    assert.equal(created.error, undefined, created.error?.message);
    assert.equal(created.result.structuredContent.raw_file.path, 'sources/.raw/mcp-upload.pdf');
    assert.equal(created.result.structuredContent.raw_file.size, pdfBytes.length);
    assert.equal(created.result.structuredContent.page.slug, 'sources/.raw/mcp-upload');
    assert.equal(created.result.structuredContent.page.frontmatter.raw_file, 'sources/.raw/mcp-upload.pdf');
    assert.doesNotMatch(created.result.structuredContent.page.markdown, /## Source File/);
    assert.equal(created.result.structuredContent.page_health.ok, true);

    const storedRaw = await fs.readFile(path.join(fixture.brainHome, 'sources', '.raw', 'mcp-upload.pdf'));
    assert.deepEqual(storedRaw, pdfBytes);

    const db = await openDatabase(config);
    const record = await getPageRecord(db, 'sources/.raw/mcp-upload');
    assert.equal(record.title, 'MCP Upload');
    assert.match(record.compiled_truth, /Uploaded through the MCP raw file tool/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP list tool supports limit and ordering params', async () => {
  const fixture = await createFixture('bigbrain-mcp-list-');
  let running;
  try {
    const peopleDir = path.join(fixture.brainHome, 'people');
    await fs.mkdir(peopleDir, { recursive: true });
    await fs.writeFile(path.join(peopleDir, 'person-2.md'), '# Person 2\n', 'utf8');
    await fs.writeFile(path.join(peopleDir, 'person-10.md'), '# Person 10\n', 'utf8');
    await fs.writeFile(path.join(peopleDir, 'person-1.md'), '# Person 1\n', 'utf8');
    await fs.utimes(path.join(peopleDir, 'person-2.md'), new Date('2026-06-17T10:00:00Z'), new Date('2026-06-17T10:00:00Z'));
    await fs.utimes(path.join(peopleDir, 'person-10.md'), new Date('2026-06-17T12:00:00Z'), new Date('2026-06-17T12:00:00Z'));
    await fs.utimes(path.join(peopleDir, 'person-1.md'), new Date('2026-06-17T11:00:00Z'), new Date('2026-06-17T11:00:00Z'));

    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const listedTools = await rpc(running.url, 'tools/list', {}, 'secret');
    const listTool = listedTools.result.tools.find((tool) => tool.name === 'list');
    assert.deepEqual(listTool.inputSchema.properties.order_by.enum, ['updated_at', 'created_at', 'alphanumeric']);

    const alpha = await rpc(running.url, 'tools/call', {
      name: 'list',
      arguments: { path: 'people', recursive: false },
    }, 'secret');
    assert.equal(Array.isArray(alpha.result.structuredContent), false);
    assert.deepEqual(alpha.result.structuredContent.pages.map((entry) => entry.path), [
      'people/person-1.md',
      'people/person-2.md',
      'people/person-10.md',
    ]);
    assert.match(alpha.result.structuredContent.pages[0].created_at, /^\d{4}-\d{2}-\d{2}T/);

    const recent = await rpc(running.url, 'tools/call', {
      name: 'list',
      arguments: { path: 'people', recursive: false, order_by: 'updated_at', limit: 2 },
    }, 'secret');
    assert.deepEqual(recent.result.structuredContent.pages.map((entry) => entry.path), [
      'people/person-10.md',
      'people/person-1.md',
    ]);

    const filtered = await rpc(running.url, 'tools/call', {
      name: 'list',
      arguments: {
        path: 'people',
        recursive: false,
        order_by: 'updated_at',
        updated_since: '2026-06-17T11:00:00Z',
        updated_until: '2026-06-17T12:00:00Z',
      },
    }, 'secret');
    assert.deepEqual(filtered.result.structuredContent.pages.map((entry) => entry.path), [
      'people/person-10.md',
      'people/person-1.md',
    ]);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP OAuth allowlist mode accepts per-user tokens and attributes writes', async () => {
  const fixture = await createFixture('bigbrain-mcp-oauth-');
  const token = 'bbmcp_test-token';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [{
      token_hash: hashToken(token),
      email: 'teammate@example.com',
      name: 'Team Mate',
      provider: 'google',
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    }],
    states: [],
  }, null, 2)}\n`);

  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['teammate@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const connect = await fetch(running.url.replace('/mcp', '/connect'));
    assert.equal(connect.status, 200);
    const connectHtml = await connect.text();
    assert.match(connectHtml, /<h1>Example Brain<\/h1>/);
    assert.match(connectHtml, /Sign in with Google to open the browser dashboard/);
    assert.match(connectHtml, /href="\/auth\/start\?redirect=%2Fdashboard"/);
    assert.match(connectHtml, /standard OAuth discovery endpoints/);
    assert.doesNotMatch(connectHtml, /bigbrain connect codex/);
    assert.match(connectHtml, /The BigBrain CLI is not required/);
    assert.doesNotMatch(connectHtml, /MCP config/);
    assert.doesNotMatch(connectHtml, /Copy endpoint/);
    assert.doesNotMatch(connectHtml, /No bearer token is shown here/);
    assert.doesNotMatch(connectHtml, /teammate@example\.com/);
    assert.doesNotMatch(connectHtml, /Continue with Google/);
    assert.doesNotMatch(connectHtml, /bbmcp_/);

    const manualStart = await fetch(running.url.replace('/mcp', '/auth/start'), { redirect: 'manual' });
    assert.equal(manualStart.status, 302);
    assert.match(manualStart.headers.get('location'), /^https:\/\/accounts\.google\.com\//);

    const dashboard = await fetch(running.url.replace('/mcp', '/dashboard'), { redirect: 'manual' });
    assert.equal(dashboard.status, 302);
    assert.match(dashboard.headers.get('location'), /^\/dashboard\/auth\/start\?redirect=%2Fdashboard/);

    const dashboardStart = await fetch(running.url.replace('/mcp', '/dashboard/auth/start?redirect=/dashboard'), { redirect: 'manual' });
    assert.equal(dashboardStart.status, 302);
    assert.match(dashboardStart.headers.get('location'), /^https:\/\/accounts\.google\.com\//);

    const unauthorized = await fetch(running.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer nope',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(unauthorized.status, 401);

    const created = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'people/oauth-test',
        title: 'OAuth Test',
        body: 'Created with a per-user MCP token.',
        timeline_entry: 'Created through hosted MCP.',
      },
    }, token);

    assert.equal(created.error, undefined, created.error?.message);
    assert.match(created.result.structuredContent.timeline, /Created through hosted MCP\. \(via teammate@example\.com\)/);

    const stored = JSON.parse(await fs.readFile(tokenStorePath, 'utf8'));
    assert.match(stored.tokens[0].last_used_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP OAuth scopes filter hosted tools by policy layer', async () => {
  const fixture = await createFixture('bigbrain-mcp-policy-');
  const readToken = 'bbmcp_read-token';
  const createToken = 'bbmcp_create-token';
  const publishToken = 'bbmcp_publish-token';
  const rawDeleteToken = 'bbmcp_raw-delete-token';
  const gitToken = 'bbmcp_git-token';
  const maintenanceToken = 'bbmcp_maintenance-token';
  const legacyWriteToken = 'bbmcp_legacy-write-token';
  const dashboardToken = 'bbdash_not-an-mcp-token';
  const adminToken = 'bbmcp_admin-token';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [
      scopedToken(readToken, 'reader@example.com', 'brain:read'),
      scopedToken(createToken, 'creator@example.com', 'brain:read brain:create'),
      scopedToken(publishToken, 'publisher@example.com', 'brain:read brain:publish'),
      scopedToken(rawDeleteToken, 'raw@example.com', 'brain:read brain:raw:destructive'),
      scopedToken(gitToken, 'git@example.com', 'brain:read brain:git-backup'),
      scopedToken(maintenanceToken, 'maintenance@example.com', 'brain:read brain:maintenance'),
      scopedToken(legacyWriteToken, 'legacy@example.com', 'brain:read brain:write'),
      scopedToken(dashboardToken, 'dashboard@example.com', 'dashboard:read'),
      scopedToken(adminToken, 'admin@example.com', 'brain:admin'),
    ],
    states: [],
    clients: [],
    codes: [],
  }, null, 2)}\n`);

  let running;
  try {
    await fs.rm(path.join(fixture.brainHome, 'page-schemas.yaml'));
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['reader@example.com', 'creator@example.com', 'publisher@example.com', 'raw@example.com', 'git@example.com', 'maintenance@example.com', 'legacy@example.com', 'dashboard@example.com', 'admin@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const readTools = toolNames(await rpc(running.url, 'tools/list', {}, readToken));
    assert.equal(readTools.includes('substack/workflow'), true);
    assert.equal(readTools.includes('substack_workflow'), true);
    assert.equal(readTools.includes('substack/ledger'), false);
    assert.equal(readTools.includes('substack_ledger'), false);
    const readLedger = await rpc(running.url, 'tools/call', { name: 'substack/ledger', arguments: { operation: 'status', input: {} } }, readToken);
    assert.equal(readLedger.error.code, -32003);
    assert.equal(readTools.includes('read'), true);
    assert.equal(readTools.includes('tasks/summary'), true);
    assert.equal(readTools.includes('tasks/get'), true);
    assert.equal(readTools.includes('tasks/hygiene'), true);
    assert.equal(readTools.includes('get_page_visibility'), true);
    assert.equal(readTools.includes('groups_list'), true);
    assert.equal(readTools.includes('groups_get'), true);
    assert.equal(readTools.includes('groups_upsert'), false);
    assert.equal(readTools.includes('set_page_visibility'), false);
    assert.equal(readTools.includes('create_page'), false);
    assert.equal(readTools.includes('update_raw_file'), false);
    assert.equal(readTools.includes('maintenance/sync'), false);
    const unknown = await rpc(running.url, 'tools/call', { name: 'future_unmapped_tool', arguments: {} }, readToken);
    assert.equal(unknown.error.code, -32003);
    assert.match(unknown.error.message, /not enabled by hosted MCP tool policy/);
    const readWrite = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'people/read-denied',
        title: 'Read Denied',
        body: 'Should not write.',
        timeline_entry: 'Denied.',
      },
    }, readToken);
    assert.equal(readWrite.error.code, -32003);
    assert.match(readWrite.error.message, /requires brain:create or brain:write scope/);

    const createTools = toolNames(await rpc(running.url, 'tools/list', {}, createToken));
    assert.equal(createTools.includes('create_page'), true);
    assert.equal(createTools.includes('create_raw_file'), true);
    assert.equal(createTools.includes('groups_upsert'), false);
    assert.equal(createTools.includes('set_page_visibility'), false);
    assert.equal(createTools.includes('update_raw_file'), false);
    assert.equal(createTools.includes('maintenance/git_backup'), false);
    assert.equal(createTools.includes('schemas/bootstrap'), false);
    const created = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'people/create-allowed',
        title: 'Create Allowed',
        body: 'Created with create scope.',
        timeline_entry: 'Created by scoped policy test.',
      },
    }, createToken);
    assert.equal(created.error, undefined, created.error?.message);
    assert.match(created.result.structuredContent.timeline, /via creator@example\.com/);
    const createPublish = await rpc(running.url, 'tools/call', {
      name: 'set_page_visibility',
      arguments: { path: 'people/create-allowed', visibility: 'public' },
    }, createToken);
    assert.equal(createPublish.error.code, -32003);
    assert.match(createPublish.error.message, /requires brain:publish scope/);
    const createPublicGroup = await rpc(running.url, 'tools/call', {
      name: 'groups_upsert',
      arguments: { slug: 'scope-bypass', title: 'Scope Bypass', visibility: 'public', pages: [{ page_slug: 'people/create-allowed' }] },
    }, createToken);
    assert.equal(createPublicGroup.error.code, -32003);
    assert.match(createPublicGroup.error.message, /requires brain:publish scope/);
    const createRawDelete = await rpc(running.url, 'tools/call', {
      name: 'delete_raw_file',
      arguments: { path: 'sources/.raw/missing.txt' },
    }, createToken);
    assert.equal(createRawDelete.error.code, -32003);
    assert.match(createRawDelete.error.message, /requires brain:raw:destructive scope/);

    const publishTools = toolNames(await rpc(running.url, 'tools/list', {}, publishToken));
    assert.equal(publishTools.includes('set_page_visibility'), true);
    assert.equal(publishTools.includes('groups_upsert'), true);
    assert.equal(publishTools.includes('create_page'), false);
    const published = await rpc(running.url, 'tools/call', {
      name: 'set_page_visibility',
      arguments: { path: 'people/create-allowed', visibility: 'public' },
    }, publishToken);
    assert.equal(published.error, undefined, published.error?.message);
    assert.equal(published.result.structuredContent.visibility, 'public');
    assert.equal(published.result.structuredContent.public_url, 'https://brain.example.test/public/people/create-allowed');
    assert.equal(published.result.structuredContent.public_url_path, '/public/people/create-allowed');
    assert.equal(
      published.result.structuredContent.page_url,
      `https://brain.example.test/dashboard/page/${config.brainId}/people/create-allowed`,
    );
    assert.equal(
      published.result.structuredContent.local_url,
      `http://127.0.0.1:55559/page/${config.brainId}/people/create-allowed`,
    );
    const publicGroup = await rpc(running.url, 'tools/call', {
      name: 'groups_upsert',
      arguments: {
        slug: 'publish-allowed',
        title: 'Publish Allowed',
        visibility: 'public',
        pages: [{ page_slug: 'people/create-allowed', public_summary: 'Safe summary.' }],
      },
    }, publishToken);
    assert.equal(publicGroup.error, undefined, publicGroup.error?.message);
    assert.equal(publicGroup.result.structuredContent.public_url, 'https://brain.example.test/shared/publish-allowed');

    const rawTools = toolNames(await rpc(running.url, 'tools/list', {}, rawDeleteToken));
    assert.equal(rawTools.includes('update_raw_file'), true);
    assert.equal(rawTools.includes('rename_raw_file'), true);
    assert.equal(rawTools.includes('delete_raw_file'), true);
    assert.equal(rawTools.includes('create_page'), false);

    const gitTools = toolNames(await rpc(running.url, 'tools/list', {}, gitToken));
    assert.equal(gitTools.includes('maintenance/git_backup'), true);
    assert.equal(gitTools.includes('maintenance/sync'), false);
    assert.equal(gitTools.includes('create_page'), false);

    const maintenanceTools = toolNames(await rpc(running.url, 'tools/list', {}, maintenanceToken));
    assert.equal(maintenanceTools.includes('maintenance/sync'), true);
    assert.equal(maintenanceTools.includes('maintenance/git_backup'), false);
    assert.equal(maintenanceTools.includes('create_page'), false);

    const legacyTools = toolNames(await rpc(running.url, 'tools/list', {}, legacyWriteToken));
    assert.equal(legacyTools.includes('create_page'), true);
    assert.equal(legacyTools.includes('update_page'), true);
    assert.equal(legacyTools.includes('groups_upsert'), false);
    assert.equal(legacyTools.includes('set_page_visibility'), false);
    assert.equal(legacyTools.includes('update_raw_file'), false);
    assert.equal(legacyTools.includes('maintenance/git_backup'), false);
    assert.equal(legacyTools.includes('maintenance/sync'), false);
    assert.equal(legacyTools.includes('audit/list'), false);

    const dashboardTools = toolNames(await rpc(running.url, 'tools/list', {}, dashboardToken));
    assert.deepEqual(dashboardTools, []);

    const adminTools = toolNames(await rpc(running.url, 'tools/list', {}, adminToken));
    assert.equal(adminTools.includes('maintenance/git_backup'), true);
    assert.equal(adminTools.includes('maintenance/sync'), true);
    assert.equal(adminTools.includes('delete_raw_file'), true);
    assert.equal(adminTools.includes('create_page'), true);
    assert.equal(adminTools.includes('set_page_visibility'), true);
    assert.equal(adminTools.includes('groups_upsert'), true);
    assert.equal(adminTools.includes('audit/list'), true);
    assert.equal(adminTools.includes('audit/export'), true);
    const synced = await rpc(running.url, 'tools/call', { name: 'maintenance/sync', arguments: {} }, adminToken);
    assert.equal(synced.error, undefined, synced.error?.message);
    assert.equal(typeof synced.result.structuredContent.index_totals_after_sync.pages, 'number');
    const offline = await rpc(running.url, 'tools/call', {
      name: 'maintenance/sync', arguments: { embedding_mode: 'offline' },
    }, adminToken);
    assert.equal(offline.error, undefined);
    const report = offline.result.structuredContent;
    assert.equal(report.used_embedding_model, null);
    const about = await rpc(running.url, 'tools/call', { name: 'about', arguments: {} }, adminToken);
    const checkpoint = about.result.structuredContent.last_full_sync;
    assert.equal(checkpoint.status, report.status);
    assert.equal(checkpoint.pages, report.index_totals_after_sync.pages);
    assert.equal(checkpoint.embeddings_pending, report.outstanding_work.embeddings_pending);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP task tools resolve the authenticated member and manage task pages', async () => {
  const fixture = await createFixture('bigbrain-mcp-tasks-');
  const token = 'bbmcp_task-token';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [{
      token_hash: hashToken(token),
      email: 'teammate@example.com',
      name: 'Team Mate',
      provider: 'google',
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    }],
    states: [],
    clients: [],
    codes: [],
  }, null, 2)}\n`);

  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'teammate@example.com',
      name: 'Team Mate',
      person_slug: 'people/team-mate',
      role: 'member',
    });
    await upsertMember(db, {
      email: 'inactive@example.com',
      name: 'Inactive',
      person_slug: 'people/inactive',
      status: 'inactive',
    });
    await db.close?.();

    await fs.writeFile(path.join(fixture.brainHome, 'tasks', 'FILING.md'), '# Task Filing\n\nGuidance only.\n', 'utf8');
    await fs.writeFile(path.join(fixture.brainHome, 'tasks', 'README.md'), '# Tasks\n\nCollection overview.\n', 'utf8');

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['teammate@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const listed = await rpc(running.url, 'tools/list', {}, token);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'me'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks/list'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks/summary'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks/get'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks/hygiene'), true);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks_list'), false);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks/enrich'), false);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'tasks_enrich'), false);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'members/list'), true);
    const listTool = listed.result.tools.find((tool) => tool.name === 'tasks/list');
    assert.deepEqual(listTool.inputSchema.properties.status.enum, ['open', 'in_progress', 'waiting', 'done', 'archived']);
    assert.deepEqual(listTool.inputSchema.properties.readiness.enum, ['underspecified', 'ready']);
    assert.deepEqual(listTool.inputSchema.properties.execution_mode.enum, ['agent', 'user', 'interactive']);
    const summaryTool = listed.result.tools.find((tool) => tool.name === 'tasks/summary');
    assert.deepEqual(summaryTool.inputSchema.properties.statuses.items.enum, ['open', 'in_progress', 'waiting', 'done', 'archived']);
    assert.equal(summaryTool.inputSchema.properties.limit.maximum, 100);
    const hygieneTool = listed.result.tools.find((tool) => tool.name === 'tasks/hygiene');
    assert.equal(hygieneTool.inputSchema.properties.stale_days.default, 30);
    assert.equal(hygieneTool.inputSchema.properties.limit.maximum, 100);
    const createTool = listed.result.tools.find((tool) => tool.name === 'tasks/create');
    assert.deepEqual(createTool.inputSchema.properties.status.enum, ['open', 'in_progress', 'waiting', 'done', 'archived']);
    assert.deepEqual(createTool.inputSchema.properties.readiness.enum, ['underspecified', 'ready']);
    assert.deepEqual(createTool.inputSchema.properties.execution_mode.enum, ['agent', 'user', 'interactive']);

    const me = await rpc(running.url, 'tools/call', { name: 'me', arguments: {} }, token);
    assert.equal(me.result.structuredContent.actor.email, 'teammate@example.com');
    assert.equal(me.result.structuredContent.member.person_slug, 'people/team-mate');

    const members = await rpc(running.url, 'tools/call', { name: 'members/list', arguments: {} }, token);
    assert.deepEqual(members.result.structuredContent.members.map((member) => member.person_slug), ['people/team-mate']);

    const created = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Draft ICAIRE update',
        body: `# Draft ICAIRE update

## Summary

Prepare the weekly ICAIRE progress update.

## What Counts as Completed

The update is drafted, checked against the linked initiative, and ready to send.

## Body Context

Use the linked GFEAI 2026 initiative as the source context.

## Open Questions

None.`,
        assignees: ['me'],
        priority: 'p1',
        readiness: 'ready',
        execution_mode: 'agent',
        source: ['initiatives/gfeai-2026'],
        timeline_entry: 'Task created in MCP task test.',
      },
    }, token);
    assert.equal(created.result.structuredContent.slug, 'tasks/draft-icaire-update');
    assert.equal(created.result.structuredContent.readiness, 'ready');
    assert.equal(created.result.structuredContent.execution_mode, 'agent');
    assert.equal(created.result.structuredContent.assignees[0].person_slug, 'people/team-mate');
    const createdTaskMarkdown = await fs.readFile(path.join(fixture.brainHome, 'tasks', 'draft-icaire-update.md'), 'utf8');
    assert.doesNotMatch(createdTaskMarkdown, /^type:/m);

    const inProgress = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        status: 'in_progress',
        timeline_entry: 'Marked in progress in MCP task test.',
      },
    }, token);
    assert.equal(inProgress.error, undefined, inProgress.error?.message);
    assert.equal(inProgress.result.structuredContent.status, 'in_progress');

    const timelineBodyRejected = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        body: '# Draft ICAIRE update\n\nCurrent context.\n\n## Timeline\n\n- This must remain writer-managed.',
        timeline_entry: 'Attempted to supply a writer-managed timeline in task body.',
      },
    }, token);
    assert.equal(timelineBodyRejected.result, undefined);
    assert.match(timelineBodyRejected.error.message, /writer-managed/);

    const blockedRejected = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        status: 'blocked',
        timeline_entry: 'Attempted legacy status in MCP task test.',
      },
    }, token);
    assert.equal(blockedRejected.result, undefined);
    assert.match(blockedRejected.error.message, /Invalid task status: blocked/);

    const mine = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { assignee: 'me', status: 'in_progress' },
    }, token);
    assert.equal(Array.isArray(mine.result.structuredContent), false);
    assert.deepEqual(mine.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update']);

    const readyTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { readiness: 'ready' },
    }, token);
    assert.deepEqual(readyTasks.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update']);

    const agentTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { readiness: 'ready', execution_mode: 'agent' },
    }, token);
    assert.deepEqual(agentTasks.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update']);

    const interactiveMode = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        body: `# Draft ICAIRE update

## Summary

Prepare the weekly ICAIRE progress update.

## What Counts as Completed

The update is drafted, checked against the linked initiative, and ready to send.

## Body Context

Use the linked GFEAI 2026 initiative as the source context.

## Open Questions

What final send wording should be used during the guided review session?`,
        readiness: 'ready',
        execution_mode: 'interactive',
        timeline_entry: 'Marked as ready for guided interactive execution in MCP task test.',
      },
    }, token);
    assert.equal(interactiveMode.error, undefined, interactiveMode.error?.message);
    assert.equal(interactiveMode.result.structuredContent.readiness, 'ready');
    assert.equal(interactiveMode.result.structuredContent.execution_mode, 'interactive');

    const interactiveTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { readiness: 'ready', execution_mode: 'interactive' },
    }, token);
    assert.deepEqual(interactiveTasks.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update']);

    const userMode = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        execution_mode: 'user',
        timeline_entry: 'Marked as user-executed in MCP task test.',
      },
    }, token);
    assert.equal(userMode.error, undefined, userMode.error?.message);
    assert.equal(userMode.result.structuredContent.execution_mode, 'user');

    const agentTasksAfterModeChange = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { readiness: 'ready', execution_mode: 'agent' },
    }, token);
    assert.deepEqual(agentTasksAfterModeChange.result.structuredContent.tasks, []);

    const thinReady = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Granola thin follow-up',
        body: 'Follow up on the meeting suggestion.',
        assignees: ['me'],
        readiness: 'ready',
        execution_mode: 'interactive',
        timeline_entry: 'Created thin ready task from meeting ingest; presentation layers decide whether it needs input.',
      },
    }, token);
    assert.equal(thinReady.error, undefined, thinReady.error?.message);
    assert.equal(thinReady.result.structuredContent.readiness, 'ready');
    assert.equal(thinReady.result.structuredContent.execution_mode, 'interactive');

    const allTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: {},
    }, token);
    assert.deepEqual(allTasks.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update', 'tasks/granola-thin-follow-up']);
    assert.equal(typeof allTasks.result.structuredContent.tasks[0].body, 'string');
    assert.equal(typeof allTasks.result.structuredContent.tasks[0].timeline, 'string');
    assert.equal(typeof allTasks.result.structuredContent.tasks[0].markdown, 'string');
    assert.deepEqual(allTasks.result.structuredContent.tasks[0].source_slugs, ['initiatives/gfeai-2026']);

    const compactFirst = await rpc(running.url, 'tools/call', {
      name: 'tasks/summary',
      arguments: { assignee: 'me', statuses: ['in_progress', 'open'], limit: 1 },
    }, token);
    assert.equal(compactFirst.error, undefined, compactFirst.error?.message);
    assert.equal(compactFirst.result.structuredContent.total, 2);
    assert.equal(compactFirst.result.structuredContent.next_cursor, 1);
    assert.deepEqual(compactFirst.result.structuredContent.tasks.map((task) => task.slug), ['tasks/draft-icaire-update']);
    assert.deepEqual(compactFirst.result.structuredContent.tasks[0].open_questions_state, 'present');
    assert.equal(compactFirst.result.structuredContent.tasks[0].has_substantive_open_questions, true);
    for (const omitted of ['body', 'timeline', 'markdown', 'source_slugs', 'assignees']) {
      assert.equal(omitted in compactFirst.result.structuredContent.tasks[0], false);
    }
    assert.doesNotMatch(JSON.stringify(compactFirst.result), /What final send wording/);

    const compactSecond = await rpc(running.url, 'tools/call', {
      name: 'tasks/summary',
      arguments: { assignee: 'me', statuses: ['in_progress', 'open'], limit: 1, cursor: 1 },
    }, token);
    assert.deepEqual(compactSecond.result.structuredContent.tasks.map((task) => task.slug), ['tasks/granola-thin-follow-up']);
    assert.equal(compactSecond.result.structuredContent.next_cursor, null);
    assert.equal(compactSecond.result.structuredContent.tasks[0].open_questions_state, 'missing');
    assert.equal(compactSecond.result.structuredContent.tasks[0].has_substantive_open_questions, null);

    const selected = await rpc(running.url, 'tools/call', {
      name: 'tasks/get',
      arguments: { path: 'tasks/draft-icaire-update' },
    }, token);
    assert.equal(selected.error, undefined, selected.error?.message);
    assert.match(selected.result.structuredContent.body, /What final send wording/);
    assert.match(selected.result.structuredContent.timeline, /Marked as user-executed/);
    assert.deepEqual(selected.result.structuredContent.source_slugs, ['initiatives/gfeai-2026']);
    assert.equal(typeof selected.result.structuredContent.markdown, 'string');

    const invalidCompactLimit = await rpc(running.url, 'tools/call', {
      name: 'tasks/summary',
      arguments: { limit: 101 },
    }, token);
    assert.match(invalidCompactLimit.error.message, /limit must be an integer between 1 and 100/);
    const invalidCompactCursor = await rpc(running.url, 'tools/call', {
      name: 'tasks/summary',
      arguments: { cursor: -1 },
    }, token);
    assert.match(invalidCompactCursor.error.message, /cursor must be a non-negative integer/);
    const nonTaskGet = await rpc(running.url, 'tools/call', {
      name: 'tasks/get',
      arguments: { path: 'people/team-mate' },
    }, token);
    assert.match(nonTaskGet.error.message, /Task path must live under tasks/);

    const rejectedCompletion = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        status: 'done',
        timeline_entry: 'Marked complete in MCP task test.',
      },
    }, token);
    assert.equal(rejectedCompletion.result, undefined);
    assert.match(rejectedCompletion.error.message, /Completing a task requires a completion handoff/);

    const updated = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/draft-icaire-update',
        status: 'done',
        timeline_entry: 'Marked complete in MCP task test. Next task: tasks/example-follow-up.',
      },
    }, token);
    assert.equal(updated.result.structuredContent.status, 'done');
    assert.match(updated.result.structuredContent.timeline, /Marked complete in MCP task test\. Next task: tasks\/example-follow-up\. \(via teammate@example\.com\)/);

    const terminal = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Terminal cleanup',
        body: 'Cleanup is complete and no further work remains.',
        assignees: ['me'],
        status: 'done',
        timeline_entry: 'Created completed terminal task. No successor task needed: terminal cleanup complete.',
      },
    }, token);
    assert.equal(terminal.error, undefined, terminal.error?.message);
    assert.equal(terminal.result.structuredContent.status, 'done');

    const rejected = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Bad assignment',
        body: 'Should not be created.',
        assignees: ['people/inactive'],
      },
    }, token);
    assert.equal(rejected.result, undefined);
    assert.match(rejected.error.message, /not an active member/);

    const thin = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Clarify follow-up',
        body: 'Ask the right person for missing context before fanout.',
        assignees: ['me'],
        priority: 'p2',
        timeline_entry: 'Created underspecified task in MCP readiness test.',
      },
    }, token);
    assert.equal(thin.error, undefined, thin.error?.message);
    assert.equal(thin.result.structuredContent.readiness, 'underspecified');

    const underspecifiedTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { status: 'open', readiness: 'underspecified' },
    }, token);
    assert.deepEqual(underspecifiedTasks.result.structuredContent.tasks.map((task) => task.slug), ['tasks/clarify-follow-up']);

    const readinessUpdated = await rpc(running.url, 'tools/call', {
      name: 'tasks/update',
      arguments: {
        path: 'tasks/clarify-follow-up',
        readiness: 'ready',
        source: ['initiatives/gfeai-2026'],
        body: `# Clarify follow-up

## Summary

Ask the named stakeholder for the missing context.

## What Counts as Completed

The follow-up is sent and the response is recorded in the brain.

## Body Context

Use the linked GFEAI 2026 initiative as the source context.

## Open Questions

None.

## Anti-Patterns

- Do not mark this complete if the message is only drafted.`,
        timeline_entry: 'Task readiness clarified in MCP task test.',
      },
    }, token);
    assert.equal(readinessUpdated.error, undefined, readinessUpdated.error?.message);
    assert.equal(readinessUpdated.result.structuredContent.readiness, 'ready');

    const allReadyTasks = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { readiness: 'ready' },
    }, token);
    assert.equal(allReadyTasks.result.structuredContent.tasks.some((task) => task.slug === 'tasks/clarify-follow-up'), true);
    const explicitNoneSummary = await rpc(running.url, 'tools/call', {
      name: 'tasks/summary',
      arguments: { statuses: ['open'], readiness: 'ready' },
    }, token);
    const clarifiedSummary = explicitNoneSummary.result.structuredContent.tasks.find((task) => task.slug === 'tasks/clarify-follow-up');
    assert.equal(clarifiedSummary.open_questions_state, 'none');
    assert.equal(clarifiedSummary.open_question_count, 0);
    assert.equal(clarifiedSummary.has_substantive_open_questions, false);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP task hygiene audit reports advisory backlog signals without mutating task files', async () => {
  const fixture = await createFixture('bigbrain-mcp-task-hygiene-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'local@example.test',
      name: 'Local Owner',
      person_slug: 'people/local-owner',
      role: 'owner',
    });
    await db.close?.();
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: { mode: 'none', tokenStorePath: '', localPersonSlug: 'people/local-owner' },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const fixtures = [
      { title: 'Stale active work', status: 'in_progress', assignees: ['me'], readiness: 'ready' },
      { title: 'Old waiting work', status: 'waiting', assignees: ['me'], readiness: 'ready' },
      { title: 'Old unclear backlog', status: 'open', assignees: [], readiness: 'underspecified' },
      { title: 'Fresh assigned work', status: 'open', assignees: ['me'], readiness: 'ready' },
    ];
    for (const task of fixtures) {
      const created = await rpc(running.url, 'tools/call', {
        name: 'tasks/create',
        arguments: {
          ...task,
          body: `${task.title} body.`,
          timeline_entry: `Created ${task.title.toLowerCase()} test fixture.`,
        },
      });
      assert.equal(created.error, undefined, created.error?.message);
    }
    const oldTime = new Date(Date.now() - 60 * 86_400_000);
    for (const slug of ['stale-active-work', 'old-waiting-work', 'old-unclear-backlog']) {
      await fs.utimes(path.join(fixture.brainHome, 'tasks', `${slug}.md`), oldTime, oldTime);
    }

    const taskPaths = (await fs.readdir(path.join(fixture.brainHome, 'tasks')))
      .filter((name) => name.endsWith('.md'))
      .map((name) => path.join(fixture.brainHome, 'tasks', name));
    const before = new Map(await Promise.all(taskPaths.map(async (file) => {
      const stat = await fs.stat(file);
      return [file, { content: await fs.readFile(file, 'utf8'), mtimeMs: stat.mtimeMs }];
    })));

    const audit = await rpc(running.url, 'tools/call', {
      name: 'tasks/hygiene',
      arguments: { stale_days: 30, limit: 2 },
    });
    assert.equal(audit.error, undefined, audit.error?.message);
    assert.equal(audit.result.structuredContent.mutating, false);
    assert.equal(audit.result.structuredContent.total, 3);
    assert.equal(audit.result.structuredContent.findings.length, 2);
    assert.equal(audit.result.structuredContent.next_cursor, 2);
    assert.equal(JSON.stringify(audit.result.structuredContent).includes('Fresh assigned work'), false);
    assert.doesNotMatch(JSON.stringify(audit.result.structuredContent), /stale active work test fixture/i);
    for (const omitted of ['body', 'timeline', 'markdown', 'source_slugs', 'assignees']) {
      assert.equal(omitted in audit.result.structuredContent.findings[0], false);
    }
    const firstPageSignals = Object.fromEntries(
      audit.result.structuredContent.findings.map((finding) => [finding.slug, finding.signals]),
    );
    assert.deepEqual(firstPageSignals['tasks/stale-active-work'], ['stale_in_progress']);
    assert.deepEqual(firstPageSignals['tasks/old-unclear-backlog'], ['unassigned', 'backlogged_open', 'underspecified_backlog']);

    const auditSecond = await rpc(running.url, 'tools/call', {
      name: 'tasks/hygiene',
      arguments: { stale_days: 30, limit: 2, cursor: 2 },
    });
    assert.deepEqual(auditSecond.result.structuredContent.findings.map((finding) => finding.slug), ['tasks/old-waiting-work']);
    assert.equal(auditSecond.result.structuredContent.next_cursor, null);

    const waitingOnly = await rpc(running.url, 'tools/call', {
      name: 'tasks/hygiene',
      arguments: { statuses: ['waiting'], stale_days: 30 },
    });
    assert.deepEqual(waitingOnly.result.structuredContent.findings.map((finding) => finding.slug), ['tasks/old-waiting-work']);
    const invalidStaleDays = await rpc(running.url, 'tools/call', {
      name: 'tasks/hygiene',
      arguments: { stale_days: 0 },
    });
    assert.match(invalidStaleDays.error.message, /stale_days must be an integer between 1 and 3650/);

    for (const [file, expected] of before) {
      const stat = await fs.stat(file);
      assert.equal(await fs.readFile(file, 'utf8'), expected.content);
      assert.equal(stat.mtimeMs, expected.mtimeMs);
    }
  } finally {
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP task tools resolve me to a deterministic local member when auth is disabled', async () => {
  const fixture = await createFixture('bigbrain-mcp-local-me-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'local@example.test',
      name: 'Local Owner',
      person_slug: 'people/local-owner',
      role: 'owner',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: { mode: 'none', tokenStorePath: '', localPersonSlug: '' },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const me = await rpc(running.url, 'tools/call', { name: 'me', arguments: {} });
    assert.equal(me.error, undefined, me.error?.message);
    assert.equal(me.result.structuredContent.actor, null);
    assert.equal(me.result.structuredContent.authenticated, false);
    assert.equal(me.result.structuredContent.person_slug, 'people/local-owner');

    const created = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Handle local assignment',
        body: 'This local task should resolve assignee me without OAuth.',
        assignees: ['me'],
      },
    });
    assert.equal(created.error, undefined, created.error?.message);
    assert.deepEqual(created.result.structuredContent.assignee_slugs, ['people/local-owner']);

    const mine = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { assignee: 'me', status: 'open' },
    });
    assert.equal(mine.error, undefined, mine.error?.message);
    assert.deepEqual(mine.result.structuredContent.tasks.map((task) => task.slug), ['tasks/handle-local-assignment']);

    const explicit = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { assignee: 'people/local-owner', status: 'open' },
    });
    assert.equal(explicit.error, undefined, explicit.error?.message);
    assert.deepEqual(explicit.result.structuredContent.tasks.map((task) => task.slug), ['tasks/handle-local-assignment']);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP token auth resolves me only through the configured active member', async () => {
  const fixture = await createFixture('bigbrain-mcp-token-me-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'token-owner@example.test',
      name: 'Token Owner',
      person_slug: 'people/token-owner',
      role: 'owner',
    });
    await upsertMember(db, {
      email: 'other-owner@example.test',
      name: 'Other Owner',
      person_slug: 'people/other-owner',
      role: 'owner',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'token',
        authToken: 'secret',
        tokenStorePath: '',
        localPersonSlug: 'people/token-owner',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const unauthorized = await fetch(running.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(unauthorized.status, 401);

    const me = await rpc(running.url, 'tools/call', { name: 'me', arguments: {} }, 'secret');
    assert.equal(me.error, undefined, me.error?.message);
    assert.equal(me.result.structuredContent.actor, null);
    assert.equal(me.result.structuredContent.authenticated, false);
    assert.equal(me.result.structuredContent.person_slug, 'people/token-owner');

    const created = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Handle token assignment',
        body: 'This hosted token-mode task should resolve assignee me deterministically.',
        assignees: ['me'],
      },
    }, 'secret');
    assert.equal(created.error, undefined, created.error?.message);
    assert.deepEqual(created.result.structuredContent.assignee_slugs, ['people/token-owner']);

    const mine = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { assignee: 'me', status: 'open' },
    }, 'secret');
    assert.equal(mine.error, undefined, mine.error?.message);
    assert.deepEqual(mine.result.structuredContent.tasks.map((task) => task.slug), ['tasks/handle-token-assignment']);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP OAuth identity takes precedence over configured member binding', async () => {
  const fixture = await createFixture('bigbrain-mcp-oauth-me-precedence-');
  const token = 'bbmcp_test-token';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [{
      token_hash: hashToken(token),
      email: 'teammate@example.com',
      name: 'Team Mate',
      provider: 'google',
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
      scope: 'brain:read brain:create',
    }],
    states: [],
    clients: [],
    codes: [],
  }, null, 2)}\n`);

  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'teammate@example.com',
      name: 'Team Mate',
      person_slug: 'people/team-mate',
      role: 'member',
    });
    await upsertMember(db, {
      email: 'configured@example.com',
      name: 'Configured Owner',
      person_slug: 'people/configured-owner',
      role: 'owner',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['teammate@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        localPersonSlug: 'people/configured-owner',
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const me = await rpc(running.url, 'tools/call', { name: 'me', arguments: {} }, token);
    assert.equal(me.error, undefined, me.error?.message);
    assert.equal(me.result.structuredContent.actor.email, 'teammate@example.com');
    assert.equal(me.result.structuredContent.person_slug, 'people/team-mate');

    const created = await rpc(running.url, 'tools/call', {
      name: 'tasks/create',
      arguments: {
        title: 'Handle OAuth assignment',
        body: 'This OAuth task should resolve assignee me to the authenticated user.',
        assignees: ['me'],
      },
    }, token);
    assert.equal(created.error, undefined, created.error?.message);
    assert.deepEqual(created.result.structuredContent.assignee_slugs, ['people/team-mate']);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP task tools reject ambiguous local me resolution when auth is disabled', async () => {
  const fixture = await createFixture('bigbrain-mcp-local-me-ambiguous-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'first@example.test',
      name: 'First Owner',
      person_slug: 'people/first-owner',
      role: 'owner',
    });
    await upsertMember(db, {
      email: 'second@example.test',
      name: 'Second Owner',
      person_slug: 'people/second-owner',
      role: 'owner',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: { mode: 'none', tokenStorePath: '', localPersonSlug: '' },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const mine = await rpc(running.url, 'tools/call', {
      name: 'tasks/list',
      arguments: { assignee: 'me', status: 'open' },
    });
    assert.equal(mine.result, undefined);
    assert.match(mine.error.message, /multiple active owners/);
    assert.match(mine.error.message, /BIGBRAIN_MCP_LOCAL_PERSON_SLUG/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP OAuth allowlist mode exposes Codex-native OAuth endpoints', async () => {
  const fixture = await createFixture('bigbrain-mcp-oauth-native-');
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['teammate@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const protectedMetadata = await fetch(running.url.replace('/mcp', '/.well-known/oauth-protected-resource/mcp'));
    assert.equal(protectedMetadata.status, 200);
    const protectedMetadataJson = await protectedMetadata.json();
    assert.deepEqual(protectedMetadataJson.authorization_servers, ['https://brain.example.test']);
    assert.deepEqual(protectedMetadataJson.scopes_supported, ['brain:read', 'brain:create']);

    const authMetadata = await fetch(running.url.replace('/mcp', '/.well-known/oauth-authorization-server'));
    assert.equal(authMetadata.status, 200);
    const authMetadataJson = await authMetadata.json();
    assert.equal(authMetadataJson.registration_endpoint, 'https://brain.example.test/oauth/register');
    assert.deepEqual(authMetadataJson.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(authMetadataJson.scopes_supported, ['brain:read', 'brain:create']);

    const registration = await fetch(running.url.replace('/mcp', '/oauth/register'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://127.0.0.1:1455/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(registration.status, 200);
    const client = await registration.json();
    assert.match(client.client_id, /^bbmcp_client_/);
    assert.equal(client.scope, 'brain:read brain:create');

    const elevatedRegistration = await fetch(running.url.replace('/mcp', '/oauth/register'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://127.0.0.1:1456/callback'],
        scope: 'brain:read brain:admin',
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(elevatedRegistration.status, 500);
    assert.match(JSON.stringify(await elevatedRegistration.json()), /brain:admin/);

    const codeVerifier = 'a'.repeat(64);
    const authorizeUrl = new URL(running.url.replace('/mcp', '/oauth/authorize'));
    authorizeUrl.searchParams.set('client_id', client.client_id);
    authorizeUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:1455/callback');
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', computePkceChallenge(codeVerifier));
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', 'codex-state');
    const authorize = await fetch(authorizeUrl, { redirect: 'manual' });
    assert.equal(authorize.status, 302);
    assert.match(authorize.headers.get('location'), /^https:\/\/accounts\.google\.com\//);

    const store = JSON.parse(await fs.readFile(tokenStorePath, 'utf8'));
    const pendingState = store.states.find((entry) => entry.flow === 'agent_oauth');
    assert.equal(pendingState.client_id, client.client_id);
    assert.equal(pendingState.scope, 'brain:read brain:create');

    store.states = [];
    const authCode = 'bbmcp_code_test';
    store.codes = [{
      code_hash: hashToken(authCode),
      client_id: client.client_id,
      redirect_uri: 'http://127.0.0.1:1455/callback',
      code_challenge: computePkceChallenge(codeVerifier),
      scope: 'brain:read brain:create',
      email: 'teammate@example.com',
      name: 'Team Mate',
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }];
    await fs.writeFile(tokenStorePath, `${JSON.stringify(store, null, 2)}\n`);

    const token = await fetch(running.url.replace('/mcp', '/oauth/token'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:1455/callback',
        code: authCode,
        code_verifier: codeVerifier,
      }),
    });
    assert.equal(token.status, 200);
    const tokenJson = await token.json();
    assert.equal(tokenJson.token_type, 'Bearer');
    assert.match(tokenJson.access_token, /^bbmcp_/);

    const listed = await rpc(running.url, 'tools/list', {}, tokenJson.access_token);
    assert.equal(listed.result.tools.some((tool) => tool.name === 'list'), true);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('hosted MCP service exposes a browser OAuth start route', async () => {
  const fixture = await createFixture('bigbrain-mcp-browser-oauth-');
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['teammate@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const response = await fetch(`${running.url.replace('/mcp', '')}/auth/start?redirect=%2Fdashboard%2Fpage%2Ftarget`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.match(response.headers.get('location'), /^https:\/\/accounts\.google\.com\//);

    const store = JSON.parse(await fs.readFile(tokenStorePath, 'utf8'));
    assert.deepEqual(store.states.map((entry) => ({ flow: entry.flow, redirect_path: entry.redirect_path })), [
      { flow: 'dashboard_oauth', redirect_path: '/dashboard/page/target' },
    ]);
  } finally {
    await running?.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP member roles manage custom roles and scope page edits by path', async () => {
  const fixture = await createFixture('bigbrain-mcp-rbac-');
  const adminToken = 'bbmcp_rbac-admin';
  const editorToken = 'bbmcp_rbac-editor';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [
      scopedToken(adminToken, 'admin@example.com', 'brain:read brain:admin brain:create'),
      scopedToken(editorToken, 'editor@example.com', 'brain:read brain:create'),
    ],
    states: [],
    clients: [],
    codes: [],
  }, null, 2)}\n`);

  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'admin@example.com',
      name: 'Admin',
      person_slug: 'people/admin',
      role: 'admin',
      status: 'active',
    });
    await upsertMember(db, {
      email: 'editor@example.com',
      name: 'Editor',
      person_slug: 'people/editor',
      role: 'deal-editor',
      status: 'active',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['admin@example.com', 'editor@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const roles = await rpc(running.url, 'tools/call', {
      name: 'roles/upsert',
      arguments: {
        key: 'deal-editor',
        name: 'Deal Editor',
        permissions: { read: true, page_edit: true },
        page_edit_paths: ['deals'],
      },
    }, adminToken);
    assert.equal(roles.error, undefined, roles.error?.message);
    assert.equal(roles.result.structuredContent.role.key, 'deal-editor');
    assert.deepEqual(roles.result.structuredContent.role.page_edit_paths, ['deals']);

    const allowed = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'deals/scoped-note',
        title: 'Scoped Note',
        body: 'Allowed path.',
        timeline_entry: 'Created inside scope.',
      },
    }, editorToken);
    assert.equal(allowed.error, undefined, allowed.error?.message);

    const denied = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'people/out-of-scope',
        title: 'Out of Scope',
        body: 'Denied path.',
        timeline_entry: 'Should be denied.',
      },
    }, editorToken);
    assert.equal(denied.error.code, -32003);
    assert.match(denied.error.message, /not allowed for role deal-editor on people\/out-of-scope/);

    const contactDenied = await rpc(running.url, 'tools/call', {
      name: 'people/contact_channels/upsert',
      arguments: {
        path: 'people/out-of-scope',
        channel: { type: 'email', value: 'out-of-scope@example.com' },
        timeline_entry: 'Attempted to add an out-of-scope contact channel.',
      },
    }, editorToken);
    assert.equal(contactDenied.error.code, -32003);
    assert.match(contactDenied.error.message, /not allowed for role deal-editor on people\/out-of-scope/);

    const aboutDenied = await rpc(running.url, 'tools/call', {
      name: 'about/update',
      arguments: {
        profile: {
          schema_version: 1,
          identity: {
            brain_id: config.brainId,
            brain_name: config.brainName,
            description: 'A test brain.',
          },
        },
      },
    }, adminToken);
    assert.equal(aboutDenied.error.code, -32003);
    assert.match(aboutDenied.error.message, /not allowed for role admin/);
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP owner role is a superuser above hosted OAuth scopes', async () => {
  const fixture = await createFixture('bigbrain-mcp-owner-superuser-');
  const ownerToken = 'bbmcp_owner-superuser';
  const tokenStorePath = path.join(fixture.rootDir, 'tokens.json');
  await fs.writeFile(tokenStorePath, `${JSON.stringify({
    tokens: [scopedToken(ownerToken, 'owner@example.com', 'brain:read brain:create')],
    states: [],
    clients: [],
    codes: [],
  }, null, 2)}\n`);

  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const db = await openDatabase(config);
    await upsertMember(db, {
      email: 'owner@example.com',
      name: 'Owner',
      person_slug: 'people/owner',
      role: 'owner',
      status: 'active',
    });
    await db.close?.();

    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authConfig: {
        mode: 'oauth_allowlist',
        authToken: null,
        publicUrl: 'https://brain.example.test',
        provider: 'google',
        googleClientId: 'client-id',
        googleClientSecret: 'client-secret',
        allowedEmails: ['owner@example.com'],
        allowedDomains: [],
        tokenStorePath,
        allowSharedToken: false,
        serviceName: 'Example Brain',
        appName: 'Example Brain',
      },
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const me = await rpc(running.url, 'tools/call', { name: 'me', arguments: {} }, ownerToken);
    assert.equal(me.error, undefined, me.error?.message);
    assert.equal(me.result.structuredContent.actor.role, 'owner');
    assert.equal(me.result.structuredContent.actor.superuser, true);

    const tools = toolNames(await rpc(running.url, 'tools/list', {}, ownerToken));
    assert.equal(tools.includes('members/upsert'), true);
    assert.equal(tools.includes('roles/upsert'), true);
    assert.equal(tools.includes('about/update'), true);
    assert.equal(tools.includes('audit/list'), true);

    const member = await rpc(running.url, 'tools/call', {
      name: 'members/upsert',
      arguments: {
        email: 'admin@example.com',
        name: 'Admin',
        person_slug: 'people/admin',
        role: 'admin',
      },
    }, ownerToken);
    assert.equal(member.error, undefined, member.error?.message);
    assert.equal(member.result.structuredContent.role, 'admin');
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP domain registry and page membership stay separate while schemas follow the registry', async () => {
  const fixture = await createFixture('bigbrain-mcp-domains-');
  let running;
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const createdDomain = await rpc(running.url, 'tools/call', {
      name: 'domains/create',
      arguments: {
        id: 'ai-infrastructure',
        name: 'AI infrastructure',
        guidance: 'Use for end-to-end AI infrastructure knowledge, including companies, concepts, and meetings.',
      },
    }, 'secret');
    assert.equal(createdDomain.error, undefined, createdDomain.error?.message);
    assert.equal(createdDomain.result.structuredContent.domain.id, 'ai-infrastructure');

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    const createPageTool = listed.result.tools.find((tool) => tool.name === 'create_page');
    assert.deepEqual(createPageTool.inputSchema.properties.domains.items.enum, ['ai-infrastructure']);
    assert.match(createPageTool.inputSchema.properties.domains.description, /end-to-end AI infrastructure knowledge/);

    const createdPage = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'concepts/domain-example',
        title: 'Domain Example',
        body: 'A page with explicit domain membership.',
        domains: ['ai-infrastructure'],
        timeline_entry: 'Created with domain membership.',
      },
    }, 'secret');
    assert.equal(createdPage.error, undefined, createdPage.error?.message);
    assert.deepEqual(createdPage.result.structuredContent.frontmatter.domains, ['ai-infrastructure']);

    const clearedPage = await rpc(running.url, 'tools/call', {
      name: 'update_page',
      arguments: {
        path: 'concepts/domain-example',
        body: 'The domain membership can be cleared explicitly.',
        domains: [],
        timeline_entry: 'Cleared domain membership.',
      },
    }, 'secret');
    assert.equal(clearedPage.error, undefined, clearedPage.error?.message);
    assert.deepEqual(clearedPage.result.structuredContent.frontmatter.domains, []);

    const unknownDomainPage = await rpc(running.url, 'tools/call', {
      name: 'create_page',
      arguments: {
        path: 'concepts/unknown-domain',
        title: 'Unknown Domain',
        body: 'This must not be created.',
        domains: ['startups'],
        timeline_entry: 'Should fail validation.',
      },
    }, 'secret');
    assert.equal(unknownDomainPage.error.code, -32603);
    assert.match(unknownDomainPage.error.message, /Unknown Brain domain/);
    await assert.rejects(() => fs.access(path.join(fixture.brainHome, 'concepts', 'unknown-domain.md')));

    const updatedDomain = await rpc(running.url, 'tools/call', {
      name: 'domains/update',
      arguments: {
        id: 'ai-infrastructure',
        name: 'AI infrastructure',
        guidance: 'Updated guidance from the authoritative registry.',
      },
    }, 'secret');
    assert.equal(updatedDomain.error, undefined, updatedDomain.error?.message);
    const refreshed = await rpc(running.url, 'tools/list', {}, 'secret');
    assert.match(
      refreshed.result.tools.find((tool) => tool.name === 'update_page').inputSchema.properties.domains.description,
      /Updated guidance from the authoritative registry/,
    );
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('MCP startup migrates a missing page schema registry before it is curated', async () => {
  const fixture = await createFixture('bigbrain-mcp-page-schemas-');
  let running;
  try {
    await fs.rm(path.join(fixture.brainHome, 'page-schemas.yaml'));
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const migrated = await rpc(running.url, 'tools/call', { name: 'schemas/list', arguments: {} }, 'secret');
    assert.equal(migrated.error, undefined, migrated.error?.message);
    assert.ok(migrated.result.structuredContent.schemas.some((schema) => schema.id === 'tasks'));
    assert.equal(migrated.result.structuredContent.schemas.find((schema) => schema.id === 'tasks').additional_properties, true);

    const bootstrapped = await rpc(running.url, 'tools/call', { name: 'schemas/bootstrap', arguments: {} }, 'secret');
    assert.equal(bootstrapped.error, undefined, bootstrapped.error?.message);
    assert.equal(bootstrapped.result.structuredContent.initialized, false);
    assert.ok(bootstrapped.result.structuredContent.registry.schemas.tasks);

    const registered = await rpc(running.url, 'tools/call', {
      name: 'schemas/register',
      arguments: {
        id: 'decision-log',
        definition: {
          path_prefix: 'decisions',
          description: 'Decision records for this Brain.',
          fields: { outcome: { type: 'string', required: true } },
        },
      },
    }, 'secret');
    assert.equal(registered.error, undefined, registered.error?.message);
    assert.equal(registered.result.structuredContent.schema.id, 'decision-log');

    const updated = await rpc(running.url, 'tools/call', {
      name: 'schemas/update',
      arguments: {
        id: 'decision-log',
        definition: {
          path_prefix: 'decisions',
          description: 'Decision records with an explicit state.',
          fields: {
            outcome: { type: 'string', required: true },
            state: { type: 'string', enum: ['proposed', 'accepted'], default: 'proposed' },
          },
        },
      },
    }, 'secret');
    assert.equal(updated.error, undefined, updated.error?.message);
    assert.equal(updated.result.structuredContent.schema.fields.state.default, 'proposed');

    const read = await rpc(running.url, 'tools/call', {
      name: 'schemas/get',
      arguments: { id: 'decision-log' },
    }, 'secret');
    assert.equal(read.result.structuredContent.description, 'Decision records with an explicit state.');

    const deleted = await rpc(running.url, 'tools/call', {
      name: 'schemas/delete',
      arguments: { id: 'decision-log' },
    }, 'secret');
    assert.equal(deleted.error, undefined, deleted.error?.message);
    assert.equal(deleted.result.structuredContent.deleted, true);

    const listed = await rpc(running.url, 'tools/list', {}, 'secret');
    assert.ok(listed.result.tools.some((tool) => tool.name === 'schemas/bootstrap'));
  } finally {
    if (running) await running.close();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('capture_article respects the live strict article schema', async () => {
  const fixture = await createFixture('bigbrain-mcp-capture-schema-');
  let running;
  let publisher;
  try {
    const body = Array.from({ length: 120 }, (_, index) => `publisher-word-${index + 1}`).join(' ');
    publisher = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<html><body><div dir="auto" class="body markup"><p>${body}</p></div></body></html>`);
    });
    await new Promise((resolve) => publisher.listen(0, '127.0.0.1', resolve));
    const publisherUrl = `http://127.0.0.1:${publisher.address().port}/article`;
    const config = await loadConfig({ configPath: fixture.configPath });
    running = await startMcpServer({
      config,
      host: '127.0.0.1',
      port: 0,
      authToken: 'secret',
      syncIntervalMs: 0,
      gitBackupEnabled: false,
    });

    const captured = await rpc(running.url, 'tools/call', {
      name: 'capture_article',
      arguments: {
        article_url: publisherUrl,
        title: 'Schema-compatible capture',
        published_date: '2026-09-23',
        source_kind: 'rss',
        timeline_entry: 'Captured publisher article with schema-compatible metadata.',
        commit_message: 'Capture schema-compatible article',
        provenance: {
          event_id: 'test:capture-article:schema-compatible',
          source_type: 'assistant_chat',
          source_label: 'MCP server test',
          source_message: 'Capture a schema-compatible article.',
        },
      },
    }, 'secret');

    assert.equal(captured.error, undefined, captured.error?.message);
    const page = await rpc(running.url, 'tools/call', { name: 'read', arguments: { path: 'articles/schema-compatible-capture' } }, 'secret');
    assert.equal(page.error, undefined, page.error?.message);
    const frontmatter = page.result.structuredContent.frontmatter;
    assert.equal(frontmatter.raw_file, 'articles/.raw/schema-compatible-capture.html');
    for (const field of ['publisher_text_words', 'archival_sha256', 'transcript_sha256']) {
      assert.equal(field in frontmatter, false);
    }

    const refreshed = await rpc(running.url, 'tools/call', {
      name: 'refresh_article_capture',
      arguments: {
        article_url: publisherUrl,
        title: 'Schema-compatible capture',
        timeline_entry: 'Refreshed publisher article with schema-compatible metadata.',
        commit_message: 'Refresh schema-compatible article',
        provenance: {
          event_id: 'test:refresh-article:schema-compatible',
          source_type: 'assistant_chat',
          source_label: 'MCP server test',
          source_message: 'Refresh a schema-compatible article.',
        },
      },
    }, 'secret');
    assert.equal(refreshed.error, undefined, refreshed.error?.message);
  } finally {
    await running?.close();
    await new Promise((resolve) => publisher?.close(resolve) ?? resolve());
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

async function rpc(url, method, params, token) {
  const requestParams = { ...(params || {}) };
  const callName = method === 'tools/call' ? requestParams.name : null;
  const mutationNames = new Set([
    'tasks/create', 'tasks/update', 'create_raw_file', 'create_page', 'create_raw_file_with_page', 'capture_article', 'refresh_article_capture',
    'domains/create', 'domains_create', 'domains/update', 'domains_update', 'domains/delete', 'domains_delete',
    'schemas/bootstrap', 'schemas_bootstrap', 'schemas/register', 'schemas_register', 'schemas/update', 'schemas_update', 'schemas/delete', 'schemas_delete',
    'update_raw_file', 'delete_raw_file', 'rename_raw_file', 'rename_page', 'update_page',
    'attach_page_images',
    'people/contact_channels/upsert', 'people_contact_channels_upsert',
    'people/contact_channels/remove', 'people_contact_channels_remove',
    'set_page_visibility', 'maintenance/git_backup', 'maintenance_git_backup',
    'overlays/keep-in-touch/enroll', 'overlays_keep_in_touch_enroll',
    'overlays/keep-in-touch/log_contact', 'overlays_keep_in_touch_log_contact',
    'overlays/keep-in-touch/set_priority', 'overlays_keep_in_touch_set_priority',
    'overlays/keep-in-touch/set_frequency', 'overlays_keep_in_touch_set_frequency',
    'overlays/keep-in-touch/set_enabled', 'overlays_keep_in_touch_set_enabled',
    'overlays/keep-in-touch/record_review', 'overlays_keep_in_touch_record_review',
    'overlays/keep-in-touch/snooze', 'overlays_keep_in_touch_snooze',
  ]);
  const skipMutationMetadata = requestParams.__withoutMutationMetadata === true;
  const skipTimelineSignificance = requestParams.__withoutTimelineSignificance === true;
  delete requestParams.__withoutMutationMetadata;
  delete requestParams.__withoutTimelineSignificance;
  if (callName && mutationNames.has(callName) && !skipMutationMetadata) {
    requestParams.arguments = {
      ...(requestParams.arguments || {}),
      commit_message: requestParams.arguments?.commit_message || `Test ${callName}`,
      provenance: requestParams.arguments?.provenance || {
        event_id: `test:${callName}:${requestParams.arguments?.path || requestParams.arguments?.page_path || 'mutation'}`,
        source_type: 'assistant_chat',
        source_label: 'MCP server test',
        source_message: 'MCP server test source message',
      },
    };
  }
  if ([
    'create_page', 'update_page', 'attach_page_images',
    'people/contact_channels/upsert', 'people_contact_channels_upsert',
    'people/contact_channels/remove', 'people_contact_channels_remove',
  ].includes(callName) && !skipTimelineSignificance) {
    requestParams.arguments = {
      ...(requestParams.arguments || {}),
      significance: requestParams.arguments?.significance || 'minor',
    };
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: requestParams }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function createFixture(prefix) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const brainHome = path.join(rootDir, 'brain');
  const env = {
    ...process.env,
    BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
    BIGBRAIN_STATE_ROOT: path.join(rootDir, 'state'),
  };
  const init = await initializeBrainHome(brainHome, { env });
  return { rootDir, brainHome, configPath: init.configPath };
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function computePkceChallenge(codeVerifier) {
  return crypto.createHash('sha256').update(codeVerifier).digest('base64url');
}

function scopedToken(token, email, scope) {
  return {
    token_hash: hashToken(token),
    email,
    name: email,
    provider: 'google',
    created_at: new Date().toISOString(),
    last_used_at: null,
    revoked_at: null,
    scope,
  };
}

function toolNames(listed) {
  return listed.result.tools.map((tool) => tool.name);
}

test('a passage from an oversized semantic result can be read independently at its indexed revision', async t => {
  const { syncBrain } = await import('../../src/bigbrain/sync.js');
  const { searchBrain } = await import('../../src/bigbrain/search.js');
  // The server runs a sync before the test installs its deterministic vectors.
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => {
    if (originalApiKey !== undefined) process.env.OPENAI_API_KEY = originalApiKey;
  });
  const fixture = await createFixture('bigbrain-passage-read-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const file = path.join(fixture.brainHome, 'people', 'alpha.md');
  await fs.writeFile(file, '# Alpha\n## Overview\nOther detail.\n## Target\nBicycle service.\n');
  const running = await startMcpServer({ config, host: '127.0.0.1', port: 0, authToken: 'secret', syncIntervalMs: 0 });
  t.after(() => running.close());
  const db = await openDatabase(config);
  t.after(() => db.close());
  await syncBrain({ config, apiKey: 'fixture', embedder: async inputs => inputs.map(text => text.includes(' / Target') ? [1, 0] : [0, 1]) });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => String(url).endsWith('/embeddings')
    ? Promise.resolve({ ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) })
    : originalFetch(url, options));
  const result = await searchBrain({ db, config: { ...config, searchContextMaxBytes: 20 }, query: 'cycle repairs', apiKey: 'fixture' });
  assert.equal(result.retrieval_context.stop_reason, 'budget');
  const [match] = result.fused;
  assert.equal(match.embedding_kind, 'section');
  const read = () => rpc(running.url, 'tools/call', { name: 'read', arguments: {
    path: match.slug, passage_key: match.embedding_key, expected_revision: match.revision,
  } }, 'secret');
  const passage = (await read()).result.structuredContent;
  assert.equal(passage.page_id, match.page_id);
  assert.match(passage.text, /Bicycle service/);
  assert.doesNotMatch(JSON.stringify(passage), /Other detail/);
  const full = () => rpc(running.url, 'tools/call', { name: 'read', arguments: {
    path: match.slug, format: 'markdown', expected_revision: match.revision,
  } }, 'secret');
  const complete = (await full()).result.structuredContent;
  assert.equal(complete.markdown, await fs.readFile(file, 'utf8'));
  assert.equal(complete.revision, match.revision);
  assert.equal(complete.page_id, match.page_id);
  assert.equal(complete.body, undefined);
  await fs.appendFile(file, 'New revision.\n');
  assert.match((await full()).error.message, /Page changed/);
  assert.match((await read()).error.message, /Page changed/);
});

test('MCP page operation receipts survive restart and reject reuse for a different edit', async t => {
  const fixture = await createFixture('bigbrain-page-receipt-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const config = await loadConfig({ configPath: fixture.configPath });
  const start = () => startMcpServer({ config, host: '127.0.0.1', port: 0, authToken: 'secret', syncIntervalMs: 0 });
  let running = await start();
  t.after(() => running.close());
  const invoke = (name, args) => rpc(running.url, 'tools/call', { name, arguments: { path: 'people/example', ...args } }, 'secret');
  const create = () => invoke('create_page', { operation_id: 'one', title: 'Example', body: 'An example.', timeline_entry: 'Started.' });
  const first = (await create()).result.structuredContent;
  assert.equal(first.receipt.replayed, false);
  await running.close();
  running = await start();
  const again = (await create()).result.structuredContent;
  assert.equal(again.receipt.replayed, true);
  assert.equal(again.page_id, first.page_id);
  const update = { operation_id: 'two', expected_revision: first.revision, body: 'Changed.', timeline_entry: 'Updated.' };
  const changed = (await invoke('update_page', update)).result.structuredContent;
  const replay = (await invoke('update_page', update)).result.structuredContent;
  assert.equal(changed.revision, replay.revision);
  assert.equal(replay.timeline_entries.length, 2);
  assert.equal(replay.receipt.index, 'complete');
  assert.equal(replay.receipt.provenance, 'complete');
  assert.match((await invoke('update_page', { ...update, body: 'Conflict.' })).error.message, /different change/);
});
