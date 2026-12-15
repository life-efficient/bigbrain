import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { dashboardBuildOptions } from './dashboard-build.js';
import { build } from 'esbuild';

import {
  getBacklinks,
  getMcpAuditAnalytics,
  getOutgoingLinks,
  getPagesBySlugs,
  latestPageProvenanceSources,
  listPageProvenance,
  getSharedGroup,
  listSharedGroups,
  listMcpAuditLog,
  listPages,
  openDatabase,
} from './db.js';
import { loadDomainRegistry, normalizeDomainId } from './domains.js';
import { isExcludedPath, matchesIncludeGlobs, shouldSkipSystemPath } from './file-selection.js';
import { runHealthCheck } from './health.js';
import { authenticatedBrainAbout, isBrainProfileDocument, loadBrainProfile } from './brain-profile.js';
import { PAGE_SCHEMA_REGISTRY_FILENAME } from './page-schema-registry.js';
import { fullPathFromSlug, parseMarkdownPage, resolveMarkdownLink, slugFromPath } from './markdown.js';
import { latestTimelineEntry as latestStructuredTimelineEntry, parseTimeline } from './timeline.js';
import { findActiveMemberByEmail, findActiveMemberByPersonSlug, listActiveMembers, memberMapByPersonSlug } from './members.js';
import {
  authRoutesEnabled,
  assertOAuthConfigured,
  authorizeDashboardRequest,
  buildAuthConfig,
  completeOAuthCallback,
  createDashboardOAuthStart,
  renderAuthErrorPage,
} from './mcp-auth.js';
import { createMcpAuthStore } from './mcp-auth-store.js';
import { renderSchemaMarkdown } from './schema.js';
import {
  buildKeepInTouchPayload,
  enrollKeepInTouchPerson,
  logKeepInTouchContact,
  setKeepInTouchEnabled,
  setKeepInTouchFrequency,
  setKeepInTouchPriority,
  snoozeKeepInTouchPerson,
} from './overlays/keep-in-touch.js';
import {
  buildComprehensionPayload,
  updateComprehensionSetup,
} from './overlays/comprehension.js';
import { getRelatedLinkHistory } from './link-history.js';
import { buildDealsPayload, buildDealIntroductionsPayload, updateDealDetails, updateDealAsks, updateDealStage, updateDealStatus, updateIntroductionArrangement, updateIntroductionStage } from './overlays/deals.js';
import { buildDealsPdf } from './overlays/deals-pdf.js';
import { handleOutreachRequest } from './overlays/outreach-http.js';
import {
  normalizePageVisibility,
  normalizeRawPath,
  pageVisibility,
  publicRawFiles,
  safeBrainPath,
  updatePageVisibility,
} from './page-ops.js';
import { canonicalPagePath, normalizeCanonicalPageSlug, parseCanonicalPagePath } from './page-links.js';
import {
  PUBLIC_RAW_CONTENT_SECURITY_POLICY,
  publicRawMimeTypeForPath,
} from './public-raw-policy.js';
import { runtimeMetadata } from './runtime-metadata.js';
import { SOURCE_TYPE_DEFINITIONS } from './source-taxonomy.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(moduleDir, '..', '..');
const dashboardClientEntry = path.join(repoRoot, 'src', 'dashboard-client', 'main.jsx');
const execFileAsync = promisify(execFile);
const dashboardBundleFilename = 'dashboard-client.js';
const dashboardIconDir = path.join(repoRoot, 'electron', 'assets');
const faviconPath = path.join(dashboardIconDir, 'favicon.ico');
const faviconPngPath = path.join(dashboardIconDir, 'favicon-32.png');
const appleTouchIconPath = path.join(dashboardIconDir, 'apple-touch-icon.png');

export async function startDashboard(config, {
  host = '127.0.0.1',
  port = config.dashboardPort,
  authConfig = buildAuthConfig(),
  dashboardSurface = null,
} = {}) {
  const handler = await createDashboardRequestHandler(config, { authConfig, dashboardSurface });
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

export async function createDashboardRequestHandler(config, {
  authConfig = buildAuthConfig(),
  basePath = '',
  dashboardSurface = null,
} = {}) {
  const db = await openDatabase(config);
  const clientAssetPath = await ensureDashboardAssets(config);
  // Pin HTML and JS to the same immutable bytes for the life of this handler.
  const clientAsset = isDashboardDevRuntime() ? null : await fs.readFile(clientAssetPath);
  const assetVersion = clientAsset ? createHash('sha256').update(clientAsset).digest('hex') : '';
  const authEnabled = authRoutesEnabled(authConfig);
  const resolvedDashboardSurface = resolveDashboardSurface(authConfig, dashboardSurface);
  const normalizedBasePath = normalizeDashboardBasePath(basePath);
  const dashboardDevVersionPath = `${normalizedBasePath}/__bigbrain/dev-version`.replace(/^\/\//, '/');
  const authStartPath = `${normalizedBasePath}/auth/start`.replace(/^\/\//, '/');
  const authLogoutPath = `${normalizedBasePath}/auth/logout`.replace(/^\/\//, '/');
  if (authEnabled) {
    if (!authConfig.tokenStore) authConfig.tokenStore = await createMcpAuthStore(config, authConfig);
    if (!authConfig.memberLookup) authConfig.memberLookup = (email) => findActiveMemberByEmail(db, email);
    assertOAuthConfigured(authConfig);
  }

  return async function handleDashboardRequest(req, res) {
    try {
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      // Older clients can keep using their existing workflow URLs.
      requestUrl.pathname = requestUrl.pathname.replace(/^\/api\/playbooks(?=\/|$)/, '/api/overlays');
      let actor = null;
      if (authEnabled && requestUrl.pathname === authStartPath) {
        const location = await createDashboardOAuthStart(authConfig, req.url || '/auth/start');
        res.writeHead(302, { location });
        res.end();
        return;
      }
      if (authEnabled && requestUrl.pathname === '/auth/callback') {
        try {
          const issued = await completeOAuthCallback(authConfig, {
            code: requestUrl.searchParams.get('code'),
            state: requestUrl.searchParams.get('state'),
          });
          if (!issued.dashboard_session_token) {
            res.writeHead(302, { location: '/' });
            res.end();
            return;
          }
          res.writeHead(302, {
            location: issued.redirect_path || '/',
            'set-cookie': dashboardSessionCookie(issued.dashboard_session_token, authConfig),
          });
          res.end();
          return;
        } catch (error) {
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderAuthErrorPage(authConfig, error));
          return;
        }
      }
      if (authEnabled && requestUrl.pathname === authLogoutPath) {
        res.writeHead(302, {
          location: authStartPath,
          'set-cookie': clearDashboardSessionCookie(),
        });
        res.end();
        return;
      }
      if (requestUrl.pathname === dashboardDevVersionPath && isDashboardDevRuntime()) {
        const devBundlePath = path.join(repoRoot, '.bigbrain-dashboard', dashboardBundleFilename);
        const stats = await fs.stat(devBundlePath).catch(() => null);
        return json(res, { version: stats?.mtimeMs || null }, { noStore: true });
      }
      const publicRequest = isPublicAppPath(requestUrl.pathname)
        || isSharedAppPath(requestUrl.pathname)
        || (req.method === 'GET' && (
          requestUrl.pathname === '/api/public/page'
          || requestUrl.pathname === '/api/public/raw'
          || requestUrl.pathname === '/api/shared/group'
          || requestUrl.pathname === '/api/shared/raw'
        ));
      if (authEnabled && !publicRequest && requestUrl.pathname !== '/favicon.ico' && !requestUrl.pathname.startsWith('/assets/')) {
        const authorization = await authorizeDashboardRequest(req, authConfig);
        if (!authorization.ok) {
          const headers = {};
          if (authorization.clearCookie) headers['set-cookie'] = clearDashboardSessionCookie();
          if (authorization.status === 302) {
            const next = new URL(authStartPath, authConfig.publicUrl || 'http://127.0.0.1');
            next.searchParams.set('redirect', `${requestUrl.pathname}${requestUrl.search}`);
            headers.location = next.pathname + next.search;
            res.writeHead(302, headers);
            res.end();
            return;
          }
          res.writeHead(authorization.status || 401, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
          res.end(authorization.message || 'Unauthorized');
          return;
        }
        actor = authorization.actor || null;
      }
      if (resolvedDashboardSurface === 'remote' && isExplorerPath(requestUrl.pathname)) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Filesystem Explorer is available only on a local dashboard.' }));
        return;
      }
      const canonicalRouteBasePath = canonicalPageRouteBasePath(requestUrl.pathname, normalizedBasePath);
      if (canonicalRouteBasePath !== null) {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Canonical page routes require GET.' }));
          return;
        }
        let target;
        try {
          target = parseCanonicalPagePath(requestUrl.pathname, { basePath: canonicalRouteBasePath });
        } catch {
          target = null;
        }
        if (!target || target.brainId !== config.brainId || !await canonicalPageExists(config, target.slug)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('Page not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderAppHtml({ assetVersion, devVersionPath: dashboardDevVersionPath, dashboardBasePath: normalizedBasePath }));
        return;
      }
      if (isPublicAppPath(requestUrl.pathname)) {
        const redirectLocation = await publicRedirectLocation(config, db, requestUrl);
        if (redirectLocation) {
          res.writeHead(308, {
            location: redirectLocation,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderAppHtml({ assetVersion, devVersionPath: dashboardDevVersionPath, dashboardBasePath: normalizedBasePath }));
        return;
      }
      if (isSharedAppPath(requestUrl.pathname)) {
        const redirectLocation = await sharedRedirectLocation(db, requestUrl);
        if (redirectLocation) {
          res.writeHead(308, {
            location: redirectLocation,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderAppHtml({ assetVersion, devVersionPath: dashboardDevVersionPath, dashboardBasePath: normalizedBasePath }));
        return;
      }
      if (isDashboardAppPath(requestUrl.pathname, normalizedBasePath)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderAppHtml({ assetVersion, devVersionPath: dashboardDevVersionPath, dashboardBasePath: normalizedBasePath }));
        return;
      }
      if (requestUrl.pathname === '/favicon.ico') {
        await serveFile(res, faviconPath, 'image/x-icon');
        return;
      }
      if (requestUrl.pathname === '/assets/favicon-32.png') {
        await serveFile(res, faviconPngPath, 'image/png');
        return;
      }
      if (requestUrl.pathname === '/assets/apple-touch-icon.png') {
        await serveFile(res, appleTouchIconPath, 'image/png');
        return;
      }
      if (requestUrl.pathname === `/assets/${dashboardBundleFilename}`) {
        if (!clientAsset) return serveFile(res, clientAssetPath, 'application/javascript; charset=utf-8');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': requestUrl.searchParams.get('v') === assetVersion
            ? 'public, max-age=31536000, immutable'
            : 'no-store',
        });
        res.end(clientAsset);
        return;
      }
      if (requestUrl.pathname === '/api/schema') return json(res, { markdown: renderSchemaMarkdown() });
      if (requestUrl.pathname === '/api/about') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'About requests require GET.' }));
          return;
        }
        const loaded = await loadBrainProfile(config);
        const about = authenticatedBrainAbout(config, loaded, {
          authState: actor ? 'authenticated' : 'local_trusted',
          writable: false,
          availableOperations: ['read'],
        });
        return json(res, {
          ...about,
          dashboard_surface: resolvedDashboardSurface,
          capabilities: {
            ...about.capabilities,
            filesystem_explorer: resolvedDashboardSurface === 'local',
            local_file_registry: resolvedDashboardSurface === 'local',
          },
        }, { noStore: true });
      }
      if (requestUrl.pathname === '/api/tasks') return json(res, await buildTasksPayload(config, db, requestUrl, { actor }));
      if (requestUrl.pathname === '/api/recent') return json(res, await buildRecentPayload(db));
      if (requestUrl.pathname === '/api/recents') {
        return json(res, await buildRecentsPayload(config, db, requestUrl, { dashboardSurface: resolvedDashboardSurface }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/graph/events') return streamGraphEvents(db, res);
      if (requestUrl.pathname === '/api/graph') return json(res, await buildGraphPayload(db, config), { noStore: true });
      if (requestUrl.pathname === '/api/graph/lineage') {
        const lineage = await buildGraphLineagePayload(db, config, requestUrl.searchParams.get('slug'));
        if (!lineage) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Graph lineage page not found.' }));
          return;
        }
        return json(res, lineage, { noStore: true });
      }
      if (requestUrl.pathname === '/api/health') {
        return json(res, await buildHealthPayload(config, { dashboardSurface: resolvedDashboardSurface }));
      }
      if (requestUrl.pathname === '/api/analytics') return json(res, await buildAnalyticsPayload(config, db));
      if (requestUrl.pathname === '/api/overlays/outreach' || requestUrl.pathname.startsWith('/api/overlays/outreach/')) {
        return json(res, await handleOutreachRequest(config, db, req, requestUrl, { actor, readJsonRequest }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/export.pdf') {
        if (!['GET', 'POST'].includes(req.method)) throw Object.assign(new Error('Deal exports require GET or POST.'), { statusCode: 405 });
        const input = req.method === 'POST' ? await readJsonRequest(req) : null;
        if (req.method === 'POST' && (!Array.isArray(input?.page_slugs) || !input.page_slugs.length)) throw Object.assign(new Error('Select at least one deal to export.'), { statusCode: 400 });
        const pdf = await buildDealsPdf(config, db, input ? { pageSlugs: input.page_slugs } : undefined);
        res.writeHead(200, { 'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="anonymised-deals-overview.pdf"',
          'Content-Length': pdf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(pdf);
        return;
      }
      if (requestUrl.pathname === '/api/overlays/deals/introductions') {
        if (req.method !== 'GET') throw Object.assign(new Error('Introduction reads require GET.'), { statusCode: 405 });
        const input = {};
        for (const key of ['limit', 'cursor']) if (requestUrl.searchParams.has(key)) input[key] = Number(requestUrl.searchParams.get(key));
        return json(res, await buildDealIntroductionsPayload(config, db, input), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/introductions/stage') {
        if (req.method !== 'POST') throw Object.assign(new Error('Introduction stage updates require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateIntroductionStage(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/introductions/arrangement') {
        if (req.method !== 'POST') throw Object.assign(new Error('Arrangement updates require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateIntroductionArrangement(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/status') {
        if (req.method !== 'POST') throw Object.assign(new Error('Status updates require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateDealStatus(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/stage') {
        if (req.method !== 'POST') throw Object.assign(new Error('Deal stage updates require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateDealStage(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/edit') {
        if (req.method !== 'POST') throw Object.assign(new Error('Deal edits require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateDealDetails(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals/asks') {
        if (req.method !== 'POST') throw Object.assign(new Error('Deal ask updates require POST.'), { statusCode: 405 });
        let input;
        try { input = await readJsonRequest(req); }
        catch (error) { throw Object.assign(error, { statusCode: 400 }); }
        return json(res, await updateDealAsks(config, db, input, { actor }), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/deals') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Deals reads require GET.' }));
          return;
        }
        const input = {};
        for (const key of ['limit', 'cursor']) {
          if (requestUrl.searchParams.has(key)) {
            const value = requestUrl.searchParams.get(key);
            input[key] = value.trim() ? Number(value) : Number.NaN;
          }
        }
        if (requestUrl.searchParams.has('deal_involvement')) input.deal_involvement = requestUrl.searchParams.get('deal_involvement');
        return json(res, await buildDealsPayload(config, db, input), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/keep-in-touch') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Keep in Touch reads require GET.' }));
          return;
        }
        return json(res, await buildKeepInTouchPayload(config, db, { actor }), { noStore: true });
      }
      if (requestUrl.pathname.startsWith('/api/overlays/keep-in-touch/')) {
        return json(res, await handleKeepInTouchMutation(config, db, req, requestUrl, actor), { noStore: true });
      }
      if (requestUrl.pathname === '/api/overlays/comprehension') {
        return json(res, await handleComprehensionRequest(config, db, req, actor), { noStore: true });
      }
      if (requestUrl.pathname === '/api/page') {
        const page = await buildPagePayload(config, db, requestUrl, { dashboardSurface: resolvedDashboardSurface });
        await recordDashboardPageView(db, page.slug);
        return json(res, page, { noStore: true });
      }
      if (requestUrl.pathname === '/api/page/visibility') {
        return json(res, await updateDashboardPageVisibility(config, db, req, actor, { dashboardSurface: resolvedDashboardSurface }));
      }
      if (requestUrl.pathname === '/api/preview') {
        const page = await buildPreviewPayload(config, db, requestUrl, { dashboardSurface: resolvedDashboardSurface });
        await recordDashboardPageView(db, page.slug);
        return json(res, page, { noStore: true });
      }
      if (requestUrl.pathname === '/api/public/page') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Public page requests require GET.' }));
          return;
        }
        const publicPayload = await buildPublicPagePayload(config, requestUrl);
        if (!publicPayload) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Public page not found.' }));
          return;
        }
        return json(res, publicPayload);
      }
      if (requestUrl.pathname === '/api/public/raw') return servePublicRawFile(config, res, requestUrl, req.method);
      if (requestUrl.pathname === '/api/shared/group') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Shared group requests require GET.' }));
          return;
        }
        const groupPayload = await buildSharedGroupPayload(config, db, requestUrl);
        if (!groupPayload) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'Shared group not found.' }));
          return;
        }
        return json(res, groupPayload);
      }
      if (requestUrl.pathname === '/api/shared/raw') return serveSharedRawFile(config, db, res, requestUrl, req.method);
      if (requestUrl.pathname === '/api/explorer/tree') {
        return json(res, await buildExplorerTreePayload(config, { dashboardSurface: resolvedDashboardSurface }));
      }
      if (requestUrl.pathname === '/api/explorer/recent') {
        return json(res, await buildExplorerRecentPayload(config, requestUrl, { dashboardSurface: resolvedDashboardSurface }));
      }
      if (requestUrl.pathname === '/api/explorer/file') {
        const file = await buildExplorerFilePayload(config, requestUrl, { dashboardSurface: resolvedDashboardSurface });
        if (file.kind === 'markdown' && /\.md$/i.test(file.path) && !file.path.split('/').includes('.raw')) {
          await recordDashboardPageView(db, file.path.replace(/\.md$/i, ''));
        }
        return json(res, file, { noStore: true });
      }
      if (requestUrl.pathname === '/api/explorer/blob') return serveExplorerBlob(config, res, requestUrl);
      res.writeHead(404);
      res.end('Not found');
    } catch (error) {
      console.error(`Dashboard request failed: ${req.url || '/'}: ${error instanceof Error ? error.stack || error.message : String(error)}`);
      res.writeHead(error?.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  };
}

export async function buildAnalyticsPayload(config, db) {
  return {
    retention_days: config.mcpAuditRetentionDays,
    privacy_note: 'Counts and bounded operational metadata only. Content, prompts, queries, credentials, headers, cookies, IP addresses, and user agents are not stored.',
    ...await getMcpAuditAnalytics(db),
  };
}

async function handleKeepInTouchMutation(config, db, req, requestUrl, actor = null) {
  if (req.method !== 'POST') {
    const error = new Error('Keep in Touch actions require POST.');
    error.statusCode = 405;
    throw error;
  }
  const input = await readJsonRequest(req);
  const action = requestUrl.pathname.slice('/api/overlays/keep-in-touch/'.length);
  switch (action) {
    case 'enroll':
      return enrollKeepInTouchPerson(config, db, input, { actor });
    case 'log-contact':
      return logKeepInTouchContact(config, db, input, { actor });
    case 'set-priority':
      return setKeepInTouchPriority(config, db, input, { actor });
    case 'set-frequency':
      return setKeepInTouchFrequency(config, db, input, { actor });
    case 'snooze':
      return snoozeKeepInTouchPerson(config, db, input, { actor });
    case 'set-enabled':
      return setKeepInTouchEnabled(config, db, input, { actor });
    default: {
      const error = new Error(`Unknown Keep in Touch action: ${action}`);
      error.statusCode = 404;
      throw error;
    }
  }
}

async function handleComprehensionRequest(config, db, req, actor = null) {
  if (req.method === 'GET') return buildComprehensionPayload(config, db, { actor });
  if (req.method !== 'POST') {
    const error = new Error('Comprehension actions require GET or POST.');
    error.statusCode = 405;
    throw error;
  }
  const input = await readJsonRequest(req);
  const guidance = await updateComprehensionSetup(db, input, { actor });
  return {
    ...(await buildComprehensionPayload(config, db, { actor })),
    setup: guidance,
  };
}

async function ensureDashboardAssets(config) {
  const devBundlePath = path.join(repoRoot, '.bigbrain-dashboard', dashboardBundleFilename);
  if (isDashboardDevRuntime() && await fileExists(devBundlePath)) return devBundlePath;

  // Installed desktop builds carry a prebuilt dashboard bundle. Serving it avoids
  // rebuilding browser dependencies from a pruned production node_modules tree.
  if (await fileExists(devBundlePath)) return devBundlePath;

  const outdir = path.join(config.metaDir, 'dashboard-assets');
  const outfile = path.join(outdir, dashboardBundleFilename);
  await fs.mkdir(outdir, { recursive: true });
  try {
    await build(dashboardBuildOptions(dashboardClientEntry, outfile, { development: isDashboardDevRuntime() }));
  } catch (error) {
    throw new Error('BigBrain could not prepare the dashboard runtime. This installation is missing the packaged dashboard assets. Update or reinstall BigBrain, then retry.', { cause: error });
  }
  return outfile;
}

function isDashboardDevRuntime() {
  return process.env.BIGBRAIN_DASHBOARD_DEV === '1';
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function serveFile(res, filePath, contentType) {
  const body = await fs.readFile(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveExplorerBlob(config, res, requestUrl) {
  const relativePath = normalizeExplorerPath(requestUrl.searchParams.get('path') || '');
  const fullPath = safeExplorerPath(config.brainDir, relativePath);
  const stats = await fs.stat(fullPath);
  if (!stats.isFile()) throw new Error(`Explorer blob path is not a file: ${relativePath}`);
  const mimeType = mimeTypeForPath(relativePath);
  res.writeHead(200, {
    'Content-Type': mimeType,
    'Content-Length': stats.size,
    'Cache-Control': 'no-store',
    'Content-Disposition': `inline; filename="${path.basename(relativePath).replace(/"/g, '')}"`,
  });
  const { createReadStream } = await import('node:fs');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(fullPath);
    stream.once('error', reject);
    res.once('error', reject);
    res.once('finish', resolve);
    stream.pipe(res);
  });
}

async function servePublicRawFile(config, res, requestUrl, method = 'GET') {
  if (method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Public raw file requests require GET.' }));
    return;
  }
  const payload = await buildPublicRawFilePayload(config, requestUrl);
  if (!payload) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Public raw file not found.' }));
    return;
  }
  res.writeHead(200, {
    'Content-Type': payload.mime_type,
    'Content-Length': payload.size,
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': PUBLIC_RAW_CONTENT_SECURITY_POLICY,
    'Content-Disposition': `inline; filename="${payload.filename.replace(/["\\]/g, '')}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  const { createReadStream } = await import('node:fs');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(payload.fullPath);
    stream.once('error', reject);
    res.once('error', reject);
    res.once('finish', resolve);
    stream.pipe(res);
  });
}

async function serveSharedRawFile(config, db, res, requestUrl, method = 'GET') {
  if (method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Shared raw file requests require GET.' }));
    return;
  }
  const payload = await buildSharedRawFilePayload(config, db, requestUrl);
  if (!payload) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Shared raw file not found.' }));
    return;
  }
  res.writeHead(200, {
    'Content-Type': payload.mime_type,
    'Content-Length': payload.size,
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': PUBLIC_RAW_CONTENT_SECURITY_POLICY,
    'Content-Disposition': `inline; filename="${payload.filename.replace(/["\\]/g, '')}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  const { createReadStream } = await import('node:fs');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(payload.fullPath);
    stream.once('error', reject);
    res.once('error', reject);
    res.once('finish', resolve);
    stream.pipe(res);
  });
}

function json(res, value, { noStore = false } = {}) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(noStore ? { 'Cache-Control': 'no-store' } : {}),
  });
  res.end(JSON.stringify(value, null, 2));
}

async function readJsonRequest(req, { maxBytes = 64 * 1024 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

export function dashboardSessionCookie(token, authConfig) {
  const secure = authConfig.publicUrl?.startsWith('https://') ? '; Secure' : '';
  return `bigbrain_dashboard_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${14 * 24 * 60 * 60}${secure}`;
}

export function clearDashboardSessionCookie() {
  return 'bigbrain_dashboard_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

export function resolveDashboardSurface(authConfig = {}, configuredSurface = null, env = process.env) {
  const requestedSurface = configuredSurface || authConfig.dashboardSurface || env.BIGBRAIN_DASHBOARD_SURFACE || '';
  const normalizedSurface = String(requestedSurface).trim().toLowerCase();
  if (normalizedSurface && normalizedSurface !== 'local' && normalizedSurface !== 'remote') {
    throw new Error('Dashboard surface must be either local or remote.');
  }
  if (normalizedSurface) return normalizedSurface;
  return authConfig.mode === 'oauth_allowlist' ? 'remote' : 'local';
}

function normalizeDashboardBasePath(basePath) {
  const normalized = String(basePath || '').trim().replace(/\/+$/, '');
  if (!normalized || normalized === '/') return '';
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function isDashboardAppPath(pathname, basePath) {
  const rootPaths = !basePath
    ? ['/', '/index.html', '/graph-lab']
    : [basePath, `${basePath}/`, `${basePath}/index.html`];
  return rootPaths.includes(pathname)
    || (pathname.startsWith(`${basePath}/overlays/`) && /^overlays\/[a-z0-9-]+$/.test(pathname.slice(`${basePath}/`.length)))
    || ['today', 'graph', 'stream', 'explorer', 'tasks', 'analytics'].some((route) => pathname === `${basePath}/${route}`);
}

function canonicalPageRouteBasePath(pathname, basePath) {
  const value = String(pathname || '');
  const configuredPrefix = `${basePath}/page/`.replace(/^\/\//, '/');
  if (value.startsWith(configuredPrefix)) return basePath;
  if (!basePath && value.startsWith('/dashboard/page/')) return '/dashboard';
  return null;
}

function isPublicAppPath(pathname) {
  return pathname === '/public' || pathname.startsWith('/public/');
}

function isSharedAppPath(pathname) {
  return pathname === '/shared' || pathname.startsWith('/shared/');
}

function isExplorerPath(pathname) {
  return pathname === '/api/explorer/tree'
    || pathname === '/api/explorer/recent'
    || pathname === '/api/explorer/file'
    || pathname === '/api/explorer/blob';
}

function renderAppHtml({ assetVersion = '', devVersionPath = '/__bigbrain/dev-version', dashboardBasePath = '' } = {}) {
  const normalizedDashboardBasePath = normalizeDashboardBasePath(dashboardBasePath);
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" href="/favicon.ico" sizes="any" />
    <link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />
    <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png" />
    <title>Dashboard</title>
    <style>
      :root {
        --bg: #18181b;
        --card: rgba(24,24,27,0.82);
        --panel: rgba(24,24,27,0.96);
        --surface: rgba(255,255,255,0.03);
        --surface-muted: rgba(255,255,255,0.06);
        --surface-strong: rgba(255,255,255,0.05);
        --ink: #fafafa;
        --muted: #a1a1aa;
        --line: rgba(255,255,255,0.1);
        --line-strong: rgba(255,255,255,0.22);
        --accent: #fafafa;
        --accent-soft: rgba(255,255,255,0.08);
        --accent-strong: #ffffff;
        --warm: #d4d4d8;
        --danger: #a44545;
        --shadow-soft: 0 18px 48px rgba(0,0,0,0.26);
        --shadow-float: 0 24px 54px rgba(0,0,0,0.34);
        --pre-bg: #09090b;
        --pre-ink: #f8fafc;
      }
      .page-shell.theme-light {
        color-scheme: dark;
      }
      .page-shell.theme-dark {
        color-scheme: dark;
        --danger: #fca5a5;
      }
      * { box-sizing: border-box; }
      textarea { resize: none; }
      :focus, :focus-visible { outline: none; }
      body {
        font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif;
        margin: 0;
        background: var(--bg);
        color: var(--ink);
        height: 100vh;
        overflow: hidden;
        color-scheme: light dark;
      }
      #root { height: 100vh; overflow: hidden; }
      .page-shell { --sidecar-width: 0px; position: relative; height: 100vh; overflow: hidden; background: var(--bg); color: var(--ink); }
      .page-shell.preview-open { --sidecar-width: var(--sidecar-resized-width, min(560px, 48vw)); }
      main { min-width: 0; max-width: none; height: 100vh; margin: 0; padding: 20px calc(20px + var(--sidecar-width)) 16px 20px; width: 100%; overflow: hidden; display: flex; flex-direction: column; transition: padding-right 240ms ease; }
      .public-main { min-height: 100vh; height: 100vh; overflow: auto; display: block; padding: 42px 22px 64px; background: var(--bg); color: var(--ink); }
      .public-document { width: min(820px, 100%); margin: 0 auto; display: grid; gap: 22px; }
      .public-document.shared-group-document { width: min(1040px, 100%); }
      .public-document-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
      .page-summary { margin: 18px 0; max-width: 78ch; color: var(--muted); font-size: 1.04rem; line-height: 1.6; }
      .private-document-head { align-items: flex-start; flex-wrap: wrap; }
      .private-page-back-link { display: inline-flex; align-items: center; min-height: 34px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); font-size: 13px; font-weight: 650; text-decoration: none; white-space: nowrap; }
      .private-page-back-link:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .public-document-head h1,
      .public-document > h1 { margin: 0; color: var(--ink); font-size: 40px; line-height: 1.08; letter-spacing: 0; }
      .shared-group-head { align-items: flex-end; }
      .shared-group-head .empty-copy { margin-top: 8px; font-size: 16px; line-height: 1.55; }
      .shared-group-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; align-items: stretch; }
      .shared-group-card { display: grid; align-content: start; gap: 12px; min-height: 220px; padding: 18px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: inherit; text-decoration: none; transition: border-color 140ms ease, box-shadow 140ms ease, transform 140ms ease; }
      .shared-group-card[href] { cursor: pointer; }
      .shared-group-card[href]:hover { border-color: var(--line-strong); box-shadow: var(--shadow-soft); transform: translateY(-1px); }
      .shared-group-card h2 { margin: 0; color: var(--ink); font-size: 21px; line-height: 1.2; letter-spacing: 0; }
      .shared-group-card p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.55; }
      .shared-group-files { display: grid; gap: 8px; margin-top: 4px; }
      .shared-group-files a { display: block; padding: 10px 11px; border: 1px solid var(--line); border-radius: 8px; color: var(--ink); background: var(--surface); text-decoration: none; font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
      .shared-group-files a:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .public-view-toggle { display: inline-grid; grid-template-columns: repeat(2, 34px); gap: 4px; padding: 3px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); flex: 0 0 auto; }
      .public-view-button { width: 34px; height: 30px; display: inline-grid; place-items: center; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; font-size: 17px; line-height: 1; }
      .public-view-button:hover { background: var(--surface-muted); color: var(--ink); }
      .public-view-button.active { background: var(--ink); color: var(--bg); }
      .public-document .meta,
      .public-document .empty-copy,
      .public-document p { color: var(--muted); }
      .public-document .markdown-shell { color: var(--ink); }
      .public-document .tailwind-prose { color: var(--ink); font-size: 16px; line-height: 1.72; }
      .public-document .tailwind-prose h1,
      .public-document .tailwind-prose h2,
      .public-document .tailwind-prose h3,
      .public-document .tailwind-prose h4,
      .public-document .tailwind-prose strong { color: var(--ink); }
      .public-document .tailwind-prose a { color: #8ab4ff; }
      .public-document.raw-file-view-grid .tailwind-prose ul:has(a[href*="/api/public/raw"]) { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; padding-left: 0; list-style: none; }
      .public-document.raw-file-view-grid .tailwind-prose ul:has(a[href*="/api/public/raw"]) li { margin: 0; }
      .public-document.raw-file-view-grid .tailwind-prose ul:has(a[href*="/api/public/raw"]) a { display: block; min-height: 76px; padding: 13px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); text-decoration: none; color: var(--ink); font-weight: 650; }
      .public-document.raw-file-view-grid .tailwind-prose ul:has(a[href*="/api/public/raw"]) a:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .public-document .tailwind-prose code { background: var(--surface-muted); color: var(--ink); }
      .public-document .tailwind-prose pre { background: var(--pre-bg); color: var(--pre-ink); border-radius: 8px; }
      .public-document .tailwind-prose blockquote { border-left-color: var(--line-strong); color: var(--muted); }
      .public-document .tailwind-prose th,
      .public-document .tailwind-prose td { border-color: var(--line); }
      .public-document .tailwind-prose th { background: var(--surface-muted); }
      .page-images { display: grid; gap: 12px; }
      .page-images-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .page-images-heading h2 { margin: 0; color: var(--ink); font-size: 18px; }
      .page-image-carousel { display: grid; gap: 12px; min-width: 0; padding: 14px; border: 1px solid var(--line); border-radius: 0; background: var(--card); box-shadow: var(--shadow-soft); }
      .page-image-stage { position: relative; display: grid; place-items: center; min-height: 240px; overflow: hidden; border-radius: 0; background: var(--surface-muted); }
      .page-image-link { display: grid; place-items: center; width: 100%; height: min(62vh, 580px); padding: 0; border: 0; background: var(--surface-muted); cursor: zoom-in; }
      .page-image-link img { display: block; width: 100%; height: 100%; object-fit: contain; object-position: center; }
      .page-image-control { position: absolute; z-index: 1; top: 50%; display: grid; place-items: center; width: 38px; height: 38px; transform: translateY(-50%); border: 1px solid rgba(255,255,255,0.25); border-radius: 999px; background: rgba(15,23,42,0.7); color: #fff; cursor: pointer; font-size: 34px; line-height: 1; }
      .page-image-control:hover { background: rgba(15,23,42,0.9); }
      .page-image-control-previous { left: 12px; }
      .page-image-control-next { right: 12px; }
      .page-image-caption { display: grid; gap: 4px; color: var(--ink); font-size: 13px; line-height: 1.4; }
      .page-image-caption small { color: var(--muted); font-size: 11px; overflow-wrap: anywhere; }
      .page-image-dots { display: flex; justify-content: center; align-items: center; gap: 8px; min-height: 20px; }
      .page-image-dot { width: 9px; height: 9px; padding: 0; border: 1px solid var(--line-strong); border-radius: 999px; background: transparent; cursor: pointer; }
      .page-image-dot:hover { background: var(--muted); }
      .page-image-dot.active { border-color: var(--ink); background: var(--ink); }
      .page-image-strip { display: flex; gap: 8px; height: 112px; overflow-x: auto; overflow-y: hidden; padding-bottom: 4px; scrollbar-width: thin; }
      .page-image-strip-item { display: block; flex: 0 0 auto; height: 108px; border: 0; border-radius: 0; background: var(--surface-muted); }
      .page-image-strip-button { display: block; height: 108px; padding: 0; border: 0; background: transparent; cursor: zoom-in; }
      .page-image-strip-button img { display: block; width: auto; height: 108px; max-width: 240px; object-fit: cover; border-radius: 0; }
      .page-image-lightbox-overlay { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 8px; background: rgba(8,11,18,0.74); backdrop-filter: blur(10px); }
      .page-image-lightbox { position: relative; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; gap: 14px; width: calc(100vw - 16px); height: calc(100vh - 16px); max-width: none; max-height: none; min-height: 0; padding: 20px; border: 0; border-radius: 18px; background: var(--panel); box-shadow: 0 28px 90px rgba(0,0,0,0.32); }
      .page-image-lightbox-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; color: var(--muted); font-size: 13px; }
      .page-image-lightbox-actions { display: flex; align-items: center; gap: 8px; }
      .page-image-lightbox-close { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--ink); cursor: pointer; font-size: 24px; line-height: 1; }
      .page-image-lightbox-close:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .page-image-lightbox-compare { min-height: 34px; padding: 0 12px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--ink); cursor: pointer; font: inherit; font-weight: 600; }
      .page-image-lightbox-compare:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .page-image-lightbox-stage { display: grid; grid-template-columns: 48px minmax(0, 1fr) 48px; align-items: stretch; gap: 12px; min-height: 0; min-width: 0; }
      .page-image-lightbox-stage.is-comparing { grid-template-columns: 48px minmax(0, var(--compare-primary, 1fr)) 10px minmax(0, var(--compare-secondary, 1fr)) 48px; }
      .page-image-lightbox-nav-slot { display: grid; place-items: center; min-width: 0; }
      .page-image-lightbox-image { min-width: 0; min-height: 0; overflow: auto; border-radius: 10px; background: #09090b; scrollbar-width: thin; }
      .page-image-lightbox-image.is-zoomed { cursor: grab; }
      .page-image-lightbox-image.is-panning { cursor: grabbing; }
      .page-image-lightbox-image-canvas { min-width: 100%; min-height: 100%; }
      .page-image-lightbox-stage img { display: block; width: 100%; height: 100%; min-height: 0; object-fit: contain; object-position: center; user-select: none; -webkit-user-drag: none; }
      .page-image-lightbox-control { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--ink); cursor: pointer; font-size: 34px; line-height: 1; }
      .page-image-lightbox-control:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .page-image-lightbox-compare-resizer { position: relative; min-height: 0; cursor: col-resize; touch-action: none; }
      .page-image-lightbox-compare-resizer::before { content: ''; position: absolute; inset: 0 2px; border-radius: 999px; background: var(--line); transition: background 150ms ease; }
      .page-image-lightbox-compare-resizer:hover::before, .page-image-lightbox-compare-resizer:focus-visible::before { background: var(--line-strong); }
      .page-image-lightbox-compare-resizer:focus-visible { outline: none; }
      .page-image-lightbox-compare-picker { position: absolute; z-index: 2; top: 66px; right: 20px; bottom: 20px; display: grid; grid-template-rows: auto minmax(0, 1fr); width: min(480px, calc(100% - 40px)); border: 1px solid var(--line); border-radius: 12px; background: var(--panel); box-shadow: 0 20px 50px rgba(0,0,0,0.3); overflow: hidden; }
      .page-image-lightbox-compare-picker { animation: page-image-lightbox-picker-in 160ms cubic-bezier(.2,.8,.2,1) both; transform-origin: top right; }
      .page-image-lightbox-compare-picker-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 12px 10px; border-bottom: 1px solid var(--line); }
      .page-image-lightbox-compare-picker-head button { width: 28px; height: 28px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--muted); cursor: pointer; font-size: 21px; line-height: 1; }
      .page-image-lightbox-compare-picker-head button:hover { background: var(--surface-muted); color: var(--ink); }
      .page-image-lightbox-compare-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-content: start; gap: 12px; overflow-y: auto; padding: 12px; }
      .page-image-lightbox-compare-option { display: block; width: 100%; aspect-ratio: 4 / 3; padding: 3px; border: 1px solid transparent; border-radius: 8px; background: transparent; cursor: pointer; }
      .page-image-lightbox-compare-option:hover, .page-image-lightbox-compare-option.active { border-color: var(--line-strong); background: var(--surface-muted); }
      .page-image-lightbox-compare-option img { display: block; width: 100%; height: 100%; border-radius: 4px; object-fit: cover; background: #09090b; }
      @keyframes page-image-lightbox-picker-in { from { opacity: 0; transform: translateY(-8px) scale(.97); } to { opacity: 1; transform: translateY(0) scale(1); } }
      @media (prefers-reduced-motion: reduce) { .page-image-lightbox-compare-picker { animation: none; } }
      .page-image-lightbox-caption { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-width: 0; color: var(--ink); font-size: 14px; line-height: 1.4; }
      .page-image-lightbox-caption-copy { display: grid; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
      .page-image-lightbox-caption small { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
      .page-image-lightbox-open-page { flex: 0 0 auto; padding: 9px 13px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); cursor: pointer; font: inherit; font-weight: 600; white-space: nowrap; }
      .page-image-lightbox-open-page:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .markdown-shell img.markdown-image-trigger { cursor: zoom-in; }
      @media (max-width: 560px) {
        .page-image-carousel { padding: 10px; }
        .page-image-link { height: min(58vh, 460px); }
        .page-image-control { width: 34px; height: 34px; font-size: 29px; }
        .page-image-control-previous { left: 8px; }
        .page-image-control-next { right: 8px; }
        .page-image-lightbox-overlay { padding: 6px; }
        .page-image-lightbox { width: calc(100vw - 12px); height: calc(100vh - 12px); padding: 12px; border-radius: 14px; }
        .page-image-lightbox-stage { grid-template-columns: 34px minmax(0, 1fr) 34px; gap: 5px; }
        .page-image-lightbox-stage.is-comparing { grid-template-columns: 34px minmax(0, 1fr) 34px; grid-template-rows: minmax(0, 1fr) minmax(0, 1fr); }
        .page-image-lightbox-stage.is-comparing .page-image-lightbox-nav-slot:first-child { grid-row: 1 / span 2; }
        .page-image-lightbox-stage.is-comparing > .page-image-lightbox-image:nth-child(2) { grid-column: 2; grid-row: 1; }
        .page-image-lightbox-stage.is-comparing .page-image-lightbox-compare-resizer { display: none; }
        .page-image-lightbox-stage.is-comparing > .page-image-lightbox-image:nth-child(4) { grid-column: 2; grid-row: 2; }
        .page-image-lightbox-stage.is-comparing .page-image-lightbox-nav-slot:last-child { grid-column: 3; grid-row: 1 / span 2; }
        .page-image-lightbox-compare-picker { top: 58px; right: 12px; bottom: 12px; width: calc(100% - 24px); }
        .page-image-lightbox-control { width: 32px; height: 32px; font-size: 27px; }
        .page-image-lightbox-caption { align-items: flex-start; }
        .page-image-lightbox-open-page { padding: 7px 9px; }
      }
      h1 { font-size: 44px; margin: 0 0 6px; letter-spacing: -0.03em; }
      h2 { margin: 0 0 14px; font-size: 20px; }
      h3 { margin: 0 0 10px; font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
      p { color: var(--muted); margin: 0; }
      .desktop-drag-strip { display: none; }
      .topline { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; margin-bottom: 18px; padding-top: 20px; -webkit-app-region: no-drag; user-select: none; }
      .topline-brand { display: flex; align-items: center; flex: 0 1 auto; min-width: 0; }
      .topline-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 12px; margin-left: auto; }
      .topline-brand .history-nav { margin-right: 4px; }
      .demo-mode-badge { display: inline-flex; align-items: center; min-height: 28px; padding: 0 10px; border: 1px solid rgba(0,255,102,0.28); border-radius: 999px; background: rgba(0,255,102,0.08); color: var(--ink); font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
      .view-nav { display: flex; gap: 10px; flex-wrap: wrap; }
      .view-nav-header { align-items: center; flex: 0 1 auto; min-width: 0; gap: 8px; }
      .view-nav, .view-chip, .dashboard-search, .dashboard-search-form, .dashboard-search-results, .topline-actions, .topline-actions > *, .settings-button, .health-button, .settings-dropdown, .health-dropdown { -webkit-app-region: no-drag; }
      html.bigbrain-desktop .desktop-drag-strip { display: block; position: absolute; z-index: 20; top: 0; left: 74px; right: 14px; height: 14px; -webkit-app-region: drag; }
      html.bigbrain-desktop .topline { padding-left: 60px; }
      html.bigbrain-desktop .topline-brand .history-nav { margin-left: -60px; }
      @media (max-width: 820px) {
        html.bigbrain-desktop .topline { gap: 8px; padding-left: 60px; }
        html.bigbrain-desktop .view-nav, html.bigbrain-desktop .topline-actions { gap: 8px; }
        .dashboard-search { width: min(220px, 30vw); }
      }
      @media (max-width: 740px) {
        html.bigbrain-desktop .view-chip-kbd { display: none; }
      }
      .view-chip { border: 0; background: var(--surface); color: var(--muted); border-radius: 7px; padding: 10px 14px; font-size: 13px; cursor: pointer; box-shadow: none; display: inline-flex; align-items: center; gap: 8px; }
      .view-chip.active { color: var(--ink); border-color: var(--line-strong); background: rgba(255,255,255,0.08); }
      .view-chip:disabled { opacity: 0.38; cursor: default; box-shadow: none; }
      .history-nav { display: inline-flex; align-items: center; gap: 2px; }
      .icon-button-ghost { appearance: none; -webkit-appearance: none; width: 30px; height: 30px; padding: 0; border: 0 !important; border-radius: 7px; background: none !important; background-image: none !important; color: var(--muted); display: inline-flex; align-items: center; justify-content: center; line-height: 1; cursor: pointer; box-shadow: none !important; transition: color 120ms ease, transform 120ms ease; }
      .icon-button-ghost:hover:not(:disabled), .icon-button-ghost:focus-visible:not(:disabled) { border: 0 !important; background: none !important; background-image: none !important; color: var(--ink); transform: scale(1.08); }
      .icon-button-ghost:disabled { opacity: 0.32; cursor: pointer; }
      .pill { padding: 8px 12px; border-radius: 999px; background: var(--surface); border: 1px solid var(--line); box-shadow: 0 8px 24px rgba(15,23,42,0.04); font-size: 13px; }
      .view-chip-count { min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: var(--surface-muted); color: var(--ink); font-size: 12px; font-weight: 600; }
      .view-chip.active .view-chip-count { background: rgba(255,255,255,0.1); }
      .view-chip-kbd { font: inherit; font-size: 11px; line-height: 1; color: var(--muted); border: 1px solid var(--line); border-bottom-color: var(--line-strong); background: var(--surface-strong); border-radius: 7px; padding: 4px 6px; min-width: 20px; text-align: center; box-shadow: inset 0 -1px 0 rgba(148,163,184,0.12); }
      .view-chip.active .view-chip-kbd { color: var(--ink); background: var(--surface); border-color: var(--line-strong); }
      .dashboard-search { position: relative; flex: 1 1 160px; width: min(240px, 28vw); max-width: 240px; min-width: 140px; margin-left: auto; }
      .dashboard-search-form { display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 0 10px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); box-shadow: 0 6px 18px rgba(15,23,42,0.04); }
      .dashboard-search-form:focus-within { border-color: var(--line-strong); background: var(--surface-muted); }
      .dashboard-search-icon { width: 15px; height: 15px; flex: 0 0 auto; color: var(--muted); }
      .dashboard-search-input { min-width: 0; width: 100%; padding: 8px 0; border: 0; outline: 0; background: transparent; color: var(--ink); font: inherit; font-size: 12px; }
      .dashboard-search-input::placeholder { color: var(--muted); opacity: 0.86; }
      .dashboard-search-input::-webkit-search-cancel-button { display: none; }
      .dashboard-search-clear { flex: 0 0 auto; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--muted); cursor: pointer; font-size: 17px; line-height: 1; }
      .dashboard-search-clear:hover { background: var(--surface-muted); color: var(--ink); }
      .dashboard-search-results { position: absolute; z-index: 16; top: calc(100% + 8px); left: 0; width: max(100%, 280px); max-height: min(420px, calc(100vh - 100px)); overflow: auto; display: grid; gap: 3px; padding: 6px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); box-shadow: var(--shadow-float); backdrop-filter: blur(18px); }
      .dashboard-search-result { display: grid; gap: 3px; width: 100%; padding: 9px 10px; border: 1px solid transparent; border-radius: 9px; background: transparent; color: var(--ink); cursor: pointer; text-align: left; }
      .dashboard-search-result:hover, .dashboard-search-result:focus-visible, .dashboard-search-result.focused { border-color: var(--line); background: var(--surface-muted); outline: none; }
      .dashboard-search-result-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 650; }
      .dashboard-search-result-meta { overflow: hidden; color: var(--muted); font: 10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .dashboard-search-empty { padding: 10px; color: var(--muted); font-size: 12px; }
      .settings-menu, .health-menu { position: relative; }
      .settings-button, .health-button {
        position: relative;
        min-width: 38px;
        height: 38px;
        padding: 0 11px;
        border-radius: 7px;
        border: 0;
        background: var(--surface);
        color: var(--muted);
        cursor: pointer;
        box-shadow: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
      }
      .settings-button {
        width: 38px;
        padding: 0;
        color: var(--ink);
        background: transparent;
      }
      .settings-button.open, .health-button.open { box-shadow: none; }
      .settings-icon { width: 16px; height: 16px; }
      .settings-dropdown, .health-dropdown {
        position: absolute;
        right: 0;
        top: calc(100% + 10px);
        border: 1px solid var(--line);
        background: var(--panel);
        box-shadow: var(--shadow-float);
        backdrop-filter: blur(18px);
        z-index: 20;
      }
      .settings-dropdown {
        position: relative;
        inset: auto;
        max-height: var(--radix-dropdown-menu-content-available-height);
        overflow: auto;
        width: min(320px, calc(100vw - 40px));
        padding: 14px;
        border-radius: 18px;
        display: grid;
        gap: 14px;
      }
      .settings-dropdown-head {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        gap: 12px;
      }
      .settings-field {
        display: grid;
        gap: 10px;
        padding: 14px;
        border-radius: 16px;
        border: 1px solid rgba(148,163,184,0.16);
        background: linear-gradient(180deg, rgba(255,255,255,0.05), rgba(255,255,255,0.02));
      }
      .settings-label {
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--muted);
      }
      .settings-link { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; cursor: pointer; text-align: left; }
      .settings-dropdown .settings-link { border: 0; border-radius: 7px; }
      .settings-dropdown [data-highlighted]:not(.active) { background: color-mix(in srgb, var(--ink) 12%, transparent); color: var(--ink); }
      .settings-dropdown [data-disabled] { cursor: default; color: var(--muted); }
      .settings-link:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .settings-demo-toggle.selected { border-color: rgba(0,255,102,0.28); background: rgba(0,255,102,0.08); }
      .settings-demo-toggle strong { font-size: 11px; font-weight: 700; }
      .settings-shortcut { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; margin-left: 5px; padding: 3px 5px; border: 1px solid var(--line); border-bottom-color: var(--line-strong); border-radius: 5px; color: var(--muted); font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .overlays-menu { position: relative; }
      .overlays-button { min-height: 38px; display: inline-flex; align-items: center; gap: 8px; padding: 0 13px; border: 0; border-radius: 8px; background: var(--surface); color: var(--muted); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; transition: background 140ms ease, border-color 140ms ease; }
      .overlays-button:hover, .overlays-button.open { color: var(--ink); border-color: var(--line-strong); background: var(--surface-muted); }
      .overlays-live-dot { width: 6px; height: 6px; border-radius: 999px; background: #73ecb8; box-shadow: 0 0 10px #73ecb8; }
      .overlays-dropdown { position: absolute; top: calc(100% + 10px); right: 0; z-index: 24; width: min(280px, calc(100vw - 40px)); display: grid; gap: 4px; padding: 6px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); box-shadow: var(--shadow-float); backdrop-filter: blur(18px); }
      .overlays-dropdown-head, .overlay-section-head, .overlay-queue-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
      .overlays-dropdown-head { padding-bottom: 2px; }
      .overlay-launcher-item { display: grid; gap: 6px; padding: 10px 11px; border: 1px solid transparent; border-radius: 5px; background: transparent; transition: background 140ms ease; }
      .overlay-launcher-link { color: var(--ink); text-decoration: none; cursor: pointer; }
      .overlay-launcher-link:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .overlay-launcher-copy { display: grid; gap: 5px; }
      .overlay-launcher-copy strong { font-size: 13px; }
      .overlay-launcher-copy span, .overlays-dropdown-foot { color: var(--muted); font-size: 11px; line-height: 1.45; }
      .overlay-launcher-actions { display: flex; align-items: center; gap: 8px; }
      .overlay-launcher-actions .settings-link { flex: 1; }
      .overlay-text-button { border: 0; padding: 8px 5px; background: transparent; color: var(--muted); font: inherit; font-size: 11px; cursor: pointer; }
      .overlay-text-button:hover { color: var(--ink); }
      .overlays-dropdown-foot { padding: 0 2px; }
      .overlay-page { flex: 1; min-height: 0; overflow: auto; display: grid; align-content: start; gap: 18px; padding: 6px 2px 24px; }
      .overlay-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; padding: 14px 2px 4px; }
      .overlay-head h1 { margin: 4px 0 7px; font-size: 38px; }
      .overlay-head p { max-width: 560px; font-size: 14px; line-height: 1.5; }
      .overlay-primary-action { flex: 0 0 auto; }
      .overlay-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
      .overlay-metric { min-height: 96px; display: grid; align-content: space-between; gap: 10px; padding: 15px 17px; border: 1px solid var(--line); border-radius: 16px; background: var(--surface); }
      .overlay-metric span { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
      .overlay-metric strong { font-size: 29px; letter-spacing: -0.04em; }
      .overlay-metric.tone-warm strong { color: #f2cf8a; }
      .overlay-metric.tone-alert strong { color: #fca5a5; }
      .overlay-metric.tone-quiet strong { color: var(--ink); }
      .overlay-enroll { display: grid; gap: 13px; padding: 17px; border-radius: 18px; }
      .overlay-section-head h2, .overlay-queue-head h2 { margin: 5px 0 0; font-size: 19px; letter-spacing: -0.02em; }
      .overlay-search { width: 100%; min-height: 40px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; }
      .overlay-guidance { width: 100%; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; line-height: 1.5; }
      .overlay-form-actions { display: flex; align-items: center; gap: 12px; }
      .overlay-inline-error { color: #fca5a5; font-size: 12px; }
      .overlay-candidate-list { display: grid; gap: 6px; max-height: 260px; overflow: auto; }
      .overlay-candidate { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 10px; border: 1px solid rgba(148,163,184,0.12); border-radius: 10px; background: rgba(255,255,255,0.025); }
      .overlay-candidate-copy { min-width: 0; display: grid; gap: 3px; }
      .overlay-candidate-copy strong { overflow: hidden; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
      .overlay-candidate-copy span { overflow: hidden; color: var(--muted); font: 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .overlay-small-button { flex: 0 0 auto; padding: 7px 9px; border: 0; border-radius: 8px; background: var(--surface); color: var(--ink); font: inherit; font-size: 11px; cursor: pointer; }
      .overlay-small-button:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .overlay-small-button:disabled { opacity: 0.52; cursor: not-allowed; }
      .overlay-record-list { display: grid; gap: 10px; }
      .overlay-record { display: flex; align-items: center; justify-content: space-between; gap: 18px; padding: 16px 17px; border-radius: 16px; }
      .overlay-record.is-due { border-color: rgba(242,207,138,0.32); }
      .overlay-record.is-overdue { border-color: rgba(252,165,165,0.38); background: linear-gradient(100deg, rgba(127,29,29,0.15), var(--card)); }
      .overlay-record-main { min-width: 0; display: grid; gap: 8px; }
      .overlay-record-title-row { display: flex; align-items: center; gap: 9px; min-width: 0; }
      .overlay-person-link { min-width: 0; overflow: hidden; padding: 0; border: 0; background: transparent; color: var(--ink); font: inherit; font-size: 17px; font-weight: 700; letter-spacing: -0.02em; text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
      .overlay-person-link:hover { text-decoration: underline; text-underline-offset: 3px; }
      .overlay-priority { display: inline-flex; align-items: center; min-height: 23px; padding: 3px 7px; border: 1px solid var(--line); border-radius: 7px; color: var(--muted); font: 800 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .overlay-priority.priority-1 { color: #fca5a5; border-color: rgba(252,165,165,0.38); background: rgba(127,29,29,0.18); }
      .overlay-priority.priority-2 { color: #f2cf8a; border-color: rgba(242,207,138,0.32); background: rgba(146,96,24,0.12); }
      .overlay-record-meta { display: flex; flex-wrap: wrap; gap: 8px 13px; color: var(--muted); font-size: 11px; }
      .overlay-record-meta > span:not(:first-child)::before { content: "·"; margin-right: 13px; color: var(--line-strong); }
      .overlay-due.due { color: #f2cf8a; font-weight: 700; }
      .overlay-due.overdue { color: #fca5a5; font-weight: 700; }
      .overlay-record-summary { max-width: 740px; overflow: hidden; color: var(--muted); font-size: 12px; line-height: 1.45; text-overflow: ellipsis; white-space: nowrap; }
      .comprehension-page .overlay-record-summary { max-width: 920px; overflow: visible; text-overflow: clip; white-space: pre-wrap; }
      .deal-record { align-items: flex-start; }
      .deal-record .overlay-record-main { width: 100%; }
      .deal-record .overlay-record-title-row { flex-wrap: wrap; }
      .deal-page-link { white-space: normal; overflow-wrap: anywhere; }
      .deal-record-summary { max-width: 920px; white-space: pre-wrap; overflow: visible; text-overflow: clip; }
      .deals-page .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
      .deals-page { width: 100%; max-width: 1080px; margin: 0 auto; gap: 10px; padding: 0 4px 20px; }
      .deals-page.deals-page-kanban { max-width: none; }
      .deals-page-kanban > :not(.deal-view-panel),
      .deals-page-kanban .deal-view-panel > :not([role="tabpanel"]) { width: 100%; max-width: 1072px; margin-left: auto; margin-right: auto; }
      .deals-page .overlay-head { align-items: flex-start; padding: 10px 0 0; }
      .deals-page .deal-export { display: grid; justify-items: end; gap: 6px; }
      .deals-page .deal-view-toolbar { display: flex; align-items: center; gap: 12px; }
      .deals-page .deal-result-count { flex: 0 0 8ch; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .deals-page .deal-view-toolbar > .deal-layout-controls { margin-left: auto; flex-shrink: 0; }
      .deals-page .deal-view-tabs { display: inline-flex; gap: 3px; border: 0; background: var(--surface); padding: 4px; border-radius: 9px; }
      .deals-page .deal-view-tab { border: 0; border-radius: 6px; padding: 6px 10px; background: transparent; color: var(--muted); font: inherit; font-size: 13px; cursor: pointer; }
      .deals-page .deal-view-tab[aria-selected="true"], .deals-page .deal-view-tab[aria-pressed="true"] { background: var(--card); color: var(--ink); box-shadow: 0 1px 3px rgba(0,0,0,0.16); }
      .deals-page .deal-view-panel { display: grid; gap: 10px; outline: none; min-width: 0; max-width: 100%; }
      .deals-page .deal-view-panel > [role="tabpanel"] { min-width: 0; max-width: 100%; }
      .deals-page .deal-introduction-row { margin: 0; padding: 22px; background: var(--card); }
      .deals-page .deal-introduction-row p { margin: 0; }
      .deals-page .deal-export-error { margin: 0; color: var(--danger, #ff8e8e); font-size: 13px; }
      .deals-page .deal-list-skeleton { display: grid; gap: 16px; }
      .deals-page .deal-list-skeleton > div { min-height: 180px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
      .deals-page .overlay-head h1 { font-size: 30px; line-height: 1.2; letter-spacing: -0.03em; }
      .deals-page .overlay-metric { min-height: 88px; border-radius: 8px; background: var(--card); }
      .deals-page .overlay-record-list { gap: 16px; }
      .deals-page .deal-record.card { padding: 22px; border-radius: 8px; box-shadow: none; }
      .deals-page .deal-record p { margin: 0; }
      .deals-page .overlay-record-meta, .deals-page .meta { font-size: 12px; line-height: 1.5; }
      .deals-page .deal-teaser-head strong { font-size: 14px; font-weight: 600; }
      .deals-page .deal-record-main, .deals-page .overlay-record-main { gap: 10px; }
      .deals-page .deal-record-summary { max-width: 920px; white-space: pre-wrap; overflow-wrap: anywhere; overflow: visible; font-size: 13px; line-height: 1.55; }
      .deals-page .deal-layout-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .deals-page .deal-layout-tab { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 32px; padding: 0; }
      .deals-page .deal-kanban { display: flex; align-items: flex-start; gap: 14px; overflow-x: auto; overscroll-behavior-x: contain; width: 100%; max-width: 100%; padding-bottom: 16px; scroll-snap-type: x proximity; }
      .deals-page .deal-kanban-column { flex: 0 0 290px; min-width: 0; border: 1px solid var(--line); border-radius: 12px; background: rgba(255,255,255,0.015); padding: 12px; scroll-snap-align: start; }
      .deals-page .deal-kanban-column-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 2px 2px 12px; }
      .deals-page .deal-kanban-column-head h2 { margin: 0; font-size: 13px; font-weight: 600; }
      .deals-page .deal-kanban-cards { display: grid; gap: 10px; }
      .deals-page .deal-kanban-card { display: grid; gap: 10px; min-width: 0; padding: 14px; border: 1px solid var(--line); border-radius: 9px; background: var(--panel); }
      .deals-page .deal-kanban-title { white-space: normal; overflow-wrap: anywhere; line-height: 1.4; font-size: 14px; }
      .deals-page .deal-kanban-summary { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.55; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; overflow-wrap: anywhere; }
      .deals-page .deal-kanban-types { display: flex; flex-wrap: wrap; gap: 5px; }
      .deals-page .deal-kanban-waiting { margin: 0; color: var(--muted); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
      .deals-page .deal-kanban { align-items: stretch; max-height: max(340px, calc(100dvh - 210px)); min-height: 320px; padding: 3px 3px 16px; }
      .deals-page .deal-kanban-column { display: flex; flex-direction: column; min-height: 300px; transition: border-color 140ms ease, background 140ms ease; }
      .deals-page .deal-kanban-cards { display: flex; flex-direction: column; overflow-y: auto; min-height: 0; padding: 2px; scrollbar-width: thin; }
      .deals-page .deal-kanban-card { position: relative; flex: none; transition: opacity 140ms ease, box-shadow 140ms ease; }
      .deals-page .deal-kanban-card-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .deals-page .deal-kanban-card-footer > .deal-kanban-card-actions { margin-left: auto; }
      .deals-page .deal-kanban-card-head { display: flex; gap: 8px; align-items: flex-start; }
      .deals-page .deal-kanban-card-head .deal-kanban-title { flex: 1; min-width: 0; }
      .deals-page .deal-drag-handle { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 28px; height: 28px; margin: 0; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: grab; touch-action: none; }
      .deals-page .deal-drag-handle:hover { color: var(--ink); background: rgba(255,255,255,0.08); }
      .deals-page .deal-drag-handle:active { cursor: grabbing; }
      .deals-page .deal-drag-handle:disabled { cursor: wait; opacity: 0.35; }
      .deals-page .deal-kanban-card.is-dragging { opacity: 0.28; border-style: dashed; }
      .deals-page .deal-kanban-card.is-saving { border-color: var(--line-strong); }
      .deals-page .deal-kanban-column.is-drop-target { border-color: var(--accent-strong); background: rgba(255,255,255,0.065); box-shadow: inset 0 0 0 1px var(--accent-strong); }
      .deals-page .deal-drop-preview { flex: none; border: 1px dashed var(--accent-strong); border-radius: 9px; padding: 16px 12px; color: var(--ink); font-size: 12px; background: rgba(255,255,255,0.04); }
      .deals-page .deal-empty-column { padding: 28px 12px; border: 1px dashed var(--line); border-radius: 9px; color: var(--muted); font-size: 12px; text-align: center; }
      .deals-page .deal-drag-hint { margin: 0 0 8px; color: var(--muted); font-size: 11px; }
      .deals-page .deal-card-saving { font-size: 11px; color: var(--muted); }
      .deal-drag-overlay { width: 100%; pointer-events: none; }
      .deal-drag-overlay .deal-kanban-card { transform: rotate(1deg); border-color: var(--accent-strong); box-shadow: 0 20px 55px rgba(0,0,0,0.55), 0 2px 8px rgba(0,0,0,0.3); background: var(--bg, #18181b); }
      .deals-page .deal-stage-feedback { display: flex; align-items: center; justify-content: space-between; gap: 12px; border: 1px solid var(--line-strong); border-radius: 9px; padding: 10px 12px; font-size: 12px; background: var(--panel); }
      .deals-page .deal-stage-feedback.is-error { border-color: #aa5f5f; }
      .deals-page .deal-stage-feedback button { display: inline-flex; padding: 3px; border: 0; background: transparent; color: var(--muted); cursor: pointer; }
      @media (prefers-reduced-motion: reduce) { .deals-page .deal-kanban-card, .deals-page .deal-kanban-column { transition: none; } .deal-drag-overlay .deal-kanban-card { transform: none; } }
      @media (max-width: 600px) { .deals-page .deal-kanban-column { flex-basis: min(290px, 85vw); } .deals-page .deal-layout-controls { gap: 8px; } }
      .deals-page .deal-status-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .deals-page .deal-status-actions .graph-button { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
      .deals-page .deal-kanban-card .deal-status-actions { margin-top: 10px; }
      .deals-page .introduction-kanban-parent, .deals-page .introduction-kanban-parties { margin: 0; overflow-wrap: anywhere; line-height: 1.5; }
      .deals-page .introduction-kanban-card .deal-reference-link { font-size: inherit; line-height: inherit; text-align: left; }
      .deals-page .introduction-kanban-card .deal-arrangement-pill { justify-self: start; max-width: 100%; }
      .deals-page .introduction-kanban-card .deal-stage-badge { justify-self: start; }
      .deals-page .deal-filters { display: flex; gap: 12px; align-items: center; min-width: 0; }
      .deals-page .deal-filter-controls { display: flex; flex: 1 1 0; min-width: 0; align-items: center; gap: 8px; overflow-x: auto; scrollbar-width: none; }
      .deals-page .deal-filter-controls::-webkit-scrollbar { display: none; }
      .deals-page .deal-filter-controls > * { flex-shrink: 0; white-space: nowrap; }
      .deals-page .deal-selection-toggle { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 28px; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
      .deals-page .deal-selection-toggle[aria-checked="true"] { color: var(--ink); background: var(--surface-muted); }
      .deals-page .deal-record.is-selected { border-color: var(--ink); }
      .deals-page .deal-selection-controls { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
      .deals-page .deal-compact-search { display: inline-flex; align-items: center; flex: 0 0 36px; width: 36px; overflow: hidden; border-radius: 8px; background: var(--surface); transition: flex-basis 220ms ease, width 220ms ease; }
      .deals-page .deal-compact-search.is-expanded { flex-basis: 186px; width: 186px; }
      .deals-page .deal-compact-search > button { flex: 0 0 36px; width: 36px; }
      .deals-page .deal-compact-search:not(.is-expanded) .deal-search-input { visibility: hidden; }
      @media (prefers-reduced-motion: reduce) { .deals-page .deal-compact-search { transition: none; } }
      .deals-page .deal-search-input { flex: 0 0 150px; width: 150px; min-width: 0; padding: 8px 8px 8px 0; border: 0; background: transparent; color: var(--ink); font: inherit; font-size: 12px; outline: none; }
      .deals-page .graph-button.deal-download-button { margin-left: auto; flex-shrink: 0; background: var(--ink); color: var(--bg); font-weight: 600; min-height: 36px; }
      .deals-page .graph-button.deal-download-button:hover:not(:disabled) { background: var(--ink); color: var(--bg); opacity: 0.85; }
      .deals-page .deal-filter-controls > .deal-filter-field { display: grid; gap: 5px; color: var(--muted); font-size: 11px; }
      .deals-page .deal-filters .shadcn-select-trigger { min-height: 38px; max-width: 230px; padding: 8px 10px; border: 0; border-radius: 8px; color: var(--ink); background: var(--surface); font: inherit; font-size: 12px; }
      .deals-page .deal-progress-meta, .deals-page .deal-stage-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
      .deals-page .deal-introductions { border-top: 1px solid var(--line); margin-top: 4px; padding-top: 12px; }
      .deals-page .deal-introductions > summary { cursor: pointer; padding: 4px 0; color: var(--ink); font-size: 14px; font-weight: 600; }
      .deals-page .deal-introduction-list { display: grid; gap: 10px; margin-top: 12px; }
      .deals-page .deal-introduction { display: grid; gap: 10px; padding: 16px; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; font-size: 13px; line-height: 1.55; }
      .deals-page .deal-introduction-options { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .deals-page .deal-arrangement-pill { width: auto; min-height: 28px; box-shadow: none; display: inline-flex; align-items: center; gap: 5px; padding: 5px 9px; border: 0; border-radius: 999px; background: transparent; color: var(--muted); font: inherit; font-size: 11px; line-height: 16px; cursor: pointer; }
      .deals-page .deal-arrangement-pill:not([data-arrangement-status="none"]) { border-color: var(--line-strong); background: var(--surface-muted); color: var(--ink); }
      .deals-page .deal-arrangement-pill:hover:not(:disabled) { background: var(--surface); color: var(--ink); }
      .deals-page .deal-arrangement-pill:disabled { cursor: default; opacity: 0.55; }
      .deals-page .deal-introduction-heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px 14px; }
      .deals-page .deal-reference-link { padding: 0; border: 0; background: transparent; color: var(--ink); font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
      .deals-page .deal-reference-link:hover { text-decoration: underline; text-underline-offset: 3px; }
      .deals-page .deal-introduction-title { font-size: 15px; font-weight: 600; }
      .deals-page .deal-next-actions { display: grid; gap: 8px; padding-top: 8px; }
      .deals-page .deal-next-actions h4 { margin: 0; color: var(--muted); font-size: 12px; font-weight: 600; }
      .deals-page .deal-next-actions ul { display: grid; gap: 12px; list-style: none; margin: 0; padding: 0; }
      .deals-page .deal-next-actions li { display: grid; gap: 4px; padding-left: 12px; border-left: 2px solid var(--line-strong); font-size: 13px; line-height: 1.5; }
      .deals-page .deal-action-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--muted); font-size: 12px; }
      .deals-page .deal-action-meta .deal-reference-link { color: inherit; }
      .deals-page .deal-teaser { display: grid; gap: 12px; border-top: 1px solid var(--line); padding-top: 14px; margin-top: 4px; }
      .deals-page .deal-teaser-head { display: flex; align-items: center; justify-content: space-between; gap: 10px 16px; flex-wrap: wrap; }
      .deals-page .deal-teaser-actions, .deals-page .deal-ask-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .deals-page .deal-teaser-summary { max-width: 920px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.55; user-select: text; }
      .deals-page .deal-ask { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 8px 16px; padding: 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
      .deals-page .deal-ask-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.55; user-select: text; }
      .deals-page .deal-ask > .meta { grid-column: 1 / -1; }
      .deals-page .deal-teaser .graph-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 6px 10px; margin: 0; font-size: 12px; line-height: 18px; border-radius: 8px; white-space: nowrap; }
      .deals-page .deal-teaser-editor { display: grid; gap: 18px; padding: 0; border: 0; }
      .deals-page .deal-editor-label { display: grid; gap: 8px; font-size: 13px; line-height: 1.5; }
      .deals-page .deal-editor-input { display: block; width: 100%; line-height: 1.55; box-sizing: border-box; }
      .deals-page .deal-teaser-editor [role="alert"] { display: grid; gap: 8px; }
      .deal-modal-backdrop { position: fixed; inset: 0; z-index: 100; background: rgba(0,0,0,0.62); backdrop-filter: blur(3px); animation: deal-modal-fade 160ms ease; }
      .deal-modal { position: fixed; z-index: 101; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(560px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); overflow: auto; display: grid; gap: 20px; padding: 24px; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--panel); color: var(--ink); box-shadow: 0 24px 72px rgba(0,0,0,0.35); animation: deal-modal-enter 160ms ease; }
      .deal-modal-head { display: grid; gap: 8px; padding-right: 28px; }
      .deal-modal-head h2 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; }
      .deal-modal-head p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.55; }
      .deal-modal .deal-teaser-editor { display: grid; gap: 18px; padding: 0; border: 0; }
      .deal-modal .deal-editor-label { display: grid; gap: 8px; font-size: 13px; font-weight: 500; }
      .deal-modal .deal-editor-input { width: 100%; min-height: 128px; padding: 11px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; line-height: 1.6; }
      .deal-modal-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
      .deal-modal .graph-button { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; padding: 8px 14px; border-radius: 6px; box-shadow: none; font: inherit; font-size: 13px; font-weight: 500; }
      .deal-modal .graph-button.destructive { background: #b91c1c; border-color: #b91c1c; color: #fff; }
      .deal-modal .graph-button.destructive:hover { background: #991b1b; }
      .deal-modal-close { position: absolute; right: 14px; top: 14px; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--muted); cursor: pointer; font-size: 20px; }
      .deal-modal-close:hover { background: var(--surface-muted); color: var(--ink); }
      .deal-modal-error { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid rgba(252,165,165,0.3); border-radius: 6px; background: rgba(127,29,29,0.12); color: #fca5a5; font-size: 13px; line-height: 1.5; }
      @keyframes deal-modal-fade { from { opacity: 0; } to { opacity: 1; } }
      @keyframes deal-modal-enter { from { opacity: 0; transform: translate(-50%, -48%) scale(0.98); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
      @media (prefers-reduced-motion: reduce) { .deal-modal, .deal-modal-backdrop { animation: none; } }
      @media (max-width: 760px) {
        .deals-page .deal-record.card { padding: 14px; }
        .deals-page .deal-ask { grid-template-columns: minmax(0, 1fr); }
        .deals-page .deal-ask-actions { justify-content: flex-start; }
        .deals-page .deal-teaser-head { align-items: flex-start; }
      }
      .deal-involvement { display: inline-flex; padding: 4px 8px; border: 1px solid var(--line); border-radius: 7px; color: var(--muted); font-size: 11px; }
      .deal-involvement.involvement-active { color: var(--accent-strong); }
      .overlay-record-actions { flex: 0 0 auto; display: flex; align-items: center; justify-content: flex-end; gap: 7px; flex-wrap: wrap; }
      .overlay-action-primary { color: var(--bg); border-color: var(--ink); background: var(--ink); font-weight: 700; }
      .overlay-action-primary:hover { background: #d4d4d8; }
      .overlay-priority-picker { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
      .overlay-priority-picker button { min-height: 26px; padding: 0 5px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer; }
      .overlay-priority-picker button:hover, .overlay-priority-picker button.selected { background: var(--surface-muted); color: var(--ink); }
      .overlay-priority-picker button:disabled { opacity: 0.5; cursor: wait; }
      .overlay-empty { display: flex; align-items: center; gap: 16px; padding: 18px; }
      .overlay-empty-mark { width: 38px; height: 38px; flex: 0 0 auto; display: grid; place-items: center; border: 1px solid rgba(115,236,184,0.28); border-radius: 12px; background: rgba(115,236,184,0.08); color: #73ecb8; font-size: 20px; }
      .overlay-empty h2 { margin: 0 0 6px; font-size: 16px; }
      .overlay-empty p { max-width: 680px; font-size: 12px; line-height: 1.5; }
      .overlay-empty .graph-button { margin-left: auto; flex: 0 0 auto; }
      .overlay-error { max-width: 680px; margin: 8px auto 0; }
      .overlay-error h1 { margin: 6px 0; font-size: 28px; }
      .overlay-error p { margin-bottom: 14px; }
      .analytics-page { flex: 1; min-height: 0; overflow: auto; display: grid; align-content: start; gap: 18px; padding: 6px 2px 24px; }
      .analytics-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; padding: 14px 2px 4px; }
      .analytics-head h1 { margin: 3px 0 7px; font-size: 34px; }
      .eyebrow { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; }
      .retention-pill, .outcome { border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--muted); padding: 7px 10px; font-size: 11px; font-weight: 650; white-space: nowrap; }
      .analytics-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
      .metric-card { min-height: 118px; display: grid; align-content: space-between; gap: 18px; padding: 17px; border: 1px solid var(--line); border-radius: 16px; background: var(--surface); }
      .metric-card strong { font-size: 32px; letter-spacing: -0.04em; }
      .metric-card strong.compact { font-size: 17px; letter-spacing: -0.01em; }
      .analytics-grid { display: grid; grid-template-columns: 1.5fr 1fr 1fr; gap: 12px; }
      .analytics-breakdown, .analytics-recent { padding: 17px; border-radius: 16px; }
      .analytics-breakdown h2, .analytics-recent h2 { margin: 0 0 14px; font-size: 15px; }
      .breakdown-row { display: grid; gap: 6px; margin-top: 11px; }
      .breakdown-row > div { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; }
      .breakdown-row span { overflow: hidden; color: var(--muted); text-overflow: ellipsis; white-space: nowrap; }
      .breakdown-row i { display: block; height: 3px; border-radius: 999px; background: var(--ink); opacity: 0.68; }
      .analytics-section-head, .analytics-event, .analytics-event > div { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .analytics-event { padding: 12px 0; border-top: 1px solid var(--line); }
      .analytics-event > div:first-child { min-width: 0; align-items: flex-start; flex-direction: column; gap: 4px; }
      .analytics-event strong { max-width: 100%; overflow: hidden; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
      .analytics-event-tail { flex: 0 0 auto; }
      .outcome { padding: 4px 7px; }
      .outcome-success { color: #86efac; border-color: rgba(134,239,172,0.24); }
      .outcome-denied, .outcome-error { color: #fca5a5; border-color: rgba(252,165,165,0.24); }
      .analytics-privacy { padding: 0 2px; font-size: 12px; line-height: 1.55; }
      .theme-toggle {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px;
        border-radius: 999px;
        border: 1px solid var(--line);
        background: rgba(255,255,255,0.03);
        width: fit-content;
      }
      .theme-toggle-button {
        border: 0;
        background: transparent;
        color: var(--muted);
        border-radius: 999px;
        padding: 8px 13px;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
      }
      .theme-toggle-button:hover {
        color: var(--ink);
      }
      .theme-toggle-button.active {
        background: var(--ink);
        color: var(--bg);
        box-shadow: 0 8px 18px rgba(15,23,42,0.14);
      }
      .health-button.severity-clear,
      .health-button.severity-low { color: var(--muted); border-color: var(--line); background: var(--surface); }
      .health-button.severity-medium { color: #8c6a2f; border-color: rgba(188,123,77,0.22); background: rgba(188,123,77,0.06); }
      .health-button.severity-high { color: var(--danger); border-color: rgba(164,69,69,0.24); background: rgba(164,69,69,0.06); }
      .health-icon { font-size: 14px; line-height: 1; opacity: 0.9; }
      .health-badge { min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: rgba(15,23,42,0.08); color: var(--ink); font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
      .health-button.severity-medium .health-badge { background: rgba(188,123,77,0.14); color: #7a5624; }
      .health-button.severity-high .health-badge { background: rgba(164,69,69,0.14); color: #913737; }
      .health-dropdown { width: min(380px, calc(100vw - 40px)); max-height: min(440px, 70vh); overflow: auto; padding: 14px; border-radius: 18px; }
      .health-dropdown-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 12px; }
      .health-dropdown-list { display: grid; gap: 10px; }
      .health-dropdown-item { padding: 12px 13px; border-radius: 14px; border: 1px solid rgba(148,163,184,0.16); background: var(--surface); }
      .health-dropdown-item.high { border-color: rgba(164,69,69,0.28); background: rgba(164,69,69,0.03); }
      .health-dropdown-item.medium { border-color: rgba(188,123,77,0.28); background: rgba(188,123,77,0.03); }
      .health-dropdown-copy { color: var(--ink); font-size: 13px; line-height: 1.45; margin-bottom: 6px; }
      .split { display: grid; gap: 20px; grid-template-columns: 1fr 1fr; }
      .split-gap { margin-top: 20px; }
      .card { background: var(--card); border: 1px solid var(--line); border-radius: 22px; padding: 20px; box-shadow: var(--shadow-soft); backdrop-filter: blur(10px); }
      .view-stage { flex: 1; min-height: 0; width: 100%; }
      .view-stage-list { display: flex; justify-content: center; }
      .view-tasks.preview-open .view-stage-list { justify-content: flex-start; }
      .view-stage-graph { display: block; }
      .hero-card { min-height: 0; height: 100%; display: flex; flex-direction: column; min-width: 0; border: 0; background: transparent; box-shadow: none; backdrop-filter: none; padding: 0; }
      .list-page-card { width: min(760px, 100%); max-width: 760px; margin: 0 auto; }
      .view-tasks.preview-open .list-page-card { width: 100%; max-width: none; margin: 0; }
      .list-scroll-region { flex: 1; min-height: 0; overflow: auto; padding-right: 4px; }
      .standalone-list-region { height: 100%; overflow: auto; padding-right: 4px; }
      .today { padding-block: clamp(10px, 4vh, 46px); }
      .today header, .today-section-heading, .today-row, .resource-error { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .today header, .today-section-heading { flex-wrap: wrap; }
      .today header span, .today small, .today p, .resource-error { color: var(--muted); font-size: 13px; }
      .today h1 { font-size: 32px; letter-spacing: -0.04em; margin: 0; }
      .today h2 { font-size: 17px; letter-spacing: -0.02em; margin: 0; }
      .today section { margin-top: 28px; }
      .today-section-heading { padding-bottom: 8px; border-bottom: 1px solid var(--line); margin-bottom: 4px; }
      .today button, .resource-error button { color: var(--ink); background: transparent; border: 0; border-radius: 7px; cursor: pointer; text-align: left; font: inherit; }
      .today-section-heading button, .resource-error button { font-size: 13px; padding: 7px 9px; }
      .today-row { width: 100%; padding: 11px 8px; line-height: 1.5; flex-wrap: wrap; }
      .today-row strong { font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
      .today-row small { overflow-wrap: anywhere; }
      .today-row small[data-urgent="true"] { color: #fca5a5; }
      .theme-light .today-row small[data-urgent="true"] { color: #982526; }
      @media (max-width: 640px) {
        html:not(.bigbrain-desktop) .topline-brand { display: none; }
        .view-nav-header { width: 100%; justify-content: space-between; gap: 4px; }
        .view-nav-header .view-chip, .view-nav-header .overlays-button { padding: 8px 7px; font-size: 12px; min-height: 36px; gap: 4px; }
        .topline .dashboard-search { flex: 1; min-width: 80px; }
        .today-row { gap: 4px; }
      }
      .today button:is(:hover,:focus-visible), .resource-error button:is(:hover,:focus-visible) { background: var(--surface-muted); }
      .resource-skeleton { display: grid; gap: 14px; padding: 14px 8px; }
      .resource-skeleton i { display: block; background: var(--surface-muted); height: 16px; width: 70%; border-radius: 6px; }
      .resource-skeleton i:nth-child(2) { width: 45%; }
      .resource-skeleton i:nth-child(3) { width: 55%; }
      @media (max-width: 980px) { .view-chip-kbd { display: none; } .view-nav-header { flex-wrap: wrap; } }
      .loading-card { min-height: 180px; display: grid; gap: 10px; align-content: center; }
      .fallback-main { padding: 24px; display: grid; place-items: center; background: var(--bg); }
      .fallback-main .loading-card { width: min(620px, calc(100vw - 48px)); }
      .splash-main { position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center; background: var(--bg); color: var(--ink); transition: opacity 420ms ease 120ms; }
      .splash-main.is-leaving { opacity: 0; pointer-events: none; }
      .splash-stage {
        width: min(620px, calc(100vw - 48px));
        display: grid;
        justify-items: center;
        gap: 18px;
        padding: 24px;
        transition: opacity 380ms ease, transform 520ms cubic-bezier(.3,0,.2,1);
      }
      .splash-main.is-leaving .splash-stage { opacity: 0; transform: scale(1.18); }
      .splash-graph { position: relative; width: min(560px, 100%); aspect-ratio: 560 / 430; margin-bottom: -10px; }
      .splash-graph canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
      .splash-icon {
        position: absolute;
        left: 50%;
        top: 50%;
        width: 14.2857%;
        aspect-ratio: 1;
        border-radius: 23.75%;
        translate: -50% -50%;
        box-shadow: 0 0 0 1px rgba(255,255,255,0.14), 0 14px 36px rgba(0,0,0,0.4);
        animation: splash-icon 480ms ease both;
      }
      .splash-copy {
        display: grid;
        gap: 7px;
        text-align: center;
      }
      .splash-kicker {
        color: var(--ink);
        font-size: 15px;
        font-weight: 700;
      }
      .splash-status {
        color: var(--muted);
        font-size: 13px;
      }
      .splash-progress {
        width: min(260px, 68vw);
        height: 3px;
        border-radius: 999px;
        overflow: hidden;
        background: rgba(255,255,255,0.08);
      }
      .splash-progress span {
        display: block;
        width: 42%;
        height: 100%;
        border-radius: inherit;
        background: rgba(255,255,255,0.86);
        animation: splash-progress 1.5s ease-in-out infinite;
      }
      @media (prefers-reduced-motion: reduce) {
        .splash-main, .splash-main * { animation: none !important; transition: none !important; }
        .splash-progress span { width: 100%; opacity: 0.4; }
      }
      .error-card { max-width: min(820px, 100%); }
      .error-actions { display: flex; align-items: center; gap: 10px; margin-top: 6px; }
      .error-actions .graph-button { flex: 0 0 auto; width: auto; height: 38px; min-height: 38px; padding: 0 12px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; box-sizing: border-box; white-space: nowrap; }
      .error-actions .graph-button svg { width: 18px; height: 18px; flex: 0 0 auto; }
      .error-details { margin: 0; max-height: 320px; overflow: auto; border-radius: 14px; border: 1px solid var(--line); background: var(--pre-bg); color: var(--pre-ink); padding: 14px 16px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
      .error-report-status { color: var(--muted); font-size: 12px; }
      .section-head { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 14px; }
      .section-subtle { font-size: 13px; margin-top: 2px; }
      .graph-footer { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-top: 14px; }
      .graph-stats { display: flex; align-items: center; flex-wrap: nowrap; gap: 10px; color: var(--muted); font-size: 12px; font-weight: 400; white-space: nowrap; }
      .graph-stat strong { color: var(--ink); font-weight: 500; }
      .graph-scope-menu-shell { position: relative; }
      .graph-scope-trigger { display: inline-flex; align-items: center; gap: 6px; max-width: min(220px, 20vw); min-height: 32px; padding: 6px 10px; white-space: nowrap; }
      .graph-scope-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .graph-filter-menu.graph-scope-menu { right: 0; left: auto; min-width: 220px; max-height: min(50vh, 360px); }
      .graph-scope-empty { padding: 9px 10px; color: var(--muted); font-size: 12px; }
      .graph-toolbar { display: flex; align-items: center; justify-content: flex-end; gap: 10px; flex-wrap: nowrap; margin-left: auto; }
      .graph-wrap { height: 520px; overflow: hidden; position: relative; border-radius: 18px; background: transparent; border: 1px solid rgba(148,163,184,0.18); }
      .graph-wrap-expanded { flex: 1; min-height: 0; height: auto; }
      .graph-canvas-stage { position: absolute; inset: 0; transition: opacity 260ms ease, transform 320ms cubic-bezier(.22,.61,.36,1), filter 260ms ease; }
      .graph-wrap-focused { display: block; border: 0; border-radius: 0; }
      .graph-focus-banner { position: relative; z-index: 4; display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; flex: 0 0 auto; gap: 10px 14px; width: 100%; max-width: none; box-sizing: border-box; margin: 0 0 10px; padding: 10px 12px; border: 1px solid rgba(148,163,184,0.22); border-radius: 14px; background: rgba(12,12,14,0.92); box-shadow: 0 18px 42px rgba(0,0,0,0.24), inset 0 1px 0 rgba(255,255,255,0.04); backdrop-filter: blur(18px); }
      .graph-focus-copy { min-width: 0; display: grid; gap: 2px; }
      .graph-focus-copy span { color: var(--muted); font-size: 9px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; }
      .graph-focus-copy strong { overflow: hidden; color: var(--ink); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
      .graph-focus-copy small { overflow: hidden; color: var(--muted); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
      .graph-focus-close { flex: 0 0 auto; border: 1px solid rgba(148,163,184,0.24); border-radius: 999px; padding: 6px 9px; background: rgba(255,255,255,0.05); color: var(--ink); cursor: pointer; font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .graph-focus-close:hover { border-color: var(--accent); color: var(--accent); }
      .graph-focus-mode-toggle { display: inline-flex; align-items: center; gap: 3px; padding: 3px; border: 1px solid rgba(148,163,184,0.22); border-radius: 999px; background: rgba(255,255,255,0.04); }
      .graph-focus-mode-button { border: 0; border-radius: 999px; padding: 6px 8px; background: transparent; color: var(--muted); cursor: pointer; font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .graph-focus-mode-button:hover, .graph-focus-mode-button.active { background: rgba(255,255,255,0.12); color: var(--ink); }
      .graph-focus-mode-button kbd { margin-left: 4px; color: var(--muted); font: inherit; }
      .focused-view-stage { position: absolute; inset: 0; overflow: hidden; }
      .graph-wrap-focused .focused-view-stage { position: absolute; inset: 0; width: 100%; height: 100%; min-height: 0; overflow: hidden; }
      .focused-view { box-sizing: border-box; height: 100%; min-height: 0; padding: 18px; overflow: hidden; background: radial-gradient(circle at 50% 0%, rgba(255,255,255,0.035), transparent 38%); }
      .focused-view-empty { display: grid; place-items: center; height: 100%; color: var(--muted); font-size: 13px; text-align: center; }
      .focused-network-view { display: flex; flex-direction: column; padding: 0; }
      .focused-network-scroll { flex: 1; min-height: 0; overflow: auto; border: 0; border-radius: 0; background: transparent; }
      .focused-network-svg { display: block; max-width: none; }
      .focused-network-hop { font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.04em; }
      .focused-network-branch { font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .08em; text-transform: uppercase; }
      .focused-network-edge { fill: none; stroke: rgba(212,212,216,0.34); stroke-width: 1.4; vector-effect: non-scaling-stroke; }
      .focused-network-edge.historical { stroke: rgba(255,255,255,0.7); stroke-dasharray: 4 5; }
      .focused-network-edge.removed { stroke: rgba(252,165,165,0.72); }
      .focused-network-node { cursor: pointer; outline: none; }
      .focused-network-node.collapsed circle:first-child { stroke-dasharray: 3 3; }
      .focused-network-node.collapsed .focused-network-title { fill: var(--muted); }
      .focused-network-node:hover circle:first-child, .focused-network-node:focus-visible circle:first-child { stroke: var(--accent); }
      .focused-network-title { font: 650 11px/1 ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif; pointer-events: none; }
      .focused-network-meta { font: 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; pointer-events: none; }
      .focused-timeline-view { display: flex; flex-direction: column; }
      .focused-timeline-list { flex: 1; min-height: 0; width: min(920px, 100%); margin: 0 auto; padding: 4px 10px 18px 4px; overflow: auto; }
      .focused-timeline-entry { position: relative; display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 14px; min-height: 92px; }
      .focused-timeline-entry:not(:last-child)::before { content: ""; position: absolute; top: 14px; bottom: -14px; left: 7px; width: 1px; background: rgba(148,163,184,0.24); }
      .focused-timeline-marker { position: relative; z-index: 1; width: 15px; height: 15px; margin-top: 3px; border: 3px solid var(--bg); border-radius: 999px; background: var(--ink); box-shadow: 0 0 0 1px rgba(148,163,184,0.48); }
      .focused-timeline-entry-body { min-width: 0; padding: 0 0 22px; }
      .focused-timeline-entry-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 7px; color: var(--muted); font: 10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .focused-timeline-source { padding: 3px 7px; border: 1px solid rgba(148,163,184,0.2); border-radius: 999px; background: rgba(255,255,255,0.04); }
      .focused-timeline-page { display: grid; gap: 3px; width: 100%; padding: 0; border: 0; background: transparent; color: var(--ink); text-align: left; cursor: pointer; }
      .focused-timeline-page:hover strong, .focused-timeline-page:focus-visible strong { color: var(--accent); }
      .focused-timeline-page strong, .focused-timeline-page-label { font-size: 14px; font-weight: 700; }
      .focused-timeline-page span { color: var(--muted); font: 10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
      .focused-timeline-entry p { margin: 8px 0 0; color: var(--ink); font-size: 13px; line-height: 1.55; }
      .focused-timeline-source-message { margin-top: 8px; padding: 8px 10px; border-left: 2px solid rgba(148,163,184,0.38); color: var(--muted); font-size: 12px; line-height: 1.45; }
      .graph-arc-hover-grow { stroke-dasharray: 1 1 !important; animation: graph-arc-hover-grow 620ms cubic-bezier(.22,.61,.36,1) both !important; }
      .graph-arc-hover-shoot { stroke-dasharray: .16 .84 !important; animation: graph-arc-hover-shoot 620ms cubic-bezier(.22,.61,.36,1) both !important; }
      @keyframes graph-arc-hover-grow { from { stroke-dashoffset: 1; opacity: .16; } to { stroke-dashoffset: 0; opacity: 1; } }
      @keyframes graph-arc-hover-shoot { from { stroke-dashoffset: 1; opacity: .2; } to { stroke-dashoffset: -1; opacity: 1; } }
      @media (prefers-reduced-motion: reduce) { .graph-arc-hover-grow, .graph-arc-hover-shoot { animation: none !important; stroke-dasharray: none; stroke-dashoffset: 0; } }
      .graph-canvas-shell { position: relative; z-index: 2; height: 100%; width: 100%; }
      .force-graph-canvas-initial-fade { opacity: 0; transition: opacity 620ms ease-out; will-change: opacity; }
      .force-graph-canvas-initial-fade-visible { opacity: 1; }
      @media (prefers-reduced-motion: reduce) { .force-graph-canvas-initial-fade { opacity: 1; transition: none; } }
      .graph-svg { display: block; width: 100%; height: 100%; cursor: grab; }
      .graph-svg:active { cursor: grabbing; }
      .graph-node-screen-scale { transform-box: fill-box; transform-origin: center; transform: scale(var(--graph-node-scale, 1)); }
      .graph-flow-sibling-hidden { display: none !important; }
      .graph-flow-overlay { position: absolute; inset: 0; z-index: 3; pointer-events: none; }
      .graph-flow-network { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
      .graph-flow-network svg { display: block; width: 100%; height: 100%; overflow: visible; }
      .graph-flow-column { position: absolute; top: 50%; z-index: 2; width: min(250px, 24%); display: grid; gap: 8px; transform: translateY(-50%); pointer-events: auto; }
      .graph-flow-input-column { left: 16px; }
      .graph-flow-output-column { right: 16px; }
      .graph-flow-column-head { display: flex; align-items: center; justify-content: space-between; padding: 0 2px 3px; color: rgba(244,244,245,0.68); font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.12em; text-transform: uppercase; }
      .graph-flow-column-head-actions { display: flex; align-items: center; gap: 4px; }
      .graph-flow-source-filter-shell { position: relative; }
      .graph-flow-source-filter-menu { top: calc(100% + 8px); right: 0; bottom: auto; left: auto; }
      .graph-flow-column-head small { color: rgba(161,161,170,0.8); font: inherit; letter-spacing: 0.05em; }
      .graph-flow-card-list { display: grid; gap: 7px; }
      .graph-flow-card { width: 100%; min-width: 0; display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 8px; padding: 9px 10px; border: 1px solid rgba(244,244,245,0.16); border-radius: 10px; background: rgba(12,12,14,0.8); box-shadow: 0 12px 28px rgba(0,0,0,0.22), inset 0 1px 0 rgba(255,255,255,0.04); backdrop-filter: blur(14px); color: rgba(244,244,245,0.9); font: inherit; text-align: left; cursor: pointer; transition: transform 160ms ease, border-color 160ms ease, background 160ms ease; }
      .graph-flow-card:hover, .graph-flow-card:focus-visible { border-color: rgba(244,244,245,0.34); background: rgba(24,24,27,0.9); outline: none; transform: translateY(-1px); }
      .graph-flow-card-type { width: 27px; height: 27px; display: grid; place-items: center; border: 1px solid rgba(244,244,245,0.34); border-radius: 8px; color: rgba(244,244,245,0.88); background: rgba(244,244,245,0.08); font: 800 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .graph-flow-card-markers { display: flex; align-items: center; gap: 4px; }
      .graph-flow-card-source, .graph-flow-card-avatar { width: 25px; height: 25px; display: grid; place-items: center; flex: 0 0 auto; border: 1px solid currentColor; }
      .graph-flow-card-source { border-radius: 7px; background: rgba(244,244,245,0.07); }
      .graph-flow-card-source-assistant-chat { color: #a78bfa; }
      .graph-flow-card-source-gmail { color: #f28b82; }
      .graph-flow-card-source-whatsapp { color: #5bd48b; }
      .graph-flow-card-source-substack { color: #d7c49e; }
      .graph-flow-card-source-youtube { color: #ff6b6b; }
      .graph-flow-card-source-slack { color: #c084fc; }
      .graph-flow-card-source-google-calendar, .graph-flow-card-source-calendar { color: #7dd3fc; }
      .graph-flow-card-source-granola { color: #f5c26b; }
      .graph-flow-card-source-rss { color: #fb923c; }
      .graph-flow-card-source-webhook { color: #94a3b8; }
      .graph-flow-card-source-cli { color: #67e8f9; }
      .graph-flow-card-source-direct-edit { color: #fda4af; }
      .graph-flow-card-source-unknown { color: #a1a1aa; }
      .graph-flow-card-avatar { border-radius: 999px; color: rgba(244,244,245,0.9); background: rgba(244,244,245,0.1); font: 800 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.02em; }
      .graph-flow-card-task { border-radius: 999px; }
      .graph-flow-card-copy { min-width: 0; display: grid; gap: 4px; }
      .graph-flow-card-copy strong { overflow: hidden; color: rgba(250,250,250,0.92); font-size: 11px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
      .graph-flow-card-copy small { overflow: hidden; color: rgba(161,161,170,0.88); font: 8px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .graph-flow-card > i { width: 5px; height: 5px; border-radius: 999px; background: #f4f4f5; box-shadow: 0 0 10px rgba(244,244,245,0.7); }
      .graph-flow-card-status { max-width: 48px; overflow: hidden; color: rgba(212,212,216,0.84); font: 700 7px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.06em; text-overflow: ellipsis; text-transform: uppercase; }
      .graph-flow-arc, .graph-flow-energy { fill: none; stroke-linecap: round; vector-effect: non-scaling-stroke; }
      .graph-flow-arc { stroke-width: 0.34; opacity: 0.3; }
      .graph-flow-arc-in { stroke: url(#graph-flow-in-gradient); }
      .graph-flow-arc-out { stroke: url(#graph-flow-out-gradient); }
      .graph-flow-energy { stroke-width: 1.35; stroke-dasharray: 18 40; animation: graph-flow-energy 6s linear infinite; }
      .graph-flow-energy-glow { stroke-width: 4; opacity: 0.24; filter: url(#graph-flow-blur); }
      .graph-flow-energy-in { stroke: url(#graph-flow-energy-in); }
      .graph-flow-energy-out { stroke: url(#graph-flow-energy-out); }
      @keyframes graph-flow-energy { to { stroke-dashoffset: -58; } }
      .force-shell canvas { border-radius: 18px; }
      .force3d-surface, .force2d-surface { position: absolute; inset: 0; z-index: 1; min-width: 0; min-height: 0; overflow: hidden; border-radius: 18px; background: radial-gradient(circle at 50% 48%, rgba(22,32,50,0.56), rgba(9,10,14,0.98) 72%); }
      .force3d-surface > div, .force2d-surface > div { width: 100% !important; height: 100% !important; }
      .force3d-surface canvas, .force2d-surface canvas { display: block; width: 100% !important; height: 100% !important; max-width: 100%; max-height: 100%; outline: none; }
      .force3d-surface .float-tooltip-kap, .force2d-surface .float-tooltip-kap { z-index: 8 !important; }
      .force3d-focus-label { z-index: 9 !important; }
      .force3d-surface .graph-info-msg, .force2d-surface .graph-info-msg { color: rgba(244,244,245,0.68); font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.16em; text-transform: uppercase; }
      .vis-network-surface { opacity: 0.52; transform-origin: 0 0; will-change: transform; }
      .vis-network-booted .vis-network-surface { animation: vis-network-materialize 720ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
      .vis-network-boot-overlay { position: absolute; inset: 0; z-index: 4; overflow: hidden; pointer-events: none; opacity: 0; }
      .vis-network-booted .vis-network-boot-overlay { animation: vis-network-boot-stage 760ms ease-out both; }
      .vis-network-scan-beam { position: absolute; left: 4%; right: 4%; top: 0; height: 1px; opacity: 0; background: linear-gradient(90deg, transparent, rgba(244,244,245,0.22) 12%, #ffffff 50%, rgba(244,244,245,0.22) 88%, transparent); box-shadow: 0 0 14px rgba(255,255,255,0.42); }
      .vis-network-booted .vis-network-scan-beam { animation: vis-network-scan 690ms cubic-bezier(0.25, 0.7, 0.2, 1) both; }
      .vis-network-boot-reticle { position: absolute; left: 50%; top: 50%; width: 58px; height: 58px; border: 1px solid rgba(244,244,245,0.6); border-radius: 999px; opacity: 0; transform: translate(-50%, -50%) scale(0.35); box-shadow: 0 0 20px rgba(255,255,255,0.12), inset 0 0 18px rgba(255,255,255,0.08); }
      .vis-network-booted .vis-network-boot-reticle { animation: vis-network-reticle 620ms cubic-bezier(0.2, 0.72, 0.18, 1) 80ms both; }
      .vis-network-boot-copy { position: absolute; left: 50%; top: calc(50% + 52px); color: rgba(250,250,250,0.82); font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.2em; transform: translateX(-50%); opacity: 0; white-space: nowrap; }
      .vis-network-booted .vis-network-boot-copy { animation: vis-network-boot-copy 580ms ease-out 110ms both; }
      .vis-network-label-layer { position: absolute; inset: 0; z-index: 2; overflow: hidden; pointer-events: none; transition: opacity 80ms ease-out; }
      .vis-network-camera-moving .vis-network-label-layer { opacity: 0; transition: none; }
      .vis-network-booting .vis-network-label-layer { opacity: 0; }
      .vis-network-booted .vis-network-label-layer { animation: vis-network-label-reveal 520ms ease-out 120ms both; }
      .vis-network-label { position: absolute; display: flex; align-items: center; max-width: min(280px, 34vw); transform: translate(10px, -50%); color: var(--ink); filter: drop-shadow(0 8px 18px rgba(0,0,0,0.24)); }
      .vis-network-label.flip { flex-direction: row-reverse; transform: translate(calc(-100% - 10px), -50%); }
      .vis-network-label-rule { width: 14px; height: 1px; flex: 0 0 auto; background: rgba(244,244,245,0.48); }
      .vis-network-label-copy { min-width: 0; display: flex; align-items: baseline; gap: 8px; padding: 5px 8px; border: 1px solid rgba(244,244,245,0.14); border-radius: 6px; background: rgba(9,9,11,0.74); backdrop-filter: blur(12px); }
      .vis-network-label-copy strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: rgba(244,244,245,0.78); font: 600 11px/1.15 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.01em; }
      .vis-network-label-copy small { display: none; flex: 0 0 auto; color: rgba(161,161,170,0.9); font: 700 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.09em; text-transform: uppercase; }
      .vis-network-label.emphasized { z-index: 3; }
      .vis-network-label.emphasized .vis-network-label-rule { width: 20px; background: rgba(250,250,250,0.9); box-shadow: 0 0 10px rgba(255,255,255,0.34); }
      .vis-network-label.emphasized .vis-network-label-copy { padding: 7px 9px; border-color: rgba(244,244,245,0.34); background: rgba(9,9,11,0.9); box-shadow: inset 0 1px 0 rgba(255,255,255,0.06); }
      .vis-network-label.emphasized .vis-network-label-copy strong { color: #fafafa; font-size: 13px; }
      .vis-network-label.emphasized .vis-network-label-copy small { display: inline; }
      .vis-network-live-layer { position: absolute; inset: 0; z-index: 5; overflow: hidden; pointer-events: none; }
      .vis-network-live-pulse { --pulse-color: #f4f4f5; position: absolute; width: 1px; height: 1px; color: var(--pulse-color); }
      .vis-network-live-pulse.created { --pulse-color: #86efac; }
      .vis-network-live-pulse.updated { --pulse-color: #e4e4e7; }
      .vis-network-live-ring { position: absolute; left: 0; top: 0; width: 42px; height: 42px; border: 1px solid currentColor; border-radius: 999px; opacity: 0; transform: translate(-50%, -50%) scale(0.3); box-shadow: 0 0 14px color-mix(in srgb, currentColor 36%, transparent); }
      .vis-network-live-ring.outer { animation: vis-network-live-ring 1380ms cubic-bezier(0.12, 0.68, 0.22, 1) both; }
      .vis-network-live-ring.inner { width: 22px; height: 22px; animation: vis-network-live-ring 980ms cubic-bezier(0.12, 0.68, 0.22, 1) 90ms both; }
      .vis-network-live-crosshair::before, .vis-network-live-crosshair::after { content: ""; position: absolute; left: 0; top: 0; background: currentColor; opacity: 0; animation: vis-network-live-crosshair 900ms ease-out both; }
      .vis-network-live-crosshair::before { width: 54px; height: 1px; transform: translate(-50%, -50%); }
      .vis-network-live-crosshair::after { width: 1px; height: 54px; transform: translate(-50%, -50%); }
      .vis-network-live-copy { position: absolute; left: 28px; top: -23px; display: grid; gap: 4px; width: min(220px, 28vw); padding-left: 9px; border-left: 1px solid currentColor; opacity: 0; animation: vis-network-live-copy 1450ms ease-out 90ms both; filter: drop-shadow(0 5px 12px rgba(0,0,0,0.7)); }
      .vis-network-live-copy small { color: currentColor; font: 800 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.14em; }
      .vis-network-live-copy strong { overflow: hidden; color: #fafafa; font: 650 11px/1.25 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      @keyframes vis-network-materialize { 0% { opacity: 0.52; } 45%, 100% { opacity: 1; } }
      @keyframes vis-network-boot-stage { 0%, 8% { opacity: 0; } 18%, 82% { opacity: 1; } 100% { opacity: 0; } }
      @keyframes vis-network-scan { 0% { top: 4%; opacity: 0; } 14% { opacity: 0.85; } 84% { opacity: 0.55; } 100% { top: 96%; opacity: 0; } }
      @keyframes vis-network-reticle { 0% { opacity: 0; transform: translate(-50%, -50%) scale(0.35); } 38% { opacity: 0.78; } 100% { opacity: 0; transform: translate(-50%, -50%) scale(2.35); } }
      @keyframes vis-network-boot-copy { 0% { opacity: 0; transform: translate(-50%, 5px); } 35%, 72% { opacity: 0.88; transform: translate(-50%, 0); } 100% { opacity: 0; transform: translate(-50%, -3px); } }
      @keyframes vis-network-label-reveal { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }
      @keyframes vis-network-live-ring { 0% { opacity: 0; transform: translate(-50%, -50%) scale(0.3); } 18% { opacity: 0.9; } 100% { opacity: 0; transform: translate(-50%, -50%) scale(2.15); } }
      @keyframes vis-network-live-crosshair { 0% { opacity: 0; } 18%, 46% { opacity: 0.66; } 100% { opacity: 0; } }
      @keyframes vis-network-live-copy { 0% { opacity: 0; transform: translateX(-5px); } 16%, 68% { opacity: 0.94; transform: translateX(0); } 100% { opacity: 0; transform: translateX(3px); } }
      @media (prefers-reduced-motion: reduce) {
        .vis-network-surface, .vis-network-booted .vis-network-surface { opacity: 1; animation: none; }
        .vis-network-boot-overlay, .vis-network-live-layer { display: none; }
        .vis-network-booting .vis-network-label-layer, .vis-network-booted .vis-network-label-layer { opacity: 1; animation: none; }
      }
      .design-lab-page {
        --lab-ink: #f5f7ff;
        --lab-muted: #8890a6;
        --lab-line: rgba(255,255,255,0.11);
        --lab-panel: rgba(16,19,31,0.74);
        height: 100vh;
        min-height: 0;
        overflow: auto;
        padding: 30px 34px 20px;
        display: grid;
        grid-template-rows: auto auto minmax(0, 1fr) auto;
        gap: 20px;
        background:
          radial-gradient(circle at 10% 0%, rgba(86,78,255,0.12), transparent 27%),
          radial-gradient(circle at 94% 100%, rgba(0,210,255,0.07), transparent 28%),
          #07080c;
        color: var(--lab-ink);
      }
      .design-lab-page * { box-sizing: border-box; }
      .design-lab-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; max-width: 1480px; width: 100%; margin: 0 auto; }
      .design-lab-breadcrumb { color: #7e86a0; font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.18em; }
      .design-lab-breadcrumb span { color: #394056; padding: 0 6px; }
      .design-lab-head h1 { margin: 10px 0 7px; color: #f6f7fb; font-size: clamp(27px, 3vw, 44px); font-weight: 500; letter-spacing: -0.055em; line-height: 1; }
      .design-lab-head p { color: #8991a6; font-size: 13px; }
      .design-lab-meta { display: grid; justify-items: end; gap: 8px; color: #697188; font: 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; white-space: nowrap; }
      .design-lab-live { display: inline-flex; align-items: center; gap: 7px; color: #c8f7dd; }
      .design-lab-live i, .design-card-status i { width: 6px; height: 6px; display: inline-block; border-radius: 999px; background: #70edb2; box-shadow: 0 0 12px rgba(112,237,178,0.86); }
      .design-lab-switcher { width: 100%; max-width: 1480px; margin: 0 auto; display: flex; align-items: center; gap: 5px; padding: 5px; border: 1px solid rgba(255,255,255,0.08); border-radius: 14px; background: rgba(255,255,255,0.03); }
      .design-lab-switcher button { min-height: 36px; padding: 0 13px; display: inline-flex; align-items: center; justify-content: space-between; gap: 12px; border: 1px solid transparent; border-radius: 9px; color: #747d94; background: transparent; font: 650 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.04em; cursor: pointer; }
      .design-lab-switcher button:hover { color: #d7dbeb; background: rgba(255,255,255,0.04); }
      .design-lab-switcher button.active { color: #f8f9ff; border-color: rgba(255,255,255,0.12); background: rgba(255,255,255,0.08); box-shadow: 0 5px 18px rgba(0,0,0,0.16); }
      .design-lab-switcher kbd { min-width: 19px; padding: 4px 5px; border: 1px solid rgba(255,255,255,0.12); border-radius: 5px; color: #8b93aa; font: inherit; font-size: 9px; text-align: center; }
      .design-lab-grid { width: 100%; max-width: 1480px; min-height: 0; margin: 0 auto; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
      .design-lab-grid.is-focused { grid-template-columns: minmax(0, 1fr); }
      .design-lab-grid.is-focused .design-card { min-height: 520px; }
      .design-lab-grid.is-focused .design-canvas-shell { min-height: 420px; background: radial-gradient(circle at 50% 50%, rgba(32,38,64,0.35), rgba(8,10,16,0.96) 65%); }
      .design-card { min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; overflow: hidden; border: 1px solid rgba(255,255,255,0.1); border-radius: 22px; background: var(--lab-panel); box-shadow: 0 22px 60px rgba(0,0,0,0.22); }
      .design-card:hover { border-color: rgba(255,255,255,0.18); }
      .design-card-head { min-height: 106px; padding: 18px 18px 15px; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; border-bottom: 1px solid rgba(255,255,255,0.08); }
      .design-card-kicker { color: #788198; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.16em; }
      .design-card-kicker span { color: #e6e9f4; }
      .design-card h2 { margin: 9px 0 5px; color: #f7f8fc; font-size: 20px; font-weight: 500; letter-spacing: -0.035em; }
      .design-card p { max-width: 340px; color: #838ca3; font-size: 11px; line-height: 1.45; }
      .design-focus-button { flex: 0 0 auto; padding: 7px 9px; border: 1px solid rgba(255,255,255,0.1); border-radius: 7px; background: rgba(255,255,255,0.03); color: #9da5b9; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer; }
      .design-focus-button:hover { color: #fff; border-color: rgba(255,255,255,0.25); background: rgba(255,255,255,0.09); }
      .design-focus-button span { padding-left: 4px; color: #6f7890; }
      .design-focus-state { flex: 0 0 auto; padding: 7px 9px; color: #b9f8d2; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.1em; text-transform: uppercase; }
      .design-canvas-shell { min-height: 0; position: relative; overflow: hidden; background: #0c0f18; }
      .design-canvas { display: block; width: 100%; height: 100%; min-height: 280px; }
      .design-canvas-coordinates { position: absolute; right: 13px; bottom: 10px; left: 13px; display: flex; justify-content: space-between; color: rgba(145,154,179,0.56); font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.1em; pointer-events: none; }
      .design-card-foot { min-height: 42px; padding: 11px 15px; display: flex; align-items: center; justify-content: space-between; gap: 12px; border-top: 1px solid rgba(255,255,255,0.08); }
      .design-tag-list { min-width: 0; display: flex; flex-wrap: wrap; gap: 5px; }
      .design-tag-list span { padding: 4px 6px; border: 1px solid rgba(255,255,255,0.09); border-radius: 5px; color: #7b849a; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; letter-spacing: 0.08em; }
      .design-card-status { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; color: #7f899e; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; letter-spacing: 0.1em; }
      .design-card-console { --lab-panel: rgba(8,12,19,0.9); border-color: rgba(255,190,83,0.2); }
      .design-card-editorial { --lab-panel: #e9e5dc; color: #17213a; border-color: rgba(255,255,255,0.2); }
      .design-card-editorial .design-card-head { border-color: rgba(23,33,58,0.12); }
      .design-card-editorial .design-card-kicker, .design-card-editorial p, .design-card-editorial .design-tag-list span, .design-card-editorial .design-card-status { color: #687087; }
      .design-card-editorial h2 { color: #17213a; }
      .design-card-editorial .design-focus-button, .design-card-editorial .design-tag-list span { border-color: rgba(23,33,58,0.16); background: rgba(23,33,58,0.03); }
      .design-card-editorial .design-card-foot { border-color: rgba(23,33,58,0.12); }
      .design-card-editorial .design-canvas-shell { background: #e9e5dc; }
      .design-card-editorial .design-canvas-coordinates { color: rgba(23,33,58,0.52); }
      .design-canvas-bg { opacity: 1; }
      .design-edges path { fill: none; stroke: rgba(164,183,255,0.28); stroke-width: 0.22; vector-effect: non-scaling-stroke; }
      .design-card-aurora .design-edges path { stroke: rgba(120,193,255,0.42); stroke-width: 0.28; }
      .design-card-aurora .design-edges path:nth-child(3n) { stroke: rgba(194,128,255,0.48); }
      .design-node circle { fill: #b1c9ff; opacity: 0.92; }
      .design-node-people circle { fill: #6ce2ff; }
      .design-node-deals circle { fill: #bd9cff; }
      .design-node-ops circle { fill: #7ef0b8; }
      .design-node-ideas circle { fill: #ff9dcb; }
      .design-node-projects circle { fill: #ffd47d; }
      .design-node-meetings circle, .design-node-archive circle { fill: #a9b3ca; }
      .aurora-backdrop { opacity: 0.72; }
      .aurora-cloud { fill: #6d55ff; opacity: 0.11; filter: url(#design-aurora-soft-glow); }
      .aurora-cloud-two { fill: #00d9ff; opacity: 0.12; }
      .aurora-cloud-three { fill: #ff57aa; opacity: 0.1; }
      .aurora-sweep { fill: none; stroke: rgba(111,225,255,0.15); stroke-width: 2.3; filter: url(#design-aurora-soft-glow); }
      .aurora-core-halo { fill: rgba(92,194,255,0.23); filter: url(#design-aurora-glow); }
      .aurora-core-dot { fill: #ffffff; opacity: 0.9; }
      .aurora-node-dot { fill: #ffffff; opacity: 0.86; }
      .design-label { fill: rgba(215,225,255,0.7); font: 500 2.8px/1 ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif; letter-spacing: 0.04em; }
      .design-label-core { fill: #ffffff; font: 700 3.2px/1 ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif; letter-spacing: 0.03em; }
      .console-backdrop path { fill: none; stroke: rgba(247,189,88,0.13); stroke-width: 0.16; vector-effect: non-scaling-stroke; }
      .console-backdrop .console-crosshair { stroke: rgba(255,204,102,0.28); stroke-dasharray: 1 1.4; }
      .console-label, .console-readout { fill: rgba(255,202,111,0.76); font: 2.1px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.13em; }
      .console-rings circle { fill: none; stroke: rgba(255,187,69,0.15); stroke-width: 0.22; stroke-dasharray: 0.8 1.8; vector-effect: non-scaling-stroke; }
      .console-core-halo { fill: rgba(255,178,59,0.12); stroke: rgba(255,198,101,0.4); stroke-width: 0.35; }
      .console-core > circle:not(.console-core-halo) { fill: url(#design-console-core); stroke: #ffe4a5; stroke-width: 0.45; }
      .console-core path { fill: none; stroke: #1b1720; stroke-width: 0.75; stroke-linecap: round; }
      .design-card-console .design-edges path { stroke: rgba(255,198,100,0.42); stroke-width: 0.22; stroke-dasharray: 2 1.6; }
      .design-card-console .design-node rect { fill: #111827; stroke: #f0b554; stroke-width: 0.48; }
      .design-card-console .design-node-people rect { stroke: #6ce2ff; }
      .design-card-console .design-node-deals rect { stroke: #ff9f57; }
      .design-card-console .design-node-ops rect { stroke: #72e7ae; }
      .design-card-console .design-node-ideas rect { stroke: #d29bff; }
      .design-card-console .design-node-projects rect { stroke: #ffe28d; }
      .editorial-backdrop path { fill: none; stroke: rgba(23,33,58,0.16); stroke-width: 0.24; vector-effect: non-scaling-stroke; }
      .editorial-label, .editorial-readout { fill: rgba(23,33,58,0.66); font: 2.1px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.1em; }
      .design-card-editorial .design-edges path { stroke: rgba(37,65,147,0.32); stroke-width: 0.28; }
      .design-card-editorial .design-node rect { fill: #e9e5dc; stroke: #315df5; stroke-width: 0.7; }
      .design-card-editorial .design-node-people rect { stroke: #f05d75; }
      .design-card-editorial .design-node-deals rect { stroke: #315df5; }
      .design-card-editorial .design-node-ops rect { stroke: #0d8c7a; }
      .design-card-editorial .design-node-ideas rect { stroke: #d27924; }
      .design-card-editorial .design-node-projects rect { stroke: #17213a; }
      .editorial-core circle { fill: #17213a; stroke: #e9e5dc; stroke-width: 1.15; }
      .editorial-core-dot { fill: #f3c75f !important; stroke: none !important; }
      .design-lab-foot { width: 100%; max-width: 1480px; margin: 0 auto; display: flex; justify-content: space-between; color: #646d84; font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
      @media (max-width: 980px) {
        .design-lab-page { padding: 22px 18px 16px; gap: 14px; }
        .design-lab-head { align-items: flex-start; flex-direction: column; gap: 16px; }
        .design-lab-meta { justify-items: start; }
        .design-lab-switcher { overflow-x: auto; }
        .design-lab-switcher button { flex: 0 0 auto; }
        .design-lab-grid { grid-template-columns: 1fr; overflow: visible; }
        .design-card { min-height: 420px; }
        .design-canvas { min-height: 300px; }
        .design-lab-foot { gap: 10px; align-items: flex-start; flex-direction: column; }
      }
      .narrative-lab {
        --lab-ink: #f5f7ff;
        --lab-muted: #8b94aa;
        --lab-line: rgba(255,255,255,0.1);
        grid-template-rows: auto auto minmax(0, 1fr) auto;
        gap: 16px;
        padding: 26px 32px 16px;
        background:
          radial-gradient(circle at 12% 8%, rgba(92,76,255,0.13), transparent 27%),
          radial-gradient(circle at 88% 88%, rgba(0,211,255,0.08), transparent 28%),
          #07090e;
      }
      .narrative-lab .design-lab-head { max-width: 1500px; }
      .narrative-lab .design-lab-head h1 { margin-top: 9px; font-size: clamp(28px, 3vw, 43px); }
      .narrative-lab .design-lab-switcher { max-width: 1500px; }
      .narrative-lab .design-lab-switcher button { min-width: 184px; }
      .narrative-stage { min-height: 0; width: 100%; max-width: 1500px; margin: 0 auto; display: grid; grid-template-rows: auto minmax(0, 1fr); overflow: hidden; border: 1px solid rgba(255,255,255,0.11); border-radius: 25px; background: rgba(12,15,24,0.78); box-shadow: 0 28px 90px rgba(0,0,0,0.28), inset 0 1px 0 rgba(255,255,255,0.04); }
      .narrative-stage-head { min-height: 76px; display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 15px 22px; border-bottom: 1px solid rgba(255,255,255,0.08); }
      .narrative-stage-kicker { color: #7e88a0; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.16em; }
      .narrative-stage-head h2 { margin: 8px 0 0; color: #f8f9ff; font-size: 24px; font-weight: 500; letter-spacing: -0.04em; }
      .narrative-stage-description { max-width: 470px; color: #8b94aa; font-size: 12px; line-height: 1.5; text-align: right; }
      .concept-view { min-height: 0; height: 100%; position: relative; overflow: hidden; }
      .concept-view-loop { display: grid; grid-template-columns: minmax(210px, 0.8fr) minmax(340px, 1.35fr) minmax(210px, 0.8fr); align-items: center; gap: clamp(18px, 3vw, 48px); padding: 30px 38px 32px; background: radial-gradient(circle at 50% 50%, rgba(44,42,102,0.22), transparent 42%), linear-gradient(115deg, rgba(7,11,22,0.8), rgba(12,16,29,0.42)); }
      .concept-column { position: relative; z-index: 2; min-width: 0; }
      .concept-column-label { display: flex; align-items: baseline; gap: 8px; margin-bottom: 13px; color: #dce2f3; }
      .concept-column-label > span { color: #69748c; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .concept-column-label strong { font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.12em; text-transform: uppercase; }
      .concept-column-label small { margin-left: auto; color: #68738c; font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; }
      .signal-card-list, .output-card-list { display: grid; gap: 9px; }
      .signal-card, .output-card { --tone: #80dfff; min-width: 0; min-height: 57px; display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 10px 11px; border: 1px solid color-mix(in srgb, var(--tone) 25%, transparent); border-radius: 12px; background: linear-gradient(110deg, color-mix(in srgb, var(--tone) 8%, rgba(18,23,38,0.75)), rgba(255,255,255,0.025)); box-shadow: inset 0 1px 0 rgba(255,255,255,0.04); }
      .signal-card { animation: signal-breathe 3.4s ease-in-out infinite; animation-delay: var(--signal-delay); }
      .signal-card-icon, .output-card-icon { width: 27px; height: 27px; display: grid; place-items: center; border: 1px solid color-mix(in srgb, var(--tone) 70%, white 10%); border-radius: 8px; color: var(--tone); background: color-mix(in srgb, var(--tone) 12%, transparent); font: 800 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .signal-card strong, .output-card strong { display: block; overflow: hidden; color: #eef1fa; font-size: 12px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
      .signal-card small, .output-card small { display: block; overflow: hidden; margin-top: 4px; color: #7e899f; font: 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .signal-card-dot { width: 5px; height: 5px; border-radius: 999px; background: var(--tone); box-shadow: 0 0 11px var(--tone); }
      .output-card { animation: output-breathe 3.8s ease-in-out infinite; animation-delay: var(--signal-delay); }
      .output-card-icon { border-radius: 999px; }
      .output-card-arrow { color: var(--tone); font-size: 15px; }
      .signal-tone-cyan, .output-tone-cyan { --tone: #6ce3ff; }
      .signal-tone-green, .output-tone-green { --tone: #75efb8; }
      .signal-tone-violet, .output-tone-violet { --tone: #b399ff; }
      .signal-tone-amber, .output-tone-amber { --tone: #ffd27a; }
      .concept-core-wrap { position: relative; z-index: 3; display: grid; justify-items: center; gap: 14px; }
      .process-steps { display: inline-flex; align-items: center; gap: 9px; color: #69758f; font: 700 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.12em; text-transform: uppercase; }
      .process-steps span.active { color: #9feaff; }
      .process-steps b { color: #47536f; font-size: 12px; font-weight: 400; }
      .brain-core { width: 204px; height: 204px; position: relative; display: grid; place-items: center; }
      .brain-core-rings, .brain-core-orb { position: absolute; inset: 0; display: grid; place-items: center; }
      .brain-core-rings i { position: absolute; width: 100%; height: 100%; border: 1px solid rgba(111,185,255,0.24); border-radius: 50%; transform: rotate(16deg) scaleX(0.73); animation: brain-ring 5s ease-in-out infinite; }
      .brain-core-rings i:nth-child(2) { width: 78%; height: 78%; border-color: rgba(184,134,255,0.3); transform: rotate(-32deg) scaleX(0.73); animation-delay: -1.4s; }
      .brain-core-rings i:nth-child(3) { width: 58%; height: 58%; border-style: dashed; border-color: rgba(112,231,255,0.4); transform: rotate(56deg) scaleX(0.73); animation-delay: -2.7s; }
      .brain-core-orb { width: 88px; height: 88px; inset: 58px; border: 1px solid rgba(255,255,255,0.56); border-radius: 27px; background: radial-gradient(circle at 35% 26%, #e9fdff, #69dfff 26%, #7258ff 67%, #ff72ae); box-shadow: 0 0 0 9px rgba(112,204,255,0.08), 0 0 44px rgba(102,183,255,0.58), 0 22px 55px rgba(0,0,0,0.34); transform: rotate(45deg); animation: core-breathe 3.6s ease-in-out infinite; }
      .brain-core-orb span { color: #ffffff; font: 800 19px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: -0.1em; transform: rotate(-45deg); text-shadow: 0 2px 14px rgba(0,0,0,0.4); }
      .brain-core-orb b { width: 4px; height: 4px; position: absolute; right: 13px; top: 13px; border-radius: 999px; background: #ffffff; box-shadow: 0 0 12px #ffffff; }
      .brain-core-name { position: absolute; bottom: 14px; color: rgba(235,240,255,0.86); font: 800 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.21em; }
      .core-message { display: grid; justify-items: center; gap: 5px; text-align: center; }
      .core-message strong { color: #f6f8ff; font-size: 17px; font-weight: 600; letter-spacing: -0.02em; }
      .core-message span { max-width: 240px; color: #7f8aa3; font: 10px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .core-telemetry { display: flex; justify-content: center; gap: 12px; color: #6d7892; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
      .core-telemetry i, .control-panel-status i, .control-graph-foot i, .action-queue-note i, .footer-pulse { width: 5px; height: 5px; display: inline-block; border-radius: 999px; background: #73ecb8; box-shadow: 0 0 10px #73ecb8; }
      .flow-network { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
      .flow-network svg { width: 100%; height: 100%; display: block; overflow: visible; }
      .flow-network path { fill: none; stroke: rgba(117,201,255,0.26); stroke-width: 0.28; stroke-dasharray: 1.1 1.5; animation: flow-dash 5s linear infinite; vector-effect: non-scaling-stroke; }
      .flow-network path:nth-child(2n) { stroke: rgba(184,137,255,0.28); animation-delay: -1.3s; }
      .flow-network path:nth-child(3n) { stroke: rgba(116,239,183,0.24); animation-delay: -2.4s; }
      .flow-packet { --packet-tone: #76dcff; width: 7px; height: 7px; position: absolute; border-radius: 999px; background: var(--packet-tone); box-shadow: 0 0 16px var(--packet-tone); }
      .packet-a { left: 24%; top: 33%; animation: packet-in-one 4.4s ease-in-out infinite; }
      .packet-b { left: 29%; top: 56%; --packet-tone: #b197ff; animation: packet-in-two 5.2s ease-in-out -1.2s infinite; }
      .packet-c { left: 65%; top: 40%; --packet-tone: #77efbd; animation: packet-out-one 4.7s ease-in-out -2.1s infinite; }
      .packet-d { left: 68%; top: 57%; --packet-tone: #ffd176; animation: packet-out-two 5.4s ease-in-out -0.8s infinite; }
      .flow-caption { position: absolute; bottom: 12px; z-index: 2; color: #65718a; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.15em; text-transform: uppercase; }
      .flow-caption-in { left: 24%; }
      .flow-caption-out { right: 24%; }

      .concept-view-reactor { background: radial-gradient(circle at 48% 50%, rgba(94,77,207,0.2), transparent 23%), radial-gradient(circle at 50% 50%, rgba(20,209,255,0.08), transparent 45%), #090c14; }
      .reactor-orbit { position: absolute; left: 49%; top: 51%; border: 1px solid rgba(117,205,255,0.17); border-radius: 50%; transform: translate(-50%, -50%) rotate(-18deg) scaleY(0.6); animation: reactor-spin 19s linear infinite; }
      .reactor-orbit-one { width: 480px; height: 480px; }
      .reactor-orbit-two { width: 330px; height: 330px; border-color: rgba(191,137,255,0.22); transform: translate(-50%, -50%) rotate(42deg) scaleY(0.6); animation-direction: reverse; animation-duration: 14s; }
      .reactor-orbit-three { width: 210px; height: 210px; border-style: dashed; border-color: rgba(118,235,188,0.2); transform: translate(-50%, -50%) rotate(-58deg) scaleY(0.6); animation-duration: 9s; }
      .reactor-orbit-label { position: absolute; z-index: 2; color: #68748d; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.14em; }
      .reactor-orbit-label span { color: #d8e2fa; }
      .reactor-orbit-label-top { left: 30px; top: 27px; }
      .reactor-orbit-label-bottom { left: 30px; bottom: 28px; }
      .reactor-stage-copy { position: absolute; z-index: 2; display: grid; gap: 5px; }
      .reactor-stage-copy strong { color: #f2f5ff; font-size: 14px; font-weight: 600; }
      .reactor-stage-copy span { color: #77829a; font: 10px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .reactor-stage-copy-left { left: 30px; top: 47%; }
      .reactor-stage-copy-right { right: 235px; top: 47%; text-align: right; }
      .orbit-source, .orbit-output { position: absolute; z-index: 4; display: grid; grid-template-columns: 24px minmax(0, 1fr); align-items: center; gap: 7px; min-width: 122px; padding: 7px 9px; border: 1px solid color-mix(in srgb, var(--tone) 28%, transparent); border-radius: 9px; background: rgba(11,15,25,0.82); box-shadow: 0 14px 30px rgba(0,0,0,0.2); }
      .orbit-source span, .orbit-output span { width: 23px; height: 23px; display: grid; place-items: center; border-radius: 7px; color: var(--tone); background: color-mix(in srgb, var(--tone) 12%, transparent); font: 800 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .orbit-source strong, .orbit-output strong { color: #e8edf9; font-size: 10px; font-weight: 700; }
      .orbit-source small { grid-column: 2; color: #77839b; font: 8px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .orbit-source-1 { left: 22%; top: 18%; transform: rotate(-8deg); }
      .orbit-source-2 { left: 13%; top: 57%; transform: rotate(4deg); }
      .orbit-source-3 { left: 38%; top: 9%; transform: rotate(5deg); }
      .orbit-source-4 { left: 36%; bottom: 13%; transform: rotate(-4deg); }
      .orbit-output { min-width: 168px; grid-template-columns: 24px minmax(0, 1fr); }
      .orbit-output-1 { right: 21%; top: 20%; transform: rotate(7deg); }
      .orbit-output-2 { right: 12%; top: 56%; transform: rotate(-4deg); }
      .orbit-output-3 { right: 28%; bottom: 15%; transform: rotate(5deg); }
      .reactor-core-wrap { position: absolute; left: 49%; top: 51%; z-index: 5; display: grid; justify-items: center; transform: translate(-50%, -50%); }
      .reactor-core-wrap .brain-core { width: 238px; height: 238px; }
      .reactor-core-wrap .brain-core-orb { width: 102px; height: 102px; inset: 68px; background: radial-gradient(circle at 35% 26%, #fff6cc, #ffd36e 28%, #ff776e 66%, #a055f5); box-shadow: 0 0 0 14px rgba(255,195,101,0.07), 0 0 62px rgba(255,164,77,0.55), 0 0 110px rgba(146,81,255,0.25); }
      .reactor-core-wrap .brain-core-rings i { border-color: rgba(255,199,94,0.35); }
      .reactor-core-wrap .brain-core-rings i:nth-child(2) { border-color: rgba(221,146,255,0.34); }
      .reactor-core-wrap .brain-core-rings i:nth-child(3) { border-color: rgba(255,232,161,0.48); }
      .reactor-core-scan { position: absolute; left: -40px; right: -40px; top: 50%; height: 1px; background: linear-gradient(90deg, transparent, rgba(255,211,112,0.58), transparent); box-shadow: 0 0 18px rgba(255,185,67,0.7); animation: reactor-scan 4.8s ease-in-out infinite; }
      .reactor-state { position: absolute; top: 204px; left: 50%; width: 200px; display: grid; gap: 5px; text-align: center; transform: translateX(-50%); }
      .reactor-state span { color: #d8a967; font: 800 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.14em; }
      .reactor-state strong { color: #f9f4e7; font-size: 13px; font-weight: 600; }
      .reactor-state small { color: #a89477; font: 8px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .reactor-state i { width: 5px; height: 5px; display: inline-block; margin-right: 5px; border-radius: 999px; background: #ffcc70; box-shadow: 0 0 10px #ffcc70; }
      .reactor-side-panel { position: absolute; right: 27px; top: 27px; z-index: 6; width: 170px; padding: 13px; display: grid; gap: 12px; border: 1px solid rgba(255,205,114,0.16); border-radius: 13px; background: rgba(15,18,29,0.72); }
      .reactor-panel-head { display: flex; justify-content: space-between; color: #8691a7; font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; letter-spacing: 0.1em; }
      .reactor-panel-head strong { color: #92f1bd; font-size: 8px; }
      .reactor-metric { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
      .reactor-metric strong { color: #f4e6c8; font: 500 21px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .reactor-metric span { color: #7c879d; font: 8px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: right; }
      .reactor-panel-footer { padding-top: 9px; border-top: 1px solid rgba(255,255,255,0.08); color: #a58c67; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .reactor-panel-footer i { width: 5px; height: 5px; display: inline-block; margin-right: 5px; border-radius: 999px; background: #ffd274; box-shadow: 0 0 9px #ffd274; }

      .concept-view-control { display: grid; grid-template-columns: minmax(220px, 0.78fr) minmax(380px, 1.6fr) minmax(220px, 0.78fr); background: linear-gradient(135deg, rgba(10,14,24,0.96), rgba(15,20,34,0.88)); }
      .control-panel { min-width: 0; padding: 23px 18px; background: rgba(6,9,16,0.42); }
      .control-feed-panel { border-right: 1px solid rgba(255,255,255,0.08); }
      .control-actions-panel { border-left: 1px solid rgba(255,255,255,0.08); }
      .control-panel-status { display: flex; align-items: center; gap: 7px; margin: -2px 0 17px; color: #748097; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; letter-spacing: 0.09em; }
      .control-event-list { display: grid; gap: 3px; }
      .control-event { position: relative; display: grid; gap: 5px; padding: 13px 11px 13px 14px; border-left: 2px solid var(--tone); background: linear-gradient(90deg, color-mix(in srgb, var(--tone) 8%, transparent), transparent 80%); }
      .control-tone-cyan { --tone: #6ce3ff; }
      .control-tone-green { --tone: #75efb8; }
      .control-tone-violet { --tone: #b399ff; }
      .control-tone-amber { --tone: #ffd27a; }
      .control-event-time { color: #64708a; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .control-event strong { color: #e9eef9; font-size: 11px; font-weight: 650; }
      .control-event small { color: #78849a; font: 9px/1.25 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .control-event em { position: absolute; right: 10px; top: 12px; color: var(--tone); font: 700 7px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.09em; text-transform: uppercase; }
      .control-graph-panel { min-width: 0; display: grid; grid-template-rows: auto minmax(0,1fr) auto; }
      .control-graph-head, .control-graph-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 15px 17px; color: #7b879e; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.1em; text-transform: uppercase; }
      .control-graph-head { border-bottom: 1px solid rgba(255,255,255,0.08); }
      .control-graph-head span:first-child { color: #d9e0f1; }
      .control-graph-canvas { min-height: 0; position: relative; overflow: hidden; background: radial-gradient(circle at 50% 50%, rgba(99,77,207,0.22), transparent 27%), linear-gradient(135deg, rgba(70,205,255,0.02), rgba(173,117,255,0.07)); }
      .control-graph-canvas::before { content: ''; position: absolute; inset: 9%; border: 1px solid rgba(139,159,210,0.1); border-radius: 50%; transform: scaleX(0.7); }
      .control-graph-svg { position: absolute; inset: 8%; width: 84%; height: 84%; overflow: visible; }
      .control-graph-svg path { fill: none; stroke: url(#control-link-gradient); stroke-width: 0.32; stroke-dasharray: 1 1.4; animation: flow-dash 5.8s linear infinite; vector-effect: non-scaling-stroke; }
      .control-graph-svg circle { fill: #9d86ff; stroke: rgba(255,255,255,0.62); stroke-width: 0.3; vector-effect: non-scaling-stroke; }
      .brain-core-control { position: absolute; left: 50%; top: 50%; width: 160px; height: 160px; transform: translate(-50%, -50%); }
      .brain-core-control .brain-core-orb { width: 69px; height: 69px; inset: 45px; border-radius: 22px; }
      .brain-core-control .brain-core-orb span { font-size: 15px; }
      .brain-core-control .brain-core-name { bottom: 9px; font-size: 7px; }
      .control-graph-label { position: absolute; z-index: 2; display: grid; gap: 4px; color: #b8c3da; font: 700 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .control-graph-label b { color: #6f7e9c; font-size: 8px; font-weight: 500; }
      .label-people { left: 16%; top: 22%; color: #70e0ff; }
      .label-deals { right: 16%; top: 22%; color: #bf9eff; text-align: right; }
      .label-tasks { left: 16%; bottom: 22%; color: #79edb8; }
      .label-ideas { right: 16%; bottom: 22%; color: #ffd27a; text-align: right; }
      .control-graph-pulse { position: absolute; z-index: 3; width: 9px; height: 9px; border-radius: 999px; background: #ffffff; box-shadow: 0 0 16px #8bdcff; animation: control-pulse 3.2s ease-in-out infinite; }
      .pulse-one { left: 22%; top: 38%; }
      .pulse-two { right: 25%; bottom: 36%; animation-delay: -1.7s; }
      .control-graph-foot { border-top: 1px solid rgba(255,255,255,0.08); }
      .control-graph-foot span:first-child { display: inline-flex; align-items: center; gap: 7px; color: #81edba; }
      .action-queue { display: grid; gap: 8px; }
      .action-queue-card { --tone: #74ddff; display: grid; grid-template-columns: 25px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 10px; border: 1px solid color-mix(in srgb, var(--tone) 24%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--tone) 6%, rgba(255,255,255,0.02)); }
      .action-queue-cyan { --tone: #6ce3ff; }
      .action-queue-green { --tone: #75efb8; }
      .action-queue-violet { --tone: #b399ff; }
      .action-queue-icon { width: 23px; height: 23px; display: grid; place-items: center; border-radius: 999px; color: var(--tone); background: color-mix(in srgb, var(--tone) 13%, transparent); font-size: 13px; }
      .action-queue-card strong { display: block; overflow: hidden; color: #edf1fa; font-size: 10px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
      .action-queue-card small { display: block; overflow: hidden; margin-top: 4px; color: #77839a; font: 8px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .action-queue-card > span { color: var(--tone); font: 700 7px/1 ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; }
      .action-queue-note { display: flex; align-items: flex-start; gap: 8px; margin-top: 18px; padding: 10px 0; border-top: 1px solid rgba(255,255,255,0.08); color: #79859c; font: 9px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .action-queue-note i { flex: 0 0 auto; margin-top: 4px; }
      .concept-view-schema-flow { display: block; padding: 0; background: radial-gradient(circle at 50% 50%, rgba(62,54,146,0.22), transparent 37%), linear-gradient(115deg, rgba(7,11,22,0.9), rgba(12,16,29,0.5)); }
      .schema-flow-foreground { position: relative; z-index: 3; width: 100%; height: 100%; display: grid; grid-template-columns: minmax(225px, 0.88fr) minmax(390px, 1.45fr) minmax(225px, 0.88fr); align-items: center; gap: clamp(18px, 3vw, 46px); padding: 28px 36px 32px; }
      .schema-flow-column, .schema-flow-brain-panel { position: relative; z-index: 3; min-width: 0; }
      .schema-page-list, .schema-task-list { display: grid; gap: 8px; }
      .schema-page-card, .schema-task-card { --tone: #70e2ff; min-width: 0; min-height: 51px; display: grid; grid-template-columns: 27px minmax(0,1fr) auto; align-items: center; gap: 9px; padding: 9px 10px; border: 1px solid color-mix(in srgb, var(--tone) 25%, transparent); border-radius: 11px; background: linear-gradient(105deg, color-mix(in srgb, var(--tone) 7%, rgba(14,20,34,0.84)), rgba(255,255,255,0.025)); box-shadow: inset 0 1px 0 rgba(255,255,255,0.04); }
      .schema-page-card { animation: schema-page-arrive 4.8s ease-in-out infinite; animation-delay: var(--schema-delay); }
      .schema-tone-cyan { --tone: #6ce3ff; }
      .schema-tone-green { --tone: #75efb8; }
      .schema-tone-violet { --tone: #b399ff; }
      .schema-tone-amber { --tone: #ffd27a; }
      .schema-tone-pink { --tone: #ff9cca; }
      .schema-page-type, .schema-task-check { width: 27px; height: 27px; display: grid; place-items: center; border: 1px solid color-mix(in srgb, var(--tone) 70%, white 8%); border-radius: 8px; color: var(--tone); background: color-mix(in srgb, var(--tone) 12%, transparent); font: 800 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .schema-page-card strong, .schema-task-card strong { display: block; overflow: hidden; color: #edf1fa; font-size: 11px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
      .schema-page-card small, .schema-task-card small { display: block; overflow: hidden; margin-top: 4px; color: #78849b; font: 8px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-overflow: ellipsis; white-space: nowrap; }
      .schema-page-card > i { width: 5px; height: 5px; border-radius: 999px; background: var(--tone); box-shadow: 0 0 11px var(--tone); }
      .schema-task-card { animation: schema-task-ready 4.9s ease-in-out infinite; animation-delay: var(--schema-delay); }
      .schema-task-check { border-radius: 999px; }
      .schema-task-status { color: var(--tone); font: 700 7px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
      .schema-flow-brain-panel { display: grid; justify-items: center; gap: 10px; }
      .schema-flow-process { display: inline-flex; align-items: center; gap: 9px; color: #65718c; font: 700 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.14em; text-transform: uppercase; }
      .schema-flow-process span.active { color: #a8ecff; }
      .schema-flow-process b { color: #48536d; font-size: 11px; font-weight: 400; }
      .schema-brain-constellation { width: min(100%, 300px); aspect-ratio: 1; position: relative; }
      .schema-brain-constellation > svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
      .schema-brain-constellation line { stroke: rgba(138,173,242,0.28); stroke-width: 0.28; stroke-dasharray: 1 1.4; animation: flow-dash 5.6s linear infinite; vector-effect: non-scaling-stroke; }
      .schema-brain-constellation circle { stroke: rgba(255,255,255,0.45); stroke-width: 0.32; vector-effect: non-scaling-stroke; }
      .schema-node-cyan { fill: #6ce3ff; }
      .schema-node-green { fill: #75efb8; }
      .schema-node-violet { fill: #b399ff; }
      .schema-node-amber { fill: #ffd27a; }
      .schema-brain-core { position: absolute; inset: 50% auto auto 50%; width: 190px; height: 190px; transform: translate(-50%, -50%); display: grid; place-items: center; }
      .schema-brain-core .brain-core { width: 190px; height: 190px; transform: scale(0.86); }
      .schema-flow-brain-caption { display: grid; justify-items: center; gap: 4px; text-align: center; }
      .schema-flow-brain-caption strong { color: #f6f8ff; font-size: 16px; font-weight: 600; }
      .schema-flow-brain-caption span { max-width: 250px; color: #7d89a1; font: 9px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .schema-flow-status { display: flex; align-items: center; gap: 7px; color: #7b879e; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
      .schema-flow-status i { width: 5px; height: 5px; border-radius: 999px; background: #75efb8; box-shadow: 0 0 10px #75efb8; }
      .schema-flow-status span { color: #5e6a82; }
      .schema-flow-network { position: absolute; inset: 0; z-index: 2; pointer-events: none; }
      .schema-flow-network svg { width: 100%; height: 100%; display: block; overflow: visible; }
      .schema-flow-arc { fill: none; stroke-width: 0.32; stroke-linecap: round; opacity: 0.3; vector-effect: non-scaling-stroke; }
      .schema-flow-arc-in { stroke: url(#schema-flow-in-gradient); }
      .schema-flow-arc-out { stroke: url(#schema-flow-out-gradient); animation-delay: -2.8s; }
      .schema-flow-energy-glow, .schema-flow-energy-arc { fill: none; stroke-linecap: round; stroke-dasharray: 16 36; stroke-dashoffset: 0; animation-name: schema-energy-travel; animation-timing-function: linear; animation-iteration-count: infinite; vector-effect: non-scaling-stroke; }
      .schema-flow-energy-glow { stroke-width: 4; opacity: 0.3; filter: url(#schema-flow-pulse-blur); }
      .schema-flow-energy-glow-in { stroke: url(#schema-flow-pulse-in); }
      .schema-flow-energy-glow-out { stroke: url(#schema-flow-pulse-out); }
      .schema-flow-energy-arc { stroke-width: 1.25; filter: drop-shadow(0 0 3px rgba(146,211,255,0.75)); }
      .schema-flow-energy-arc-in { stroke: url(#schema-flow-pulse-in); }
      .schema-flow-energy-arc-out { stroke: url(#schema-flow-pulse-out); filter: drop-shadow(0 0 3px rgba(152,239,199,0.58)); }
      .schema-flow-footer-label { position: absolute; bottom: 12px; z-index: 2; color: #64718a; font: 8px/1 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.13em; text-transform: uppercase; }
      .schema-flow-footer-left { left: 24%; }
      .schema-flow-footer-right { right: 22%; }
      .narrative-lab .design-lab-foot { max-width: 1500px; }
      .narrative-lab .design-lab-foot .footer-pulse { margin-right: 5px; vertical-align: 1px; }
      @keyframes signal-breathe { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(4px); } }
      @keyframes output-breathe { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(-4px); } }
      @keyframes flow-dash { to { stroke-dashoffset: -24; } }
      @keyframes packet-in-one { 0%, 100% { transform: translate(0, 0); opacity: 0.3; } 45% { transform: translate(65%, 18%); opacity: 1; } 78% { transform: translate(260%, 45%); opacity: 0; } }
      @keyframes packet-in-two { 0%, 100% { transform: translate(0, 0); opacity: 0.2; } 45% { transform: translate(85%, -14%); opacity: 1; } 78% { transform: translate(220%, -30%); opacity: 0; } }
      @keyframes packet-out-one { 0%, 22% { transform: translate(-40%, 0); opacity: 0; } 50% { transform: translate(30%, -12%); opacity: 1; } 100% { transform: translate(240%, -32%); opacity: 0; } }
      @keyframes packet-out-two { 0%, 19% { transform: translate(-30%, 0); opacity: 0; } 48% { transform: translate(45%, 15%); opacity: 1; } 100% { transform: translate(210%, 45%); opacity: 0; } }
      @keyframes brain-ring { 0%, 100% { opacity: 0.48; } 50% { opacity: 1; transform: rotate(24deg) scaleX(0.76); } }
      @keyframes core-breathe { 0%, 100% { filter: brightness(0.96); } 50% { filter: brightness(1.16); } }
      @keyframes reactor-spin { to { transform: translate(-50%, -50%) rotate(342deg) scaleY(0.6); } }
      @keyframes reactor-scan { 0%, 100% { opacity: 0.1; transform: scaleX(0.25); } 50% { opacity: 0.9; transform: scaleX(1); } }
      @keyframes control-pulse { 0%, 100% { opacity: 0.25; transform: scale(0.7); } 50% { opacity: 1; transform: scale(1.25); } }
      @keyframes schema-page-arrive { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(3px); } }
      @keyframes schema-task-ready { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(-3px); } }
      @keyframes schema-energy-travel { to { stroke-dashoffset: -52; } }
      @media (max-width: 1080px) {
        .narrative-lab { padding: 20px 18px 14px; }
        .concept-view-loop { gap: 18px; padding-left: 22px; padding-right: 22px; }
        .reactor-side-panel { right: 14px; }
        .reactor-stage-copy-right { right: 190px; }
        .orbit-source-1 { left: 18%; }
        .orbit-output-1 { right: 17%; }
      }
      @media (max-width: 820px) {
        .narrative-lab { overflow: auto; grid-template-rows: auto auto auto auto; }
        .narrative-stage { min-height: 700px; overflow: visible; }
        .narrative-stage-head { align-items: flex-start; flex-direction: column; gap: 10px; }
        .narrative-stage-description { text-align: left; }
        .concept-view-loop { min-height: 620px; grid-template-columns: 1fr; align-content: center; gap: 22px; overflow: visible; }
        .concept-core-wrap { order: -1; }
        .flow-network, .flow-caption { display: none; }
        .concept-view-reactor { min-height: 620px; }
        .reactor-side-panel { top: auto; right: 15px; bottom: 16px; }
        .reactor-stage-copy-right { right: 22px; }
        .concept-view-control { min-height: 700px; grid-template-columns: 1fr; }
        .control-feed-panel, .control-actions-panel { border: 0; }
        .control-graph-panel { min-height: 340px; order: -1; }
        .concept-view-schema-flow { min-height: 720px; overflow: visible; }
        .schema-flow-foreground { height: auto; min-height: 720px; grid-template-columns: 1fr; align-content: center; gap: 24px; }
        .schema-flow-brain-panel { order: -1; }
        .schema-flow-network, .schema-flow-footer-label { display: none; }
      }
      @media (prefers-reduced-motion: reduce) {
        .narrative-lab *, .narrative-lab *::before, .narrative-lab *::after { animation-duration: 0.001ms !important; animation-iteration-count: 1 !important; }
      }
      .narrative-lab .design-lab-live { color: #e4e4e7; }
      .narrative-lab .design-lab-live i,
      .narrative-lab .footer-pulse,
      .narrative-lab .core-telemetry i,
      .narrative-lab .control-panel-status i,
      .narrative-lab .control-graph-foot i,
      .narrative-lab .action-queue-note i,
      .narrative-lab .reactor-state i,
      .narrative-lab .reactor-panel-footer i { background: #d4d4d8; box-shadow: 0 0 10px rgba(244,244,245,0.58); }
      .narrative-lab .signal-tone-cyan,
      .narrative-lab .output-tone-cyan,
      .narrative-lab .schema-tone-cyan,
      .narrative-lab .control-tone-cyan,
      .narrative-lab .action-queue-cyan { --tone: #f4f4f5; }
      .narrative-lab .signal-tone-green,
      .narrative-lab .output-tone-green,
      .narrative-lab .schema-tone-green,
      .narrative-lab .control-tone-green,
      .narrative-lab .action-queue-green { --tone: #d4d4d8; }
      .narrative-lab .signal-tone-violet,
      .narrative-lab .output-tone-violet,
      .narrative-lab .schema-tone-violet,
      .narrative-lab .control-tone-violet,
      .narrative-lab .action-queue-violet { --tone: #a1a1aa; }
      .narrative-lab .signal-tone-amber,
      .narrative-lab .output-tone-amber,
      .narrative-lab .schema-tone-amber,
      .narrative-lab .control-tone-amber { --tone: #e4e4e7; }
      .narrative-lab .schema-tone-pink { --tone: #71717a; }
      .narrative-lab .brain-core-rings i { border-color: rgba(244,244,245,0.24); }
      .narrative-lab .brain-core-rings i:nth-child(2) { border-color: rgba(161,161,170,0.34); }
      .narrative-lab .brain-core-rings i:nth-child(3) { border-color: rgba(212,212,216,0.42); }
      .narrative-lab .brain-core-orb { background: radial-gradient(circle at 35% 26%, #ffffff, #d4d4d8 28%, #71717a 68%, #27272a); box-shadow: 0 0 0 9px rgba(244,244,245,0.06), 0 0 42px rgba(212,212,216,0.3), 0 22px 55px rgba(0,0,0,0.34); }
      .narrative-lab .brain-core-orb b { background: #ffffff; box-shadow: 0 0 12px rgba(255,255,255,0.85); }
      .narrative-lab .flow-network path { stroke: rgba(244,244,245,0.22); }
      .narrative-lab .flow-network path:nth-child(2n),
      .narrative-lab .flow-network path:nth-child(3n) { stroke: rgba(212,212,216,0.2); }
      .narrative-lab .flow-packet { --packet-tone: #d4d4d8; opacity: 0.55; }
      .narrative-lab .reactor-orbit { border-color: rgba(244,244,245,0.18); }
      .narrative-lab .reactor-orbit-two { border-color: rgba(161,161,170,0.24); }
      .narrative-lab .reactor-orbit-three { border-color: rgba(212,212,216,0.22); }
      .narrative-lab .reactor-core-wrap .brain-core-orb { background: radial-gradient(circle at 35% 26%, #ffffff, #e4e4e7 28%, #71717a 68%, #27272a); box-shadow: 0 0 0 14px rgba(244,244,245,0.06), 0 0 62px rgba(212,212,216,0.32), 0 0 110px rgba(161,161,170,0.18); }
      .narrative-lab .reactor-core-wrap .brain-core-rings i,
      .narrative-lab .reactor-core-wrap .brain-core-rings i:nth-child(2),
      .narrative-lab .reactor-core-wrap .brain-core-rings i:nth-child(3) { border-color: rgba(244,244,245,0.3); }
      .narrative-lab .reactor-core-scan { background: linear-gradient(90deg, transparent, rgba(244,244,245,0.58), transparent); box-shadow: 0 0 18px rgba(244,244,245,0.52); }
      .narrative-lab .reactor-state span,
      .narrative-lab .reactor-state small,
      .narrative-lab .reactor-panel-footer { color: #a1a1aa; }
      .narrative-lab .control-graph-svg circle { fill: #a1a1aa; }
      .narrative-lab .control-graph-label,
      .narrative-lab .control-graph-label.label-people,
      .narrative-lab .control-graph-label.label-deals,
      .narrative-lab .control-graph-label.label-tasks,
      .narrative-lab .control-graph-label.label-ideas { color: #d4d4d8; }
      .narrative-lab .control-graph-pulse { background: #f4f4f5; box-shadow: 0 0 16px rgba(244,244,245,0.68); }
      .narrative-lab .schema-node-cyan,
      .narrative-lab .schema-node-green,
      .narrative-lab .schema-node-violet,
      .narrative-lab .schema-node-amber,
      .narrative-lab .schema-node-real { fill: #d4d4d8; }
      .narrative-lab .schema-brain-constellation line { stroke: rgba(244,244,245,0.18); }
      .narrative-lab .schema-brain-constellation circle { fill: #d4d4d8; stroke: rgba(255,255,255,0.42); }
      .narrative-lab .schema-live-graph { width: min(100%, 420px); height: clamp(250px, 42vh, 380px); aspect-ratio: auto; }
      .narrative-lab .schema-live-graph .graph-canvas-shell { width: 100%; height: 100%; }
      .narrative-lab .schema-live-graph .graph-svg { cursor: default; }
      .narrative-lab .schema-live-graph .graph-relationship-arc { stroke-dasharray: 2 18; animation: graph-lab-arc-shimmer 6.8s linear infinite; }
      .narrative-lab .schema-live-graph .graph-relationship-arc:nth-of-type(4n) { animation-delay: -2.4s; }
      .narrative-lab .schema-live-graph .graph-relationship-arc:nth-of-type(5n) { animation-delay: -4.1s; }
      .narrative-lab .schema-live-graph .graph-relationship-arc-glow { stroke-dasharray: 1 24; animation-duration: 8.4s; opacity: 0.18; }
      @keyframes graph-lab-arc-shimmer { 0% { stroke-dashoffset: 0; opacity: 0.16; } 42% { opacity: 0.42; } 100% { stroke-dashoffset: -48; opacity: 0.16; } }
      .narrative-lab .schema-flow-energy-arc-in,
      .narrative-lab .schema-flow-energy-arc-out,
      .narrative-lab .schema-flow-energy-glow-in,
      .narrative-lab .schema-flow-energy-glow-out { filter: drop-shadow(0 0 3px rgba(244,244,245,0.62)); }
      .narrative-lab .futuristic-graph { background: transparent; }
      .graph-pulse-line { animation: graph-pulse 7s linear infinite; }
      .graph-activity-panel { position: absolute; right: 14px; top: 14px; z-index: 4; width: min(270px, calc(100% - 28px)); display: grid; gap: 0; padding: 0; border: 1px solid transparent; border-radius: 12px; background: transparent; box-shadow: none; backdrop-filter: blur(0); transition: padding 180ms ease, gap 180ms ease, background 180ms ease, border-color 180ms ease, box-shadow 180ms ease, backdrop-filter 180ms ease; }
      .graph-activity-panel:hover, .graph-activity-panel:focus-within { gap: 9px; padding: 10px 12px; border-color: rgba(212,212,216,0.18); background: rgba(12,12,14,0.82); box-shadow: 0 18px 42px rgba(0,0,0,0.24), inset 0 1px 0 rgba(255,255,255,0.04); backdrop-filter: blur(18px); }
      .graph-activity-head { min-width: 0; max-height: 0; opacity: 0; overflow: hidden; transform: translateY(-3px); display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 11px; transition: max-height 180ms ease, opacity 180ms ease, transform 180ms ease; }
      .graph-activity-panel:hover .graph-activity-head, .graph-activity-panel:focus-within .graph-activity-head { max-height: 24px; opacity: 1; transform: translateY(0); }
      .graph-activity-head span { text-transform: uppercase; letter-spacing: 0.08em; font-weight: 750; }
      .graph-activity-head strong { min-width: 0; color: var(--ink); font-size: 12px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .graph-activity-mode { margin-left: auto; padding: 3px 7px; border: 1px solid rgba(212,212,216,0.18); border-radius: 999px; background: rgba(255,255,255,0.05); color: var(--muted); font: inherit; font-size: 10px; cursor: pointer; white-space: nowrap; }
      .graph-activity-mode:hover, .graph-activity-mode:focus-visible { border-color: rgba(255,255,255,0.32); color: var(--ink); outline: none; }
      .graph-activity-plot { height: 58px; min-width: 0; position: relative; cursor: ew-resize; touch-action: none; user-select: none; }
      .graph-activity-plot:focus-visible { border-radius: 5px; }
      .graph-activity-plot svg { display: block; width: 100%; height: 100%; overflow: visible; }
      .graph-activity-bar { fill: rgba(161,161,170,0.28); transition: fill 140ms ease; }
      .graph-activity-bar.active { fill: rgba(244,244,245,0.86); }
      .graph-activity-line { fill: none; stroke: rgba(218,218,224,0.72); stroke-width: 1.6; vector-effect: non-scaling-stroke; stroke-linecap: round; stroke-linejoin: round; }
      .graph-activity-cursor { stroke: rgba(255,255,255,0.62); stroke-width: 1; vector-effect: non-scaling-stroke; stroke-dasharray: 2 3; }
      .graph-activity-point { fill: #ffffff; stroke: rgba(255,255,255,0.32); stroke-width: 1; vector-effect: non-scaling-stroke; }
      .graph-controls { display: flex; gap: 8px; }
      .graph-controls-inline { position: static; z-index: auto; }
      .graph-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; vertical-align: middle; line-height: 18px; white-space: nowrap; border: 0; background: var(--surface-strong); color: var(--ink); border-radius: 7px; padding: 8px 12px; font-size: 12px; cursor: pointer; box-shadow: none; }
      .graph-button > svg { display: block; flex: 0 0 auto; }
      .graph-button { min-height: 36px; font-weight: 500; transition: background 140ms ease, color 140ms ease; }
      .view-chip:hover:not(:disabled), .settings-button:hover, .health-button:hover { background: var(--surface-muted); }
      .deals-page .graph-button.deal-icon-action { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 32px; height: 32px; min-height: 32px; padding: 0; gap: 0; border-radius: 7px; background: transparent; color: var(--muted); box-shadow: none; }
      .deals-page .deal-icon-action:hover:not(:disabled) { background: var(--surface-muted); color: var(--ink); }
      .deals-page .deal-kanban-card-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
      .deals-page .deal-kanban-card-actions .deal-icon-action { width: 28px; height: 28px; min-height: 28px; border-radius: 6px; border-color: transparent; background: transparent; color: var(--muted); }
      .deals-page .deal-kanban-card-actions svg { width: 16px; height: 16px; flex-shrink: 0; stroke-width: 2; }
      .deals-page .deal-kanban-card-actions .deal-icon-action:hover, .deals-page .deal-kanban-card-actions .deal-icon-action[data-state="open"] { color: var(--ink); background: var(--surface-muted); }
      .action-menu-content { z-index: 160; min-width: 160px; max-width: var(--radix-dropdown-menu-content-available-width); max-height: var(--radix-dropdown-menu-content-available-height); overflow-y: auto; padding: 5px; border: 1px solid rgba(255,255,255,0.14); border-radius: 9px; background: #27272a; color: #fafafa; box-shadow: 0 18px 45px rgba(0,0,0,0.4); }
      .action-menu-item { display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 6px 9px; border-radius: 5px; font-size: 13px; cursor: default; outline: none; user-select: none; }
      .action-menu-item[data-highlighted] { background: rgba(255,255,255,0.08); }
      .action-menu-item[data-disabled] { opacity: 0.45; pointer-events: none; }
      .is-spinning { animation: action-spin 1s linear infinite; }
      @keyframes action-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .is-spinning { animation: none; } }
      .graph-button:hover:not(:disabled) { background: rgba(255,255,255,0.10); }
      .graph-button:disabled { opacity: 0.52; cursor: not-allowed; }
      .graph-button-active { background: rgba(255,255,255,0.08); border-color: var(--line-strong); }
      .icon-button { width: 38px; height: 38px; padding: 0; border-radius: 7px; border: 0; background: transparent; color: var(--ink); cursor: pointer; box-shadow: none; display: inline-flex; align-items: center; justify-content: center; }
      .icon-button:hover:not(:disabled) { background: var(--surface-muted); }
      .graph-flow-column-head .graph-flow-source-filter-button { width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: rgba(161,161,170,0.8); box-shadow: none; }
      .graph-flow-column-head .graph-flow-source-filter-button:hover, .graph-flow-column-head .graph-flow-source-filter-button:focus-visible, .graph-flow-column-head .graph-flow-source-filter-button.graph-button-active { border: 0; background: rgba(244,244,245,0.08); color: rgba(244,244,245,0.92); }
      .graph-flow-column-head .graph-flow-source-filter-button .settings-icon { width: 14px; height: 14px; }
      .graph-note { position: absolute; left: 14px; bottom: 14px; z-index: 2; font-size: 12px; color: var(--muted); padding: 8px 10px; border-radius: 999px; background: var(--surface-strong); border: 1px solid var(--line); }
      .graph-controls-inline { position: static; }
      .graph-style-menu-shell, .graph-filter-menu-shell { position: relative; }
      .graph-style-menu { position: absolute; right: 0; bottom: calc(100% + 10px); min-width: 300px; max-height: min(640px, calc(100vh - 32px)); overflow-y: auto; display: grid; gap: 14px; padding: 14px; border-radius: 16px; border: 1px solid var(--line); background: var(--panel); box-shadow: var(--shadow-float); backdrop-filter: blur(18px); z-index: 8; }
      .graph-filter-menu { position: absolute; right: 0; bottom: calc(100% + 10px); min-width: 220px; max-height: min(70vh, 560px); overflow-y: auto; display: grid; gap: 4px; padding: 6px; border-radius: 14px; border: 1px solid var(--line); background: var(--panel); box-shadow: var(--shadow-float); backdrop-filter: blur(18px); z-index: 9; }
      .graph-filter-group { display: grid; gap: 4px; }
      .graph-filter-group + .graph-filter-group { margin-top: 4px; padding-top: 8px; border-top: 1px solid var(--line); }
      .graph-filter-group-label { padding: 4px 10px 2px; color: var(--muted); font-size: 10px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; }
      .menu-item { width: 100%; border: 0; background: transparent; color: var(--muted); border-radius: 10px; padding: 9px 10px; display: flex; align-items: center; justify-content: space-between; gap: 16px; font-size: 13px; text-align: left; cursor: pointer; }
      .menu-item:hover, .menu-item.selected { background: rgba(255,255,255,0.07); color: var(--ink); }
      .menu-item-check { width: 16px; text-align: center; color: var(--ink); }
      .graph-menu-field { display: grid; gap: 8px; font-size: 12px; color: var(--muted); }
      .graph-menu-field.disabled { opacity: 0.55; }
      .graph-menu-field span { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; }
      .graph-option-grid { display: flex; flex-wrap: wrap; gap: 8px; }
      .graph-option-button { border: 0; background: var(--surface); color: var(--muted); border-radius: 7px; padding: 8px 12px; font-size: 12px; line-height: 1; cursor: pointer; transition: background 140ms ease, border-color 140ms ease, color 140ms ease; }
      .graph-option-button:hover { background: rgba(255,255,255,0.06); color: var(--ink); }
      .graph-option-button.selected { background: rgba(255,255,255,0.12); border-color: rgba(255,255,255,0.28); color: var(--ink); }
      .graph-option-button:disabled { cursor: not-allowed; }
      .graph-type-color-grid { display: grid; gap: 6px; }
      .graph-type-color-row { display: grid; grid-template-columns: minmax(0, 1fr) 36px; align-items: center; gap: 8px; }
      .graph-domain-color-swatch { display: block; height: 18px; border: 1px solid var(--line); border-radius: 4px; }
      .graph-type-color-name { min-width: 0; overflow: hidden; color: var(--ink); font-size: 11px !important; text-transform: none !important; letter-spacing: 0 !important; white-space: nowrap; text-overflow: ellipsis; }
      .graph-type-color-swatch { width: 100%; height: 28px; box-sizing: border-box; padding: 0; appearance: none; -webkit-appearance: none; border: 1px solid var(--line); border-radius: 7px; background: transparent; cursor: pointer; overflow: hidden; }
      .graph-type-color-swatch::-webkit-color-swatch-wrapper { padding: 0; }
      .graph-type-color-swatch::-webkit-color-swatch { border: 0; border-radius: 6px; }
      .graph-fixed-labels text { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .legend { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
      .legend span { font-size: 12px; color: var(--muted); padding: 6px 8px; border-radius: 999px; background: var(--surface); border: 1px solid var(--line); text-transform: lowercase; }
      .task-section, .recent-list, .health-list { display: grid; gap: 12px; }
      .task-section { width: min(680px, 100%); margin: 0 auto; }
      .filter-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; width: min(680px, 100%); margin: 0 auto 14px; }
      .filter-label { color: var(--muted); font-size: 12px; font-weight: 700; }
      .shadcn-select-trigger { display: inline-flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 36px; width: min(100%, 280px); border: 0; background: var(--surface); color: var(--ink); border-radius: 8px; padding: 7px 10px 7px 12px; font: inherit; font-size: 13px; font-weight: 650; cursor: pointer; box-shadow: none; }
      .shadcn-select-trigger:hover { border-color: var(--line-strong); background: rgba(255,255,255,0.07); }
      .shadcn-select-trigger[data-disabled] { cursor: wait; opacity: 0.68; }
      .shadcn-select-icon { display: inline-flex; align-items: center; justify-content: center; align-self: center; width: 16px; height: 16px; color: var(--muted); font-size: 15px; line-height: 1; }
      .shadcn-select-content { z-index: 110; min-width: var(--radix-select-trigger-width); max-height: min(320px, var(--radix-select-content-available-height)); overflow: hidden; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--ink); box-shadow: 0 18px 48px rgba(0,0,0,0.28); }
      .shadcn-select-viewport { padding: 5px; }
      .shadcn-select-scroll { display: flex; align-items: center; justify-content: center; height: 24px; color: var(--muted); }
      .shadcn-select-trigger.overlay-frequency-select { width: auto; min-width: 140px; }
      .shadcn-select-item { position: relative; display: flex; min-height: 32px; align-items: center; border-radius: 6px; padding: 6px 30px 6px 9px; color: var(--ink); font-size: 13px; line-height: 1.35; cursor: default; outline: none; user-select: none; }
      .shadcn-select-item[data-highlighted] { background: rgba(255,255,255,0.08); color: var(--ink); }
      .shadcn-select-item[data-state="checked"] { background: rgba(255,255,255,0.06); }
      .shadcn-select-check { position: absolute; right: 9px; display: inline-flex; align-items: center; color: var(--accent-strong); font-size: 12px; }
      .list-loading-state { min-height: 104px; display: flex; align-items: center; justify-content: center; gap: 10px; border: 1px solid rgba(148,163,184,0.16); border-radius: 14px; background: var(--surface); color: var(--muted); font-size: 13px; font-weight: 700; }
      .loading-spinner { width: 16px; height: 16px; border-radius: 999px; border: 2px solid rgba(148,163,184,0.32); border-top-color: var(--accent-strong); animation: spin 700ms linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      .task-section-compact .task { padding: 10px 12px; }
      .task-group { display: grid; gap: 12px; border-top: 1px solid var(--line); padding-top: 14px; }
      .task-group:first-child { border-top: 0; padding-top: 0; }
      .task { padding: 12px 14px; border-radius: 14px; background: var(--surface); border: 1px solid rgba(148,163,184,0.16); line-height: 1.45; }
      .task-preview-button { cursor: pointer; transition: transform 160ms ease, box-shadow 160ms ease, border-color 160ms ease; }
      .task-preview-button:hover { transform: translateY(-1px); box-shadow: 0 18px 36px rgba(0,0,0,0.18); border-color: rgba(255,255,255,0.16); }
      .task.done { opacity: 0.6; }
      .assignee-row { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 9px; }
      .assignee-pill { display: inline-flex; align-items: center; min-height: 22px; padding: 3px 8px; border-radius: 999px; border: 1px solid rgba(148,163,184,0.18); background: rgba(255,255,255,0.05); color: var(--muted); font-size: 11px; font-weight: 700; }
      .assignee-pill.invalid { color: #fecaca; border-color: rgba(252,165,165,0.34); background: rgba(127,29,29,0.2); }
      .meta { font-size: 12px; color: var(--muted); }
      .recent-item, .health-item { padding: 14px; border-radius: 14px; background: var(--surface); border: 1px solid rgba(148,163,184,0.16); }
      .recent-item strong { display: block; margin-bottom: 6px; }
      .health-item.high { border-color: rgba(164,69,69,0.35); }
      .health-item.medium { border-color: rgba(188,123,77,0.35); }
      .card-copy { margin-top: 8px; line-height: 1.5; color: var(--ink); }
      .schema { white-space: pre-wrap; font-size: 12px; line-height: 1.5; max-height: 360px; overflow: auto; }
      .recents-panel { display: flex; flex-direction: column; min-width: 0; height: 100%; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); overflow: hidden; }
      .recents-head { position: relative; z-index: 2; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 18px; padding: 18px 30px; border-bottom: 1px solid var(--line); }
      .recents-head-copy { min-width: 0; }
      .recents-head h1 { margin: 0; font-size: 29px; line-height: 1.08; letter-spacing: -0.035em; }
      .recents-controls { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 10px; }
      .recents-kind-switch, .recents-activity-switch { display: inline-flex; align-items: center; gap: 3px; padding: 3px; border: 0; border-radius: 9px; background: var(--surface-muted); }
      .recents-kind-switch button, .recents-activity-switch button { min-height: 33px; padding: 0 14px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font-size: 12px; font-weight: 700; cursor: pointer; }
      .recents-kind-switch button.active, .recents-activity-switch button.active { background: var(--surface-strong); color: var(--ink); box-shadow: none; }
      .recents-kind-switch button:hover, .recents-activity-switch button:hover { color: var(--ink); }
      .recents-collection-shell { position: relative; }
      .recents-collection-trigger { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 172px; max-width: min(250px, 36vw); min-height: 41px; padding: 0 12px; border: 0; border-radius: 9px; background: var(--surface-muted); color: var(--ink); font-size: 12px; font-weight: 700; cursor: pointer; }
      .recents-collection-trigger:hover, .recents-collection-trigger.active { border-color: var(--line-strong); background: var(--surface); }
      .recents-collection-trigger span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .recents-filter-reset { width: 41px; height: 41px; flex: 0 0 auto; border-radius: 9px; }
      .recents-filter-reset.active { color: var(--ink); }
      .recents-filter-reset:hover:not(:disabled), .recents-filter-reset:focus-visible:not(:disabled) { background: transparent !important; color: var(--ink); outline: none; }
      .recents-filter-reset:disabled { opacity: 0.32; cursor: default; }
      .recents-collection-chevron { color: var(--muted); font-size: 16px; line-height: 1; }
      .graph-filter-menu.recents-collection-menu { top: calc(100% + 8px); right: 0; bottom: auto; min-width: max(220px, 100%); max-width: min(320px, calc(100vw - 40px)); max-height: min(50vh, 360px); }
      .recents-collection-empty { margin: 3px 4px 2px; padding: 10px 8px 3px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; line-height: 1.45; }
      .recents-scroll { min-height: 0; flex: 1; overflow-y: auto; padding: 24px 30px 40px; }
      .recents-source-filter { width: 100%; max-width: none; min-width: 0; box-sizing: border-box; display: flex; align-items: flex-start; justify-content: center; gap: 5px; margin: 0 0 22px; }
      .recents-source-strip { min-width: 0; flex: 0 1 auto; width: max-content; max-width: calc(100% - 32px); display: flex; align-items: center; gap: 5px; padding: 1px 1px 8px; overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; -webkit-overflow-scrolling: touch; -webkit-mask-image: linear-gradient(to right, transparent, #000 10px, #000 calc(100% - 12px), transparent); mask-image: linear-gradient(to right, transparent, #000 10px, #000 calc(100% - 12px), transparent); }
      .recents-source-pill { --source-accent: var(--accent-strong); flex: 0 0 auto; min-height: 27px; display: inline-flex; align-items: center; gap: 4px; padding: 0 7px; border: 0; border-radius: 999px; background: var(--surface); color: var(--muted); font-size: 10px; font-weight: 700; white-space: nowrap; cursor: pointer; transition: border-color 140ms ease, background 140ms ease, color 140ms ease, opacity 140ms ease; }
      .recents-source-pill:hover { border-color: color-mix(in srgb, var(--source-accent) 55%, var(--line)); color: var(--ink); }
      .recents-source-pill.active { border-color: color-mix(in srgb, var(--source-accent) 40%, var(--line)); background: color-mix(in srgb, var(--source-accent) 8%, var(--surface)); color: var(--ink); }
      .recents-source-pill:not(.active) .recents-source-pill-icon { opacity: 0.45; }
      .recents-source-pill:focus-visible, .recents-source-toggle-all:focus-visible { background: var(--ink); color: var(--bg); }
      .recents-source-pill.empty { opacity: 0.68; }
      .recents-source-pill.empty:hover, .recents-source-pill.empty:focus-visible { opacity: 1; }
      .recents-source-pill-icon { width: 14px; height: 14px; flex: 0 0 auto; display: grid; place-items: center; }
      .recents-source-pill-icon .graph-flow-card-source { width: 14px; height: 14px; border: 0; border-radius: 0; background: none; }
      .recents-source-pill-icon svg { width: 13px; height: 13px; }
      .recents-source-pill small { color: var(--muted); font-size: 9px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .recents-source-pill-assistant-chat { --source-accent: #a78bfa; }
      .recents-source-pill-whatsapp { --source-accent: #5bd48b; }
      .recents-source-pill-gmail { --source-accent: #f28b82; }
      .recents-source-pill-substack { --source-accent: #d7c49e; }
      .recents-source-pill-youtube { --source-accent: #ff6b6b; }
      .recents-source-pill-google-calendar, .recents-source-pill-calendar { --source-accent: #7dd3fc; }
      .recents-source-pill-granola { --source-accent: #f5c26b; }
      .recents-source-pill-rss { --source-accent: #fb923c; }
      .recents-source-pill-webhook { --source-accent: #94a3b8; }
      .recents-source-pill-cli { --source-accent: #67e8f9; }
      .recents-source-pill-direct-edit { --source-accent: #fda4af; }
      .recents-source-pill-slack { --source-accent: #c084fc; }
      .recents-source-pill-unknown { --source-accent: #a1a1aa; }
      .recents-source-toggle-all { flex: 0 0 27px; width: 27px; justify-content: center; margin-top: 1px; padding: 0; border-color: var(--line-strong); }
      .recents-groups { display: grid; gap: 29px; }
      .recents-groups-pages { width: min(760px, 100%); margin-inline: auto; }
      .recents-group h2 { margin: 0 0 12px; color: var(--muted); font-size: 11px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; }
      .recents-list { display: grid; gap: 6px; }
      .recents-item { min-width: 0; width: 100%; display: flex; align-items: center; gap: 14px; padding: 12px 14px; border: 1px solid transparent; border-radius: 9px; background: var(--surface); color: var(--ink); text-align: left; cursor: pointer; transition: border-color 140ms ease, background 140ms ease, transform 140ms ease; }
      .recents-item:hover { border-color: var(--line-strong); background: var(--surface-muted); }
      .recents-item.selected { border-color: var(--line-strong); background: var(--surface-muted); }
      .recents-page-glyph { width: 37px; height: 37px; flex: 0 0 auto; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--muted); }
      .recents-item-copy { min-width: 0; flex: 1; display: grid; gap: 4px; }
      .recents-item-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .recents-item-copy strong { font-size: 13px; font-weight: 720; }
      .recents-item-source { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; }
      .recents-item-source-icon { display: grid; flex: 0 0 auto; place-items: center; }
      .recents-item-source-icon .graph-flow-card-source { width: 16px; height: 16px; border: 0; border-radius: 0; background: none; }
      .recents-item-source-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .recents-item-time { color: var(--muted); font-size: 11px; }
      .recents-item-time { flex: 0 0 auto; padding-left: 10px; white-space: nowrap; }
      .recents-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(158px, 1fr)); align-content: start; gap: 13px; }
      .recents-gallery .recents-item { position: relative; display: block; aspect-ratio: 1; padding: 0; overflow: hidden; }
      .recents-gallery .recents-item:hover { transform: translateY(-2px); }
      .recents-gallery .recents-item-copy { display: none; }
      .recents-gallery .recents-thumbnail { position: absolute; inset: 0; }
      .recents-thumbnail { display: grid; place-items: center; width: 100%; height: 100%; overflow: hidden; border-radius: inherit; background: var(--surface-muted); }
      .recents-thumbnail img { display: block; width: 100%; height: 100%; object-fit: cover; }
      .recents-state { width: min(390px, 100%); margin: min(12vh, 100px) auto 0; padding: 24px; text-align: center; }
      .recents-state-filtered { margin-top: 28px; }
      .recents-state-icon { width: 46px; height: 46px; display: grid; place-items: center; margin: 0 auto 16px; border: 1px solid var(--line-strong); border-radius: 13px; background: var(--surface); color: var(--muted); font-size: 25px; font-weight: 600; }
      .recents-state h2 { margin: 0; font-size: 17px; letter-spacing: -0.02em; }
      .recents-state p { margin: 9px auto 0; color: var(--muted); font-size: 13px; line-height: 1.55; }
      .recents-error .recents-state-icon { color: #fda4af; border-color: rgba(253,164,175,0.24); background: rgba(253,164,175,0.08); }
      .recents-retry { min-height: 36px; margin-top: 20px; padding: 0 17px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--surface-strong); color: var(--ink); font-size: 12px; font-weight: 750; cursor: pointer; }
      .recents-retry:hover { background: var(--surface-muted); }
      .recents-continuation { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; margin: 28px auto 0; padding: 16px 0 4px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; }
      .recents-continuation-pages { width: min(760px, 100%); }
      .recents-continuation strong { color: var(--muted); font-weight: 650; }
      .recents-continuation p { width: 100%; margin: 0; color: #fda4af; text-align: center; }
      .recents-load-more { min-height: 30px; padding: 0 11px; border: 1px solid var(--line-strong); border-radius: 7px; background: var(--surface); color: var(--ink); font-size: 11px; font-weight: 700; cursor: pointer; }
      .recents-load-more:hover:not(:disabled) { background: var(--surface-muted); }
      .recents-load-more:disabled { opacity: 0.55; cursor: wait; }
      .recents-continuation-warning { color: #fda4af; }
      .recents-loading { display: grid; gap: 8px; }
      .recents-loading-pages { width: min(760px, 100%); margin-inline: auto; }
      .recents-loading span { display: block; height: 63px; border-radius: 9px; background: var(--surface); opacity: 0.7; animation: recents-pulse 1.6s ease-in-out infinite alternate; }
      .recents-loading span:nth-child(2n) { opacity: 0.48; }
      .recents-loading-gallery { grid-template-columns: repeat(auto-fill, minmax(158px, 1fr)); gap: 13px; }
      .recents-loading-gallery span { height: auto; aspect-ratio: 0.8; }
      @keyframes recents-pulse { from { opacity: 0.42; } to { opacity: 0.8; } }
      @media (prefers-reduced-motion: reduce) { .recents-item, .recents-loading span { animation: none; transition: none; } }
      .explorer-shell { --explorer-tree-width: 310px; height: 100%; min-height: 0; display: grid; grid-template-columns: minmax(220px, var(--explorer-tree-width)) 8px minmax(0, 1fr); border: 1px solid var(--line); background: var(--panel); overflow: hidden; }
      .explorer-tree { min-height: 0; overflow: auto; background: color-mix(in srgb, var(--panel) 92%, #000 8%); padding: 8px 0 12px; }
      .explorer-resizer { min-height: 0; cursor: col-resize; border-left: 1px solid var(--line); border-right: 1px solid var(--line); background: color-mix(in srgb, var(--panel) 86%, #000 14%); position: relative; }
      .explorer-resizer::after { content: ""; position: absolute; top: 50%; left: 50%; width: 2px; height: 42px; border-radius: 999px; background: rgba(148,163,184,0.28); transform: translate(-50%, -50%); }
      .explorer-resizer:hover,
      .explorer-resizer:focus-visible { background: rgba(125,211,252,0.16); outline: none; }
      .explorer-resizer:hover::after,
      .explorer-resizer:focus-visible::after { background: var(--accent-strong); }
      body.explorer-resizing { cursor: col-resize; user-select: none; }
      .explorer-tree-head { min-height: 36px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 2px 10px 6px 12px; color: var(--muted); }
      .explorer-tree-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; }
      .explorer-view-toggle { flex: none; display: inline-flex; align-items: center; padding: 2px; border: 0; border-radius: 8px; background: rgba(255,255,255,0.035); }
      .explorer-toggle-button { height: 24px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font-size: 11px; font-weight: 650; cursor: pointer; }
      .explorer-toggle-button:hover { color: var(--ink); }
      .explorer-toggle-button.active { background: var(--surface); color: var(--ink); box-shadow: 0 1px 0 rgba(255,255,255,0.06), 0 8px 18px rgba(2,6,23,0.18); }
      .explorer-row { width: 100%; min-width: 0; height: 26px; padding: 0 10px 0 calc(10px + var(--depth, 0) * 14px); border: 0; background: transparent; color: var(--muted); display: grid; grid-template-columns: 14px 18px minmax(0, 1fr); align-items: center; gap: 4px; text-align: left; font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer; }
      .explorer-row:hover { background: rgba(255,255,255,0.05); color: var(--ink); }
      .explorer-row.selected { background: rgba(125,211,252,0.12); color: var(--ink); }
      .explorer-twist { color: var(--muted); font-size: 13px; text-align: center; }
      .explorer-glyph { width: 18px; height: 18px; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; color: var(--muted); background: rgba(255,255,255,0.045); font-size: 10px; font-weight: 800; }
      .explorer-glyph.folder { color: var(--accent-strong); background: rgba(125,211,252,0.10); }
      .explorer-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .explorer-recents { display: grid; gap: 2px; padding: 0 6px 10px; }
      .explorer-recent-row { width: 100%; min-width: 0; min-height: 42px; padding: 7px 8px; border: 0; border-radius: 7px; background: transparent; color: var(--muted); display: grid; grid-template-columns: 22px minmax(0, 1fr); align-items: start; gap: 7px; text-align: left; cursor: pointer; }
      .explorer-recent-row:hover { background: rgba(255,255,255,0.05); color: var(--ink); }
      .explorer-recent-row.selected { background: rgba(125,211,252,0.12); color: var(--ink); }
      .explorer-recent-copy { min-width: 0; display: grid; gap: 3px; }
      .explorer-recent-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 12px/1.25 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink); }
      .explorer-recent-meta { font-size: 11px; color: var(--muted); }
      .explorer-viewer { min-width: 0; min-height: 0; overflow: hidden; display: grid; grid-template-rows: auto minmax(0, 1fr); background: var(--bg); }
      .explorer-viewer.empty { display: grid; grid-template-rows: minmax(0, 1fr); place-items: center; }
      .explorer-viewer-head { min-width: 0; min-height: 48px; padding: 10px 14px; border-bottom: 1px solid var(--line); display: grid; align-content: center; gap: 3px; }
      .explorer-viewer-path-row { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; }
      .explorer-viewer-actions { display: inline-flex; align-items: center; gap: 6px; }
      .explorer-header-button { width: 30px; height: 30px; box-shadow: none; color: var(--muted); }
      .explorer-header-button:hover,
      .explorer-header-button:focus-visible,
      .explorer-header-button.copied { color: var(--accent-strong); border-color: var(--accent-strong); background: rgba(125,211,252,0.12); }
      .explorer-header-button svg { width: 15px; height: 15px; }
      .explorer-viewer-head strong,
      .explorer-viewer-head .meta { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .explorer-viewer-body { min-height: 0; overflow: auto; padding: 18px 20px; }
      .explorer-viewer-body .markdown-shell { max-width: 920px; }
      .page-content-preview { display: grid; gap: 16px; min-width: 0; }
      .page-content-preview .page-image-carousel { min-width: 0; }
      .page-section-label { display: block; margin-bottom: 7px; color: var(--muted); font-size: 10px; font-weight: 750; letter-spacing: 0.08em; text-transform: uppercase; }
      .page-summary-card,
      .page-contact-card { min-width: 0; padding: 13px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
      .page-timeline-card { min-width: 0; padding: 13px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
      .page-summary-card p { max-width: 76ch; margin: 0; color: var(--muted); font-size: 13px; line-height: 1.55; }
      .page-contact-list { display: grid; gap: 9px; margin: 0; padding: 0; list-style: none; }
      .page-contact-row { display: grid; grid-template-columns: minmax(90px, 0.35fr) minmax(0, 1fr) auto; align-items: center; gap: 10px; min-width: 0; }
      .page-contact-kind { color: var(--muted); font-size: 12px; font-weight: 700; }
      .page-contact-value { min-width: 0; overflow-wrap: anywhere; color: var(--ink); font-size: 13px; }
      a.page-contact-value { color: var(--accent-strong); text-decoration: none; }
      a.page-contact-value:hover { text-decoration: underline; }
      .page-contact-badges { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
      .page-contact-badge { padding: 2px 7px; border-radius: 999px; background: rgba(125,211,252,0.14); color: var(--accent-strong); font-size: 10px; font-weight: 750; text-transform: uppercase; }
      .page-contact-verified { color: var(--muted); font-size: 10px; }
      @media (max-width: 640px) { .page-contact-row { grid-template-columns: 1fr; gap: 3px; } .page-contact-badges { justify-content: flex-start; } }
      .page-body-section { min-width: 0; border-top: 1px solid var(--line); padding-top: 18px; }
      .page-body-section .tailwind-prose { font-size: 15px; line-height: 1.75; }
      .page-body-section .markdown-shell img { display: block; width: 100%; height: auto; max-width: 100%; max-height: none; margin: 18px 0; border-radius: 0; }
      .page-timeline-list { position: relative; display: grid; gap: 15px; margin: 10px 0 0; padding: 4px 0 4px 22px; list-style: none; }
      .page-timeline-list::before { content: ""; position: absolute; top: 14px; bottom: 14px; left: 7px; width: 1px; background: var(--line-strong); }
      .page-timeline-item { position: relative; min-width: 0; }
      .page-timeline-node { position: absolute; z-index: 1; top: 16px; left: -21px; width: 12px; height: 12px; border: 3px solid var(--panel); border-radius: 999px; background: var(--accent); box-shadow: 0 0 0 1px var(--line-strong); }
      .page-timeline-item-card { min-width: 0; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-muted); }
      .page-timeline-item-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; color: var(--muted); font: 10px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .page-timeline-item-meta .graph-flow-card-source { width: 22px; height: 22px; flex: 0 0 auto; }
      .page-timeline-source-label { color: var(--muted); }
      .page-timeline-description { margin: 7px 0 0; color: var(--ink); font-size: 13px; font-weight: 650; line-height: 1.48; }
      .page-timeline-source-message { margin: 5px 0 0; color: var(--muted); font-size: 11px; line-height: 1.45; }
      .page-timeline-empty { margin: 0; color: var(--muted); font-size: 12px; }
      .explorer-page-preview { max-width: 920px; }
      .explorer-text-preview { margin: 0; min-height: 100%; white-space: pre-wrap; word-break: break-word; background: transparent; color: var(--ink); font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .explorer-media-frame { height: 100%; min-height: 0; display: grid; place-items: center; }
      .explorer-media-frame img { display: block; max-width: 100%; max-height: 100%; object-fit: contain; }
      .explorer-pdf-frame { width: 100%; height: 100%; min-height: 640px; border: 0; background: #fff; }
      .explorer-unsupported { height: 100%; display: grid; place-items: center; align-content: center; gap: 14px; }
      .explorer-document-preview { min-height: 100%; display: grid; place-items: center; align-content: center; gap: 16px; text-align: center; }
      .explorer-document-icon { width: 64px; height: 64px; border-radius: 18px; display: inline-flex; align-items: center; justify-content: center; background: rgba(125,211,252,0.12); color: var(--accent-strong); font-size: 20px; font-weight: 800; }
      .explorer-document-copy { display: grid; gap: 7px; max-width: 460px; }
      .explorer-document-copy h3 { margin: 0; font-size: 18px; }
      .explorer-document-copy p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
      .explorer-open-blob { text-decoration: none; display: inline-flex; align-items: center; justify-content: center; }
      .markdown-shell { color: var(--ink); }
      .markdown-shell img { display: block; width: auto; max-width: 100%; max-height: 620px; margin: 18px auto; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); object-fit: contain; }
      .empty-copy { color: var(--muted); font-size: 14px; }
      .tailwind-prose { color: var(--ink); font-size: 14px; line-height: 1.7; }
      .tailwind-prose:focus { outline: none; }
      .tailwind-prose > *:first-child { margin-top: 0; }
      .tailwind-prose > *:last-child { margin-bottom: 0; }
      .tailwind-prose p,
      .tailwind-prose ul,
      .tailwind-prose ol,
      .tailwind-prose blockquote,
      .tailwind-prose pre,
      .tailwind-prose table { margin: 0 0 0.95em; }
      .tailwind-prose h1,
      .tailwind-prose h2,
      .tailwind-prose h3,
      .tailwind-prose h4 { color: var(--ink); margin: 0 0 0.55em; }
      .tailwind-prose h1 { font-size: 1.45rem; }
      .tailwind-prose h2 { font-size: 1.2rem; }
      .tailwind-prose h3 { font-size: 1rem; text-transform: none; letter-spacing: -0.01em; }
      .tailwind-prose h4 { font-size: 0.95rem; }
      .tailwind-prose a { color: var(--accent-strong); text-decoration: underline; text-underline-offset: 0.18em; }
      .tailwind-prose a:hover { color: #d4d4d8; }
      .tailwind-prose strong { color: var(--ink); }
      .tailwind-prose code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: rgba(255,255,255,0.08); padding: 0.15em 0.35em; border-radius: 0.35rem; }
      .tailwind-prose pre { background: var(--pre-bg); color: var(--pre-ink); border-radius: 14px; padding: 14px 16px; overflow: auto; }
      .tailwind-prose pre code { background: transparent; color: inherit; padding: 0; }
      .tailwind-prose ul,
      .tailwind-prose ol { padding-left: 1.2rem; }
      .tailwind-prose li { margin: 0.25em 0; }
      .tailwind-prose ul[data-type="taskList"] { list-style: none; padding-left: 0; }
      .tailwind-prose ul[data-type="taskList"] li { display: flex; align-items: start; gap: 0.6rem; }
      .tailwind-prose ul[data-type="taskList"] li > label { margin-top: 0.18rem; }
      .tailwind-prose blockquote { border-left: 3px solid rgba(255,255,255,0.18); padding-left: 1rem; color: var(--muted); }
      .tailwind-prose hr { border: 0; border-top: 1px solid var(--line); margin: 1rem 0; }
      .tailwind-prose table { width: 100%; border-collapse: collapse; font-size: 13px; }
      .tailwind-prose th,
      .tailwind-prose td { border: 1px solid rgba(31,26,23,0.08); padding: 0.55rem 0.65rem; text-align: left; }
      .tailwind-prose th { background: rgba(31,26,23,0.04); }
      .sidecar-shell { position: absolute; top: 0; right: 0; z-index: 20; width: min(var(--sidecar-resized-width, 560px), 48vw); height: 100vh; padding: 0; overflow: hidden; pointer-events: none; }
      .sidecar-resize-handle { position: absolute; z-index: 30; top: 0; left: -1px; width: 2px; height: 100%; padding: 0; border: 0; outline: 0; box-shadow: none; appearance: none; background: transparent !important; cursor: col-resize; touch-action: none; pointer-events: none; }
      .preview-open .sidecar-resize-handle { pointer-events: auto; }
      .sidecar-resizing, .sidecar-resizing * { cursor: col-resize !important; user-select: none !important; }
      .sidecar-panel { height: 100%; overflow: auto; opacity: 0; transform: translateX(100%); pointer-events: none; transition: opacity 240ms ease, transform 240ms ease; background: var(--panel); border-left: 1px solid var(--line); backdrop-filter: blur(18px); padding: 0; will-change: transform, opacity; }
      .preview-open .sidecar-shell { pointer-events: auto; }
      .preview-open .sidecar-panel { opacity: 1; transform: translateX(0); pointer-events: auto; }
      .sidecar-head { position: sticky; top: 0; z-index: 2; display: grid; gap: 14px; padding: 26px 28px 18px; border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--panel) 94%, transparent); backdrop-filter: blur(18px); }
      .sidecar-title-row { display: flex; justify-content: space-between; gap: 18px; align-items: start; }
      .sidecar-title-copy { min-width: 0; display: grid; gap: 8px; }
      .sidecar-page-title { margin: 0; color: var(--ink); font-size: 21px; line-height: 1.18; letter-spacing: -0.02em; }
      .sidecar-path-row { min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .sidecar-path-row > .meta { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sidecar-title-copy h2 { margin: 0; font-size: 25px; line-height: 1.12; overflow-wrap: anywhere; }
      .sidecar-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
      .sidecar-close-button { width: 30px; height: 30px; }
      .sidecar-meta-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .sidecar-chip { display: inline-flex; align-items: center; min-height: 25px; padding: 4px 9px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--muted); font-size: 11px; font-weight: 700; }
      .sidecar-chip.strong { color: var(--ink); border-color: var(--line-strong); background: rgba(255,255,255,0.08); }
      .sidecar-chip.visibility-public { color: #2563eb; border-color: rgba(37,99,235,0.32); background: rgba(37,99,235,0.10); }
      .sidecar-error { color: var(--danger); font-size: 12px; line-height: 1.4; }
      .sidecar-body { min-width: 0; padding: 18px 28px 34px; display: grid; gap: 16px; }
      .sidecar-summary { color: var(--muted); overflow-wrap: anywhere; font-style: italic; }
      .sidecar-summary .tailwind-prose { font-size: 12px; line-height: 1.45; color: var(--muted); font-style: italic; }
      .sidecar-summary .tailwind-prose p,
      .sidecar-summary .tailwind-prose ul,
      .sidecar-summary .tailwind-prose ol,
      .sidecar-summary .tailwind-prose blockquote { margin: 0 0 0.4em; }
      .sidecar-summary .tailwind-prose p:empty { display: none; }
      .sidecar-summary .tailwind-prose p:has(> br.ProseMirror-trailingBreak:only-child) { display: none; }
      .sidecar-summary .tailwind-prose > *:last-child { margin-bottom: 0; }
      .sidecar-metadata { min-width: 0; }
      .sidecar-metadata summary { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 12px; list-style: none; }
      .sidecar-metadata summary::-webkit-details-marker { display: none; }
      .sidecar-metadata summary::before { content: "›"; display: inline-block; font-size: 15px; line-height: 1; transition: transform 140ms ease; }
      .sidecar-metadata[open] summary::before { transform: rotate(90deg); }
      .sidecar-metadata-records { margin: 10px 0 0; padding-top: 2px; border-top: 1px solid var(--line); }
      .sidecar-metadata-records > div { display: grid; grid-template-columns: minmax(112px, 0.35fr) minmax(0, 1fr); gap: 14px; padding: 8px 0; border-bottom: 1px solid var(--line); font-size: 12px; line-height: 1.45; }
      .sidecar-metadata-records > div:last-child { border-bottom: 0; }
      .sidecar-metadata-records dt { color: var(--muted); text-transform: capitalize; }
      .sidecar-metadata-records dd { min-width: 0; margin: 0; color: var(--ink); overflow-wrap: anywhere; }
      .sidecar-metadata-list { display: grid; gap: 4px; margin: 0; padding-left: 18px; }
      .sidecar-metadata-list li { padding-left: 2px; }
      .sidecar-metadata-object { display: grid; gap: 5px; margin: 0; }
      .sidecar-metadata-object > div { display: grid; grid-template-columns: minmax(90px, 0.42fr) minmax(0, 1fr); gap: 8px; }
      .sidecar-metadata-object dt { color: var(--muted); }
      .sidecar-metadata-object dd { margin: 0; }
      .sidecar-metadata-link { color: var(--accent-strong); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
      .sidecar-metadata-link:hover { color: var(--ink); }
      .sidecar-metadata-status { display: inline-flex; align-items: center; min-height: 22px; padding: 3px 8px; border: 1px solid var(--line-strong); border-radius: 999px; background: var(--surface); color: var(--ink); font-size: 11px; font-weight: 700; text-transform: capitalize; }
      .sidecar-metadata-empty { color: var(--muted); font-style: italic; }
      .sidecar-summary .tailwind-prose h1,
      .sidecar-summary .tailwind-prose h2,
      .sidecar-summary .tailwind-prose h3,
      .sidecar-summary .tailwind-prose h4 { font-size: 12px; line-height: 1.4; margin: 0 0 0.35em; text-transform: none; letter-spacing: 0; color: var(--muted); font-style: italic; }
      .sidecar-section { display: grid; gap: 11px; }
      .sidecar-section h3 { margin: 0; }
      .sidecar-link-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .sidecar-link-button { min-width: 0; border: 0; background: var(--surface); color: var(--ink); border-radius: 12px; padding: 10px 11px; text-align: left; cursor: pointer; display: grid; gap: 4px; }
      .sidecar-link-button:hover { border-color: var(--line-strong); background: rgba(255,255,255,0.07); }
      .sidecar-link-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 700; }
      .sidecar-link-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--muted); }
      .sidecar-document { border-top: 1px solid var(--line); padding-top: 18px; }
      .sidecar-document.has-link-sections { border-bottom: 1px solid var(--line); padding-bottom: 18px; }
      .sidecar-document .tailwind-prose { font-size: 15px; line-height: 1.75; }
      .sidecar-body .page-images,
      .sidecar-body .page-image-carousel { min-width: 0; }
      .sidecar-document .markdown-shell img { display: block; width: 100%; height: auto; max-width: 100%; max-height: none; margin: 18px 0; border-radius: 0; }
      @keyframes graph-pulse {
        from { stroke-dashoffset: 0; }
        to { stroke-dashoffset: -46; }
      }
      @keyframes splash-icon { from { opacity: 0; } to { opacity: 1; } }
      @keyframes splash-progress {
        0% { transform: translateX(-115%); }
        55%, 100% { transform: translateX(255%); }
      }
      @media (max-width: 1100px) {
        .split { grid-template-columns: 1fr; }
        main { padding: 16px 16px 12px; }
        .graph-wrap { height: 420px; }
        .graph-wrap-expanded { min-height: 360px; height: auto; }
        .section-head, .graph-footer { align-items: center; flex-direction: row; }
        .graph-toolbar { justify-content: flex-end; align-self: flex-start; }
        .graph-style-menu, .graph-filter-menu { right: 0; left: auto; }
        .view-stage-list { justify-content: center; }
        .list-page-card { width: 100%; max-width: 760px; }
        .view-tasks.preview-open .list-page-card { max-width: 760px; margin: 0 auto; }
        .topline { gap: 12px; }
        .page-shell.preview-open { --sidecar-width: 0px; }
        .sidecar-shell { position: fixed; top: 0; right: 0; bottom: 0; left: auto; width: min(var(--sidecar-resized-width, 560px), 92vw); height: 100vh; padding: 0; z-index: 10; }
        .sidecar-panel { border-top: 0; border-radius: 0; }
        .view-recents.preview-open { --sidecar-width: var(--sidecar-resized-width, min(560px, 48vw)); }
        .view-recents.preview-open main { padding-right: calc(16px + var(--sidecar-width)); }
        .view-recents .sidecar-shell { position: absolute; width: min(var(--sidecar-resized-width, 560px), 48vw); }
        .sidecar-link-grid { grid-template-columns: 1fr; }
        .analytics-grid { grid-template-columns: 1fr; }
      }
      @media (max-width: 760px) {
        .graph-footer, .graph-stats { flex-wrap: wrap; }
        .graph-scope-trigger { max-width: min(220px, 42vw); }
        .dashboard-search { width: min(100%, 280px); min-width: 0; }
        .graph-focus-banner { grid-template-columns: minmax(0, 1fr) auto; }
        .graph-focus-mode-toggle { grid-column: 1 / -1; justify-self: start; }
        .recents-head { padding: 20px 18px 17px; }
        .recents-scroll { padding: 18px 18px 30px; }
      }
      @media (max-width: 640px) {
        .sidecar-shell { left: 0; width: 100vw; }
        .view-recents.preview-open { --sidecar-width: 0px; }
        .view-recents.preview-open main { padding-right: 16px; }
        .view-recents .sidecar-shell { position: fixed; width: 100vw; }
        .recents-head, .recents-scroll { padding-left: 14px; padding-right: 14px; }
        .recents-controls { justify-content: flex-start; gap: 8px; }
        .recents-collection-trigger { max-width: min(250px, calc(100vw - 56px)); }
        .recents-activity-switch button, .recents-kind-switch button { padding: 0 10px; }
        .recents-item-time { display: none; }
        .recents-gallery { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
        .analytics-head { align-items: flex-start; flex-direction: column; }
        .analytics-metrics { grid-template-columns: 1fr; }
        .analytics-event { align-items: flex-start; flex-direction: column; }
        .overlay-head, .overlay-section-head, .overlay-queue-head { align-items: flex-start; flex-direction: column; }
        .overlay-metrics { grid-template-columns: 1fr; }
        .overlay-record { align-items: flex-start; flex-direction: column; }
        .overlay-record-actions { width: 100%; justify-content: flex-start; }
        .overlay-empty { align-items: flex-start; flex-wrap: wrap; }
        .overlay-empty .graph-button { margin-left: 54px; }
      }
    </style>
  </head>
  <body data-dashboard-base-path="${escapeHtmlAttribute(normalizedDashboardBasePath)}">
    <div id="root"></div>
    ${dashboardDevReloadScript(devVersionPath)}
    <script type="module" src="/assets/${dashboardBundleFilename}${assetVersion ? `?v=${assetVersion}` : ''}"></script>
  </body>
</html>`;
}

function escapeHtmlAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function dashboardDevReloadScript(devVersionPath) {
  if (!isDashboardDevRuntime()) return '';
  return `<script>
(() => {
  let version = null;
  const check = async () => {
    try {
      const response = await fetch(${JSON.stringify(devVersionPath)}, { cache: 'no-store' });
      if (!response.ok) return;
      const nextVersion = await response.text();
      if (version === null) version = nextVersion;
      else if (nextVersion !== version) window.location.reload();
    } catch {}
  };
  void check();
  window.setInterval(check, 700);
})();
</script>`;
}

export async function buildTasksPayload(config, db = null, requestUrl = new URL('/api/tasks', 'http://127.0.0.1'), { actor = null } = {}) {
  const taskPages = await readTaskPages(config);
  const activeMembers = db ? await listActiveMembers(db) : [];
  const activeMemberMap = memberMapByPersonSlug(activeMembers);
  const currentMember = await resolveCurrentMember(db, actor);
  const useMemberDefault = !requestUrl.searchParams.has('assignee') && requestUrl.searchParams.get('default') === 'me';
  const requestedAssignee = useMemberDefault ? currentMember : await resolveRequestedAssignee(db, requestUrl, actor);
  const hasAssigneeFilter = requestUrl.searchParams.has('assignee') || Boolean(requestedAssignee);
  const filteredPages = hasAssigneeFilter
    ? requestedAssignee
      ? taskPages.filter((task) => task.assignee_slugs.includes(requestedAssignee.person_slug))
      : []
    : taskPages;
  const sections = groupTaskPages(filteredPages, activeMemberMap);
  const openItems = sections.flatMap((section) => section.items).filter((item) => !item.completed);
  return {
    slug: 'tasks',
    markdown: '',
    source: 'task_pages',
    members: activeMembers,
    filters: {
      assignee: requestedAssignee?.person_slug || null,
      actor_email: actor?.email || null,
      current_member: currentMember,
    },
    sections,
    meta: {
      open_tasks: openItems.length,
      task_pages: taskPages.length,
      invalid_assignments: sections
        .flatMap((section) => section.items)
        .reduce((count, item) => count + item.invalid_assignees.length, 0),
    },
  };
}

async function readTaskPages(config) {
  const taskDir = path.join(config.brainDir, 'tasks');
  const files = await listMarkdownFiles(taskDir).catch(() => []);
  const pages = [];
  for (const fullPath of files) {
    if (isTaskDocumentationFile(fullPath)) continue;
    const raw = await fs.readFile(fullPath, 'utf8');
    const slug = slugFromPath(config.brainDir, fullPath);
    const parsed = parseMarkdownPage(raw, slug);
    const stat = await fs.stat(fullPath);
    const status = normalizeStatus(parsed.frontmatter.status, 'open');
    pages.push({
      slug,
      title: parsed.title,
      markdown: parsed.bodyContentMarkdown,
      status,
      readiness: normalizeReadiness(parsed.frontmatter.readiness),
      execution_mode: normalizeExecutionMode(parsed.frontmatter.execution_mode),
      completed: status === 'done' || status === 'archived',
      priority: normalizePriority(parsed.frontmatter.priority),
      due: normalizeDateValue(parsed.frontmatter.due),
      assignee_slugs: normalizeSlugList(parsed.frontmatter.assignees),
      source_slugs: normalizeSlugList(parsed.frontmatter.source),
      updated_at: stat.mtime.toISOString(),
    });
  }
  return pages.sort(compareTasks);
}

async function listMarkdownFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

function isTaskDocumentationFile(fullPath) {
  return isDocumentationMarkdownFile(path.basename(fullPath));
}

function isDocumentationMarkdownFile(filename) {
  const basename = String(filename || '').toLowerCase();
  return basename === 'readme.md' || basename === 'filing.md';
}

function groupTaskPages(taskPages, activeMemberMap) {
  const headings = [
    ['open', 'Open'],
    ['in_progress', 'In Progress'],
    ['waiting', 'Waiting'],
    ['done', 'Done'],
    ['archived', 'Archived'],
  ];
  return headings
    .map(([status, heading]) => ({
      heading,
      items: taskPages
        .filter((task) => task.status === status)
        .map((task) => ({
          slug: task.slug,
          completed: task.completed,
          markdown: task.title,
          title: task.title,
          status: task.status,
          readiness: task.readiness,
          execution_mode: task.execution_mode,
          priority: task.priority,
          due: task.due,
          assignees: resolveAssignees(task.assignee_slugs, activeMemberMap),
          invalid_assignees: task.assignee_slugs.filter((assignee) => !activeMemberMap.has(assignee)),
          source_slugs: task.source_slugs,
          updated_at: task.updated_at,
        })),
    }))
    .filter((section) => section.items.length > 0);
}

async function resolveRequestedAssignee(db, requestUrl, actor) {
  const requested = requestUrl.searchParams.get('assignee')?.trim();
  if (requested && requested !== 'me') {
    return db ? findActiveMemberByPersonSlug(db, requested) : null;
  }
  if (requested === 'me' && db && actor?.email) {
    return findActiveMemberByEmail(db, actor.email);
  }
  return null;
}

async function resolveCurrentMember(db, actor) {
  if (!db || !actor?.email) return null;
  return findActiveMemberByEmail(db, actor.email);
}

function resolveAssignees(assigneeSlugs, activeMemberMap) {
  return assigneeSlugs
    .map((assignee) => activeMemberMap.get(assignee))
    .filter(Boolean);
}

function normalizeSlugList(value) {
  const values = Array.isArray(value)
    ? value
    : String(value || '').split(',');
  return values
    .map((entry) => String(entry).trim().replace(/^['"]|['"]$/g, '').replace(/\.md$/i, ''))
    .filter(Boolean);
}

function normalizeStatus(value, fallback) {
  const normalized = String(value || fallback).trim().toLowerCase();
  return ['open', 'in_progress', 'waiting', 'done', 'archived', 'triage', 'assigned', 'converted'].includes(normalized)
    ? normalized
    : fallback;
}

function normalizePriority(value) {
  const normalized = String(value || 'p3').trim().toLowerCase();
  return ['p0', 'p1', 'p2', 'p3'].includes(normalized) ? normalized : 'p3';
}

function normalizeReadiness(value) {
  const normalized = String(value || 'underspecified').trim().toLowerCase();
  return ['underspecified', 'ready'].includes(normalized) ? normalized : 'underspecified';
}

function normalizeExecutionMode(value) {
  const normalized = String(value || 'agent').trim().toLowerCase();
  return ['agent', 'user', 'interactive'].includes(normalized) ? normalized : 'agent';
}

function normalizeDateValue(value) {
  const text = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function compareTasks(a, b) {
  return priorityRank(a.priority) - priorityRank(b.priority)
    || dueSortValue(a.due) - dueSortValue(b.due)
    || b.updated_at.localeCompare(a.updated_at)
    || a.slug.localeCompare(b.slug);
}

function priorityRank(priority) {
  return { p0: 0, p1: 1, p2: 2, p3: 3 }[priority] ?? 3;
}

function dueSortValue(due) {
  return due ? Date.parse(`${due}T00:00:00Z`) : Number.MAX_SAFE_INTEGER;
}

export async function buildPreviewPayload(config, db, requestUrl, { dashboardSurface = 'local' } = {}) {
  const sourceSlug = requestUrl.searchParams.get('from')?.trim();
  const target = requestUrl.searchParams.get('target')?.trim();
  if (!sourceSlug || !target) throw new Error('Preview requires both from and target.');
  const slug = resolveMarkdownLink(sourceSlug, target);
  if (!slug) throw new Error(`Unsupported preview target: ${target}`);
  const domainScope = await resolveDomainScope(config, requestUrl);
  return buildPagePayloadForSlug(config, db, slug, { domainScope, dashboardSurface });
}

export async function buildExplorerTreePayload(config, { dashboardSurface = 'local' } = {}) {
  const root = await explorerEntryForPath(config.brainDir, config.brainDir, true);
  return {
    root,
    meta: {
      surface: dashboardSurface,
      ...(dashboardSurface === 'local' ? { root_path: config.brainDir } : {}),
    },
  };
}

export async function buildRecentsPayload(
  config,
  db,
  requestUrl = new URL('http://127.0.0.1'),
  { dashboardSurface = 'local' } = {},
) {
  const activity = requestUrl.searchParams.get('activity') || 'updated';
  const kind = requestUrl.searchParams.get('kind') || 'pages';
  if (!['updated', 'added', 'viewed'].includes(activity) || !['pages', 'images'].includes(kind)) {
    const error = new Error('Stream requires activity=updated|added|viewed and kind=pages|images.');
    error.statusCode = 400;
    throw error;
  }
  const requestedLimit = Number.parseInt(requestUrl.searchParams.get('limit') || '80', 10);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(250, requestedLimit)) : 80;
  const requestedOffset = Number.parseInt(requestUrl.searchParams.get('offset') || '0', 10);
  const offset = Number.isFinite(requestedOffset) ? Math.max(0, requestedOffset) : 0;
  const requestedCollection = requestUrl.searchParams.get('collection')?.trim() || null;
  const rawPageType = requestUrl.searchParams.get('page_type')?.trim().toLowerCase() || '';
  const requestedPageTypes = rawPageType && !['all', 'all-types', 'all_page_types'].includes(rawPageType)
    ? rawPageType.split(',').map((value) => value.trim()).filter(Boolean)
    : [];
  const domainScope = await resolveDomainScope(config, requestUrl);
  const loadedDomainRegistry = await loadDomainRegistry(config);
  const domainDefinitions = loadedDomainRegistry.valid
    ? Object.entries(loadedDomainRegistry.registry.domains)
      .map(([id, definition]) => ({ id, name: definition.name || id }))
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
    : [];
  const sharedGroups = await listSharedGroups(db);
  const viewedAt = await dashboardPageViews(db);
  const pagePaths = [];
  await walkRecentPagePaths(config, config.brainDir, pagePaths);
  const availableSlugs = new Set(pagePaths.map((relativePath) => relativePath.replace(/\.md$/i, '')));
  const curatedCollections = sharedGroups.map((group) => ({
    id: group.slug,
    title: group.title,
    count: new Set(group.pages.map((page) => page.page_slug).filter((slug) => availableSlugs.has(slug))).size,
    source: 'curated',
  }));
  const titleCounts = new Map();
  for (const collection of curatedCollections) {
    const key = collection.title.toLocaleLowerCase();
    titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
  }
  const collections = curatedCollections.map((collection) => {
    const titleKey = collection.title.toLocaleLowerCase();
    if (titleCounts.get(titleKey) === 1) return collection;
    return {
      ...collection,
      title: `${collection.title} (${collection.id})`,
    };
  });
  const selectedCollection = requestedCollection
    ? sharedGroups.find((group) => group.slug === requestedCollection || group.redirect_from.includes(requestedCollection))
    : null;
  const selectedSlugs = requestedCollection
    ? new Set(selectedCollection?.pages.map((page) => page.page_slug) || [])
    : null;
  const items = [];
  const pageTypeCounts = new Map();
  for (const relativePath of pagePaths) {
    const slug = relativePath.replace(/\.md$/i, '');
    // Build the filter vocabulary from the canonical path as well as parsed
    // content. This keeps the menu complete when an older or malformed page
    // cannot be parsed, and means meetings remain discoverable even when they
    // are not in the first visible activity batch.
    const inferredPageType = slug.split('/')[0] || 'unknown';
    pageTypeCounts.set(inferredPageType, (pageTypeCounts.get(inferredPageType) || 0) + 1);
    if (selectedSlugs && !selectedSlugs.has(slug)) continue;
    let parsed;
    let stats;
    try {
      [parsed, stats] = await Promise.all([
        fs.readFile(safeExplorerPath(config.brainDir, relativePath), 'utf8').then((raw) => parseMarkdownPage(raw, slug)),
        fs.stat(safeExplorerPath(config.brainDir, relativePath)),
      ]);
    } catch {
      continue;
    }
    const pageType = String(parsed.type || inferredPageType).trim().toLowerCase() || inferredPageType;
    if (requestedPageTypes.length && !requestedPageTypes.includes(pageType)) continue;
    if (domainScope.length && !pageMatchesDomainScope(parsed.frontmatter, domainScope)) continue;
    const metadataCreatedAt = parsed.frontmatter.created_at || parsed.frontmatter.created || null;
    const createdAt = validIsoTimestamp(metadataCreatedAt) || stats.birthtime.toISOString();
    const timelineSource = parsed.timeline_entries.find((entry) => entry.provenance?.source_type)?.provenance;
    const parent = {
      slug,
      type: parsed.type,
      title: parsed.title || path.posix.basename(relativePath),
      path: relativePath,
      source_type: timelineSource?.source_type || null,
      source_label: timelineSource?.source_label || null,
      source_message: timelineSource?.source_message || timelineSource?.source_label || null,
      updated_at: stats.mtime.toISOString(),
      created_at: createdAt,
      viewed_at: viewedAt.get(slug) || null,
    };
    if (kind === 'pages') {
      items.push(parent);
      continue;
    }
    if (dashboardSurface !== 'local') continue;
    const images = await buildPageImagesPayload(config, parsed.frontmatter.images, { sourceSlug: slug });
    for (const image of images) {
      if (!image.mime_type.startsWith('image/')) continue;
      items.push({
        ...parent,
        image: {
          ...image,
          alt: image.alt || image.caption || image.filename,
        },
      });
    }
  }
  const visible = activity === 'viewed' ? items.filter((item) => item.viewed_at) : items;
  const dateFor = (item) => activity === 'viewed'
    ? item.viewed_at
    : activity === 'added'
      ? item.created_at
      : item.image?.updated_at || item.updated_at;
  visible.sort((left, right) => Date.parse(dateFor(right)) - Date.parse(dateFor(left))
    || left.slug.localeCompare(right.slug)
    || (left.image?.path || '').localeCompare(right.image?.path || ''));
  const latestSourceBySlug = new Map((await latestPageProvenanceSources(db))
    .map((source) => [source.page_slug, source]));
  for (const item of visible) {
    const source = latestSourceBySlug.get(item.slug);
    if (!source) continue;
    item.source_type = source.source_type || null;
    item.source_label = source.source_label || null;
    item.source_message = source.source_message || source.source_label || null;
  }
  const sourceTypes = Object.entries(SOURCE_TYPE_DEFINITIONS)
    .map(([type, definition]) => ({ type, label: definition.label }));
  const pageTypeDefinitions = [...pageTypeCounts.entries()]
    .map(([type, count]) => ({ type, label: type || 'Unknown', count }))
    .sort((left, right) => left.label.localeCompare(right.label) || left.type.localeCompare(right.type));
  const distinctSlugsBySource = new Map(sourceTypes.map(({ type }) => [type, new Set()]));
  for (const item of visible) {
    distinctSlugsBySource.get(item.source_type)?.add(item.slug);
  }
  const selectedItems = visible.slice(offset, offset + limit);
  return {
    items: selectedItems,
    collections,
    source_types: sourceTypes,
    source_counts: sourceTypes.map(({ type }) => ({ type, count: distinctSlugsBySource.get(type).size })),
    page_type_definitions: pageTypeDefinitions,
    domain_definitions: domainDefinitions,
    meta: {
      activity,
      kind,
      limit,
      offset,
      total_count: visible.length,
      has_more: offset + selectedItems.length < visible.length,
      next_offset: offset + selectedItems.length < visible.length ? offset + selectedItems.length : null,
      collection: selectedCollection?.slug || requestedCollection,
      domains: domainScope,
      page_type: requestedPageTypes.length ? requestedPageTypes.join(',') : null,
      surface: dashboardSurface,
    },
  };
}

async function walkRecentPagePaths(config, current, pages) {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    const relativePath = path.relative(config.brainDir, fullPath).split(path.sep).join('/');
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || shouldSkipSystemPath(relativePath)) continue;
    if (entry.isDirectory()) {
      await walkRecentPagePaths(config, fullPath, pages);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      if (!matchesIncludeGlobs(relativePath, config.includeGlobs)
        || isExcludedPath(fullPath, relativePath, config.excludeGlobs, config.tasksFile)) continue;
      if (relativePath === 'BRAIN.md') {
        const raw = await fs.readFile(fullPath, 'utf8');
        if (isBrainProfileDocument(raw)) continue;
      }
      pages.push(relativePath);
    }
  }
}

export async function recordDashboardPageView(db, slug, { now = new Date() } = {}) {
  if (db.backend === 'postgres') {
    await db.query(
      "INSERT INTO activity_log (page_slug, activity_type, timestamp, details_json) VALUES ($1, 'dashboard_view', $2, '{}'::jsonb)",
      [slug, now.toISOString()],
    );
    return;
  }
  db.raw.prepare("INSERT INTO activity_log (page_slug, activity_type, timestamp, details_json) VALUES (?, 'dashboard_view', ?, '{}')")
    .run(slug, now.toISOString());
}

async function dashboardPageViews(db) {
  const rows = db.backend === 'postgres'
    ? (await db.query("SELECT page_slug, MAX(timestamp) AS viewed_at FROM activity_log WHERE activity_type = 'dashboard_view' GROUP BY page_slug")).rows
    : db.raw.prepare("SELECT page_slug, MAX(timestamp) AS viewed_at FROM activity_log WHERE activity_type = 'dashboard_view' GROUP BY page_slug").all();
  return new Map(rows.map((row) => [row.page_slug, new Date(row.viewed_at).toISOString()]));
}

function validIsoTimestamp(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function buildExplorerRecentPayload(
  config,
  requestUrl = new URL('http://127.0.0.1'),
  { dashboardSurface = 'local' } = {},
) {
  const requestedLimit = Number.parseInt(requestUrl.searchParams?.get('limit') || '80', 10);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(250, requestedLimit)) : 80;
  const files = await explorerRecentFiles(config.brainDir, config.brainDir);
  files.sort((a, b) => {
    const byDate = Date.parse(b.updated_at) - Date.parse(a.updated_at);
    return byDate || a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true });
  });
  return {
    files: files.slice(0, limit),
    meta: {
      surface: dashboardSurface,
      ...(dashboardSurface === 'local' ? { root_path: config.brainDir } : {}),
      limit,
      total_file_count: files.length,
    },
  };
}

export async function buildExplorerFilePayload(config, requestUrl, { dashboardSurface = 'local' } = {}) {
  const relativePath = normalizeExplorerPath(requestUrl.searchParams.get('path') || '');
  const fullPath = safeExplorerPath(config.brainDir, relativePath);
  const stats = await fs.stat(fullPath);
  if (!stats.isFile()) throw new Error(`Explorer path is not a file: ${relativePath}`);
  const mimeType = mimeTypeForPath(relativePath);
  const kind = viewerKindForMime(mimeType, relativePath);
  const payload = {
    path: relativePath,
    name: path.basename(relativePath),
    kind,
    mime_type: mimeType,
    size: stats.size,
    updated_at: stats.mtime.toISOString(),
    surface: dashboardSurface,
    blob_url: `/api/explorer/blob?${new URLSearchParams({ path: relativePath }).toString()}`,
  };
  if (kind === 'markdown' || kind === 'text') {
    if (stats.size > 1024 * 1024) {
      return { ...payload, kind: 'unsupported', reason: 'Text preview is limited to files under 1 MB.' };
    }
    const text = await fs.readFile(fullPath, 'utf8');
    if (kind !== 'markdown') return { ...payload, text };
    const sourceSlug = relativePath.replace(/\.(?:md|markdown)$/i, '');
    const parsed = parseMarkdownPage(text, sourceSlug);
    return {
      ...payload,
      title: parsed.title,
      type: parsed.type,
      frontmatter: parsed.frontmatter,
      markdown: parsed.bodyContentMarkdown,
      images: dashboardSurface === 'local'
        ? await buildPageImagesPayload(config, parsed.frontmatter.images, { sourceSlug })
        : [],
      text,
    };
  }
  return payload;
}

export async function buildPagePayload(config, db, requestUrl, { dashboardSurface = 'local' } = {}) {
  const slug = requestUrl.searchParams.get('slug')?.trim();
  if (!slug) throw new Error('Page lookup requires slug.');
  const domainScope = await resolveDomainScope(config, requestUrl);
  return buildPagePayloadForSlug(config, db, slug, { domainScope, dashboardSurface });
}

async function canonicalPageExists(config, slug) {
  try {
    const fullPath = resolveBrainMarkdownPath(config.brainDir, slug);
    const stat = await fs.stat(fullPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function buildSharedGroupPayload(config, db, requestUrl) {
  const requestedSlug = publicSlugFromSharedPath(requestUrl.pathname) || requestUrl.searchParams.get('slug')?.trim();
  const group = await getSharedGroup(db, requestedSlug, { resolveRedirect: true });
  if (!group || group.visibility !== 'public') return null;
  const pageRows = await getPagesBySlugs(db, group.pages.map((page) => page.page_slug));
  const pageBySlug = new Map(pageRows.map((row) => [row.slug, row]));
  const items = [];
  for (const member of group.pages) {
    const row = pageBySlug.get(member.page_slug);
    if (!row) continue;
    const rawFiles = await sharedRawFilesForPage(config, group.slug, row, member);
    items.push({
      slug: row.slug,
      title: member.label || row.title,
      page_title: row.title,
      type: row.type,
      summary: member.public_summary || null,
      raw_files: rawFiles,
    });
  }
  return {
    kind: 'group',
    slug: group.slug,
    title: group.title,
    description: group.description,
    redirect_to: group.slug !== requestedSlug ? `/shared/${group.slug}` : null,
    pages: items,
    updated_at: group.updated_at,
  };
}

export async function buildPublicPagePayload(config, requestUrl) {
  const slug = normalizePublicSlug(requestUrl.searchParams.get('slug')?.trim());
  if (!slug) return null;
  const domainScope = await resolveDomainScope(config, requestUrl);
  const resolved = await resolvePublicMarkdownPage(config, slug);
  const page = resolved?.page || null;
  if (!page || !isPublicPage(page.parsed)) return null;
  if (domainScope.length && !pageMatchesDomainScope(page.parsed.frontmatter, domainScope)) return null;
  const canonicalSlug = resolved.slug;
  const attachmentRawPath = attachmentRawPathForPage(canonicalSlug, page.parsed);
  if (attachmentRawPath) {
    const mimeType = publicRawMimeTypeForPath(attachmentRawPath);
    const fullPath = safeBrainPath(config.brainDir, attachmentRawPath);
    const stat = mimeType ? await fs.lstat(fullPath).catch(() => null) : null;
    if (stat?.isSymbolicLink()) return null;
    if (!stat?.isFile()) return null;
    return {
      slug: canonicalSlug,
      redirect_to: canonicalSlug !== slug ? `/public/${canonicalSlug}` : null,
      title: page.parsed.title,
      summary: '',
      markdown: '',
      page_kind: 'attachment',
      attachment_url: publicRawHref(canonicalSlug, attachmentRawPath),
      raw_files: [{ filename: path.posix.basename(attachmentRawPath), url: publicRawHref(canonicalSlug, attachmentRawPath) }],
      images: [],
      updated_at: page.stat.mtime.toISOString(),
      domain_scope: domainScope.length ? domainScope : null,
    };
  }
  const rawFiles = publicRawFiles(page.parsed.frontmatter);
  const markdown = stripDuplicatePublicTitle(await sanitizePublicMarkdown({
    config,
    markdown: page.parsed.compiledTruth,
    sourceSlug: canonicalSlug,
    allowedRawFiles: rawFiles,
    domainScope,
  }), page.parsed.title);
  const linkedRawFiles = publicRawFilesReferencedByMarkdown(markdown, canonicalSlug, rawFiles);
  return {
    slug: canonicalSlug,
    redirect_to: canonicalSlug !== slug ? `/public/${canonicalSlug}` : null,
    title: page.parsed.title,
    summary: page.parsed.summary || extractPageReaderSummary(page.parsed, markdown),
    markdown,
    images: await buildPageImagesPayload(config, page.parsed.frontmatter.images, {
      sourceSlug: canonicalSlug,
      allowedRawFiles: rawFiles,
      publicOnly: true,
    }),
    raw_files: linkedRawFiles.map((rawPath) => ({
      filename: path.posix.basename(rawPath),
      url: publicRawHref(canonicalSlug, rawPath),
    })),
    updated_at: page.stat.mtime.toISOString(),
    domain_scope: domainScope.length ? domainScope : null,
  };
}

async function buildPageImagesPayload(config, images, {
  sourceSlug,
  allowedRawFiles = [],
  publicOnly = false,
} = {}) {
  if (!Array.isArray(images)) return [];
  const allowed = new Set(allowedRawFiles);
  const payload = [];
  for (const image of images) {
    if (!image || typeof image !== 'object' || Array.isArray(image)) continue;
    let rawPath;
    try {
      rawPath = normalizeRawPath(image.path);
    } catch {
      continue;
    }
    if (publicOnly && !allowed.has(rawPath)) continue;
    const mimeType = publicOnly ? publicRawMimeTypeForPath(rawPath) : mimeTypeForPath(rawPath);
    if (!mimeType) continue;
    const fullPath = safeBrainPath(config.brainDir, rawPath);
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    payload.push({
      ...image,
      path: rawPath,
      filename: path.posix.basename(rawPath),
      mime_type: mimeType,
      size: stat.size,
      updated_at: stat.mtime.toISOString(),
      url: publicOnly
        ? publicRawHref(sourceSlug, rawPath)
        : `/api/explorer/blob?${new URLSearchParams({ path: rawPath }).toString()}`,
    });
  }
  return payload;
}

export async function buildSharedRawFilePayload(config, db, requestUrl) {
  const groupSlug = requestUrl.searchParams.get('group')?.trim();
  const pageSlug = normalizePublicSlug(requestUrl.searchParams.get('page')?.trim());
  const requestedRawPath = normalizePublicRawQueryPath(requestUrl.searchParams.get('path'));
  if (!groupSlug || !pageSlug || !requestedRawPath) return null;
  const group = await getSharedGroup(db, groupSlug, { resolveRedirect: true });
  if (!group || group.visibility !== 'public') return null;
  const member = group.pages.find((page) => page.page_slug === pageSlug);
  if (!member) return null;
  const rows = await getPagesBySlugs(db, [pageSlug]);
  const row = rows[0];
  if (!row) return null;
  const allowedRawFiles = sharedRawPathsForPage(row, member);
  if (!allowedRawFiles.includes(requestedRawPath)) return null;
  const mimeType = publicRawMimeTypeForPath(requestedRawPath);
  if (!mimeType) return null;
  const fullPath = safeBrainPath(config.brainDir, requestedRawPath);
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (stat?.isSymbolicLink()) return null;
  if (!stat?.isFile()) return null;
  return {
    group_slug: group.slug,
    page_slug: pageSlug,
    path: requestedRawPath,
    fullPath,
    filename: path.posix.basename(requestedRawPath),
    mime_type: mimeType,
    size: stat.size,
    updated_at: stat.mtime.toISOString(),
  };
}

function stripDuplicatePublicTitle(markdown, title) {
  const expected = String(title || '').trim();
  if (!expected) return markdown;
  const lines = String(markdown || '').split('\n');
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  if (index >= lines.length) return markdown;
  const heading = lines[index].trim().match(/^#\s+(.+)$/);
  if (!heading || heading[1].trim() !== expected) return markdown;
  lines.splice(index, 1);
  while (index < lines.length && !lines[index].trim()) lines.splice(index, 1);
  return lines.join('\n');
}

export async function buildPublicRawFilePayload(config, requestUrl) {
  const slug = normalizePublicSlug(requestUrl.searchParams.get('slug')?.trim());
  if (!slug) return null;
  const requestedRawPath = normalizePublicRawQueryPath(requestUrl.searchParams.get('path'));
  if (!requestedRawPath) return null;
  const resolved = await resolvePublicMarkdownPage(config, slug);
  const page = resolved?.page || null;
  if (!page || !isPublicPage(page.parsed)) return null;
  const attachmentRawPath = attachmentRawPathForPage(resolved.slug, page.parsed);
  const rawFiles = attachmentRawPath ? [attachmentRawPath] : publicRawFiles(page.parsed.frontmatter);
  if (!rawFiles.includes(requestedRawPath)) return null;
  const mimeType = publicRawMimeTypeForPath(requestedRawPath);
  if (!mimeType) return null;
  const fullPath = safeBrainPath(config.brainDir, requestedRawPath);
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (stat?.isSymbolicLink()) return null;
  if (!stat?.isFile()) return null;
  return {
    path: requestedRawPath,
    slug: resolved.slug,
    fullPath,
    filename: path.posix.basename(requestedRawPath),
    mime_type: mimeType,
    size: stat.size,
    updated_at: stat.mtime.toISOString(),
  };
}

export async function updateDashboardPageVisibility(config, db, req, actor = null, { dashboardSurface = 'local' } = {}) {
  if (req.method !== 'POST') {
    const error = new Error('Page visibility updates require POST.');
    error.statusCode = 405;
    throw error;
  }
  const input = await readJsonRequest(req);
  const slug = normalizePublicSlug(input.slug || input.path);
  if (!slug) throw new Error('Page visibility update requires slug.');
  const visibility = normalizePageVisibility(input.visibility);
  const timelineText = `Visibility set to ${visibility} from dashboard${actor?.email ? ` by ${actor.email}` : ''}.`;
  await updatePageVisibility({
    config,
    pagePath: slug,
    visibility,
    publicRawFiles: input.public_raw_files,
    timelineEntry: timelineText,
    timelineProvenance: {
      event_id: `dashboard:page-visibility:${slug}:${randomUUID()}`,
      source_type: 'direct_edit',
      source_label: actor?.email ? `BigBrain dashboard (${actor.email})` : 'BigBrain dashboard',
      source_message: timelineText,
    },
  });
  return buildPagePayloadForSlug(config, db, slug, { dashboardSurface });
}

async function buildPagePayloadForSlug(config, db, slug, { domainScope = [], dashboardSurface = 'local' } = {}) {
  const pageSlug = normalizeDashboardPageSlug(slug);
  const fullPath = resolveBrainMarkdownPath(config.brainDir, pageSlug);
  const raw = await fs.readFile(fullPath, 'utf8');
  const parsed = parseMarkdownPage(raw, pageSlug);
  const stat = await fs.stat(fullPath);
  const outgoing = db ? await getOutgoingLinks(db, pageSlug) : [];
  const backlinks = db ? await getBacklinks(db, pageSlug) : [];
  const outgoingMarkdown = outgoing.filter((link) => link.link_kind === 'markdown' && link.is_resolved);
  const backlinksMarkdown = backlinks.filter((link) => link.link_kind === 'markdown');
  const [scopedOutgoing, scopedBacklinks] = domainScope.length
    ? await Promise.all([
      filterLinksByDomain(config, outgoingMarkdown, 'to_slug', domainScope),
      filterLinksByDomain(config, backlinksMarkdown, 'from_slug', domainScope),
    ])
    : [outgoingMarkdown, backlinksMarkdown];
  const markdown = domainScope.length
    ? await sanitizeDomainMarkdown({ config, markdown: parsed.compiledTruth, sourceSlug: pageSlug, domainScope })
    : parsed.compiledTruth;
  const remoteDashboard = dashboardSurface === 'remote';
  const relativePath = path.relative(config.brainDir, fullPath);
  let pageUrlPath = null;
  try {
    pageUrlPath = canonicalPagePath(config.brainId, pageSlug);
  } catch {
    // Root infrastructure documents remain readable but do not get page links.
  }
  return {
    slug: pageSlug,
    brain_id: config.brainId,
    page_url_path: pageUrlPath,
    title: parsed.title,
    type: parsed.type,
    path: remoteDashboard ? pageSlug : relativePath,
    visibility: pageVisibility(parsed.frontmatter),
    public_url: pageVisibility(parsed.frontmatter) === 'public' ? `/public/${slug}` : null,
    summary: parsed.summary || null,
    ...(remoteDashboard ? {} : { frontmatter: parsed.frontmatter }),
    images: remoteDashboard ? [] : await buildPageImagesPayload(config, parsed.frontmatter.images, { sourceSlug: pageSlug }),
    markdown,
    body: markdown,
    timeline_entries: parsed.timeline_entries,
    updated_at: stat.mtime.toISOString(),
    domain_scope: domainScope.length ? domainScope : null,
    links: {
      outgoing: scopedOutgoing
        .slice(0, 12)
        .map((link) => ({ slug: link.to_slug, label: link.link_text || link.to_slug })),
      backlinks: scopedBacklinks
        .slice(0, 12)
        .map((link) => ({ slug: link.from_slug, label: link.link_text || link.from_slug })),
    },
  };
}

function normalizeDashboardPageSlug(slug) {
  try {
    return normalizeCanonicalPageSlug(slug);
  } catch {
    const value = String(slug || '').trim().replace(/\.md$/i, '');
    if (!value || value.includes('/') || value.includes('\\') || value.includes('%')
      || value.includes('?') || value.includes('#') || value === '.' || value === '..') {
      throw new Error('Invalid dashboard page slug.');
    }
    return value;
  }
}

async function readPublicMarkdownPage(config, slug) {
  let fullPath;
  try {
    fullPath = resolveBrainMarkdownPath(config.brainDir, slug);
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(fullPath, 'utf8');
    return { stat, parsed: parseMarkdownPage(raw, slug) };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    return null;
  }
}

async function readDomainMarkdownPage(config, slug) {
  try {
    const pageSlug = normalizeDashboardPageSlug(slug);
    const fullPath = resolveBrainMarkdownPath(config.brainDir, pageSlug);
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(fullPath, 'utf8');
    return { slug: pageSlug, stat, parsed: parseMarkdownPage(raw, pageSlug) };
  } catch {
    return null;
  }
}

async function resolveDomainScope(config, requestUrl) {
  const rawValues = [
    ...requestUrl.searchParams.getAll('domain'),
    ...requestUrl.searchParams.getAll('domains'),
  ];
  const ids = [...new Set(rawValues.flatMap((value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean)))];
  if (!ids.length) return [];
  const loaded = await loadDomainRegistry(config);
  if (!loaded.valid) throw new Error(`Domain registry is invalid: ${loaded.errors.join('; ')}`);
  const normalized = ids.map(normalizeDomainId);
  const unknown = normalized.filter((id) => !loaded.registry.domains[id]);
  if (unknown.length) throw new Error(`Unknown Brain domain(s): ${unknown.join(', ')}.`);
  return normalized;
}

function pageMatchesDomainScope(frontmatter, domainScope) {
  const domains = normalizeGraphDomains(frontmatter);
  return domainScope.some((domain) => domains.includes(domain));
}

function stripMarkdownLinkAnchor(target) {
  const value = String(target || '');
  const anchorIndex = value.indexOf('#');
  return anchorIndex >= 0 ? value.slice(0, anchorIndex) : value;
}

async function resolvePublicMarkdownPage(config, slug) {
  const page = await readPublicMarkdownPage(config, slug);
  if (page && isPublicPage(page.parsed)) return { slug, page };
  const redirect = await findPublicRedirectTarget(config, slug);
  if (!redirect) return page ? { slug, page } : null;
  return redirect;
}

async function publicRedirectLocation(config, db, requestUrl) {
  const slug = normalizePublicSlug(publicSlugFromPublicPath(requestUrl.pathname));
  if (!slug) return null;
  const group = await getSharedGroup(db, slug, { resolveRedirect: true });
  if (group?.visibility === 'public') return `/shared/${group.slug}`;
  const page = await readPublicMarkdownPage(config, slug);
  if (page && isPublicPage(page.parsed)) {
    const attachmentRawPath = attachmentRawPathForPage(slug, page.parsed);
    if (attachmentRawPath && publicRawMimeTypeForPath(attachmentRawPath)) {
      const fullPath = safeBrainPath(config.brainDir, attachmentRawPath);
      const stat = await fs.lstat(fullPath).catch(() => null);
      if (stat?.isSymbolicLink()) return null;
      if (stat?.isFile()) return publicRawHref(slug, attachmentRawPath);
    }
    return null;
  }
  const redirect = await findPublicRedirectTarget(config, slug);
  if (!redirect) return null;
  return `/public/${redirect.slug}${requestUrl.search || ''}`;
}

async function sharedRedirectLocation(db, requestUrl) {
  const slug = publicSlugFromSharedPath(requestUrl.pathname);
  if (!slug) return null;
  const group = await getSharedGroup(db, slug, { resolveRedirect: true });
  if (!group || group.visibility !== 'public' || group.slug === slug) return null;
  return `/shared/${group.slug}${requestUrl.search || ''}`;
}

function publicSlugFromPublicPath(pathname) {
  if (!isPublicAppPath(pathname)) return '';
  if (pathname === '/public') return '';
  const raw = String(pathname || '').replace(/^\/public\/?/, '');
  try {
    return decodeURIComponent(raw).replace(/^\/+/, '').replace(/\/+$/, '');
  } catch {
    return raw.replace(/^\/+/, '').replace(/\/+$/, '');
  }
}

function publicSlugFromSharedPath(pathname) {
  if (!isSharedAppPath(pathname)) return '';
  if (pathname === '/shared') return '';
  const raw = String(pathname || '').replace(/^\/shared\/?/, '');
  try {
    return decodeURIComponent(raw).replace(/^\/+/, '').replace(/\/+$/, '');
  } catch {
    return raw.replace(/^\/+/, '').replace(/\/+$/, '');
  }
}

async function findPublicRedirectTarget(config, requestedSlug) {
  const wanted = normalizePublicSlug(requestedSlug);
  if (!wanted) return null;
  const pages = [];
  await walkMarkdownPages(config.brainDir, config.brainDir, pages);
  for (const candidateSlug of pages.sort()) {
    const page = await readPublicMarkdownPage(config, candidateSlug);
    if (!page || !isPublicPage(page.parsed)) continue;
    if (publicRedirects(page.parsed.frontmatter).includes(wanted)) return { slug: candidateSlug, page };
  }
  return null;
}

async function walkMarkdownPages(root, current, pages) {
  const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.bigbrain-state' || entry.name === '.raw') continue;
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await walkMarkdownPages(root, fullPath, pages);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    pages.push(path.relative(root, fullPath).replace(/\\/g, '/').replace(/\.md$/i, ''));
  }
}

function publicRedirects(frontmatter = {}) {
  const redirects = Array.isArray(frontmatter.redirect_from)
    ? frontmatter.redirect_from
    : [frontmatter.redirect_from];
  return redirects.map((value) => normalizePublicSlug(value)).filter(Boolean);
}

async function sharedRawFilesForPage(config, groupSlug, row, member = null) {
  const rawFiles = [];
  for (const rawPath of sharedRawPathsForPage(row, member)) {
    const mimeType = publicRawMimeTypeForPath(rawPath);
    if (!mimeType) continue;
    const fullPath = safeBrainPath(config.brainDir, rawPath);
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (stat?.isSymbolicLink()) continue;
    if (!stat?.isFile()) continue;
    rawFiles.push({
      filename: path.posix.basename(rawPath),
      path: rawPath,
      mime_type: mimeType,
      size: stat.size,
      url: `/api/shared/raw?group=${encodeURIComponent(groupSlug)}&page=${encodeURIComponent(row.slug)}&path=${encodeURIComponent(rawPath)}`,
    });
  }
  return rawFiles;
}

function sharedRawPathsForPage(row, member = null) {
  const frontmatter = parseFrontmatterJson(row?.frontmatter_json);
  const values = [
    ...arrayOfStrings(member?.raw_files),
    ...arrayOfStrings(frontmatter.raw_file),
    ...arrayOfStrings(frontmatter.public_raw_files),
  ];
  return [...new Set(values.map((value) => normalizePublicRawQueryPath(value)).filter(Boolean))];
}

function parseFrontmatterJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function normalizeGraphDomains(frontmatterJson) {
  const frontmatter = parseFrontmatterJson(frontmatterJson);
  return [...new Set(arrayOfStrings(frontmatter.domains)
    .map((value) => value.trim())
    .filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

function arrayOfStrings(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function normalizePublicSlug(value) {
  const slug = String(value || '').trim().replace(/^\/+/, '').replace(/\.md$/i, '');
  if (!slug || slug === '.' || slug.startsWith('../') || path.posix.isAbsolute(slug)) return '';
  const normalized = path.posix.normalize(slug);
  if (normalized === '.' || normalized.startsWith('../') || normalized.split('/').some((part) => !part || part === '.' || part === '..')) return '';
  return normalized.replace(/\.md$/i, '');
}

function extractSummaryFromText(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s/.test(line))
    .slice(0, 2)
    .join('\n\n');
}

function isPublicPage(parsed) {
  return pageVisibility(parsed?.frontmatter) === 'public';
}

async function sanitizePublicMarkdown({ config, markdown, sourceSlug, allowedRawFiles = [], domainScope = [] }) {
  let next = String(markdown || '');
  next = await replaceMarkdownLinks(next, /!?\[([^\]]*)\]\(([^)]+)\)/g, async (full, label, target) => {
    if (/^!/.test(full)) return label || '';
    const publicRawHref = publicRawHrefForTarget(sourceSlug, target, allowedRawFiles);
    if (publicRawHref) return `[${label}](${publicRawHref})`;
    const publicHref = await publicHrefForTarget(config, sourceSlug, target, domainScope);
    return publicHref ? `[${label}](${publicHref})` : label;
  });
  next = await replaceMarkdownLinks(next, /\[\[([^[\]]+)\]\]/g, async (_full, rawTarget) => {
    const [target, label] = String(rawTarget || '').split('|').map((part) => part.trim());
    const publicHref = await publicHrefForTarget(config, sourceSlug, target, domainScope);
    const publicLabel = label || target;
    return publicHref ? `[${publicLabel}](${publicHref})` : publicLabel;
  });
  return next;
}

async function sanitizeDomainMarkdown({ config, markdown, sourceSlug, domainScope }) {
  let next = String(markdown || '');
  next = await replaceMarkdownLinks(next, /!?\[([^\]]*)\]\(([^)]+)\)/g, async (full, label, target) => {
    if (/^!/.test(full)) return full;
    const targetSlug = resolveMarkdownLink(sourceSlug, stripMarkdownLinkAnchor(target));
    if (!targetSlug) return full;
    const targetPage = await readDomainMarkdownPage(config, targetSlug);
    if (targetPage && pageMatchesDomainScope(targetPage.parsed.frontmatter, domainScope)) return full;
    return label || targetSlug;
  });
  next = await replaceMarkdownLinks(next, /\[\[([^\[\]]+)\]\]/g, async (full, rawTarget) => {
    const [target, label] = String(rawTarget || '').split('|').map((part) => part.trim());
    const targetSlug = resolveMarkdownLink(sourceSlug, target);
    if (!targetSlug) return full;
    const targetPage = await readDomainMarkdownPage(config, targetSlug);
    if (targetPage && pageMatchesDomainScope(targetPage.parsed.frontmatter, domainScope)) return full;
    return label || target || targetSlug;
  });
  return next;
}

async function filterLinksByDomain(config, links, slugKey, domainScope) {
  const filtered = [];
  for (const link of links) {
    const slug = link[slugKey];
    const page = await readDomainMarkdownPage(config, slug);
    if (page && pageMatchesDomainScope(page.parsed.frontmatter, domainScope)) filtered.push(link);
  }
  return filtered;
}

function publicRawHrefForTarget(sourceSlug, target, allowedRawFiles) {
  const rawPath = resolveRawLinkTarget(sourceSlug, target);
  if (!rawPath || !allowedRawFiles.includes(rawPath)) return null;
  return publicRawHref(sourceSlug, rawPath);
}

function publicRawFilesReferencedByMarkdown(markdown, sourceSlug, allowedRawFiles) {
  const referencedRawFiles = new Set();
  for (const match of String(markdown || '').matchAll(/!?\[([^\]]*)\]\(([^)]+)\)/g)) {
    const rawPath = publicRawPathForHref(sourceSlug, match[2]);
    if (rawPath && allowedRawFiles.includes(rawPath)) referencedRawFiles.add(rawPath);
  }
  return allowedRawFiles.filter((rawPath) => referencedRawFiles.has(rawPath));
}

function publicRawPathForHref(sourceSlug, href) {
  try {
    const parsed = new URL(String(href || ''), 'http://127.0.0.1');
    if (parsed.pathname !== '/api/public/raw') return null;
    const slug = normalizePublicSlug(parsed.searchParams.get('slug')?.trim());
    if (slug !== sourceSlug) return null;
    return normalizePublicRawQueryPath(parsed.searchParams.get('path'));
  } catch {
    return null;
  }
}

function publicRawHref(sourceSlug, rawPath) {
  return `/api/public/raw?slug=${encodeURIComponent(sourceSlug)}&path=${encodeURIComponent(rawPath)}`;
}

function normalizePublicRawQueryPath(value) {
  try {
    return normalizeRawPath(value);
  } catch {
    return '';
  }
}

function attachmentRawPathForPage(slug, parsed) {
  const parts = String(slug || '').split('/');
  if (parts.length !== 3 || parts[1] !== '.raw') return '';
  const value = parsed?.frontmatter?.raw_file;
  if (typeof value !== 'string' || !value.trim()) return '';
  const rawPath = normalizePublicRawQueryPath(value);
  if (!rawPath) return '';
  const extension = path.posix.extname(rawPath);
  if (!extension || extension.toLowerCase() === '.md') return '';
  const expectedSlug = `${rawPath.slice(0, -extension.length)}`;
  return expectedSlug === slug ? rawPath : '';
}

function resolveRawLinkTarget(sourceSlug, target) {
  const trimmed = String(target || '').trim();
  if (!trimmed || /^(https?:|mailto:|#)/i.test(trimmed)) return null;
  const withoutAnchor = trimmed.split('#')[0].trim();
  if (!withoutAnchor) return null;
  const sourceDir = path.posix.dirname(sourceSlug);
  const candidate = path.posix.normalize(
    withoutAnchor.startsWith('/') ? withoutAnchor.replace(/^\/+/, '') : path.posix.join(sourceDir, withoutAnchor),
  );
  if (!candidate.split('/').includes('.raw')) return null;
  try {
    return normalizeRawPath(candidate);
  } catch {
    return null;
  }
}

async function replaceMarkdownLinks(markdown, pattern, replacer) {
  const matches = [...markdown.matchAll(pattern)];
  if (!matches.length) return markdown;
  let output = '';
  let cursor = 0;
  for (const match of matches) {
    output += markdown.slice(cursor, match.index);
    output += await replacer(...match);
    cursor = match.index + match[0].length;
  }
  output += markdown.slice(cursor);
  return output;
}

async function publicHrefForTarget(config, sourceSlug, target, domainScope = []) {
  const trimmed = String(target || '').trim();
  if (!trimmed) return null;
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  const anchorIndex = trimmed.indexOf('#');
  const targetWithoutAnchor = anchorIndex >= 0 ? trimmed.slice(0, anchorIndex) : trimmed;
  const anchor = anchorIndex >= 0 ? trimmed.slice(anchorIndex) : '';
  const slug = resolveMarkdownLink(sourceSlug, targetWithoutAnchor);
  if (!slug) return null;
  const page = await readPublicMarkdownPage(config, slug);
  if (!page || !isPublicPage(page.parsed)) return null;
  if (domainScope.length && !pageMatchesDomainScope(page.parsed.frontmatter, domainScope)) return null;
  return `/public/${slug}${anchor}`;
}

function resolveBrainMarkdownPath(brainDir, slug) {
  const candidate = path.resolve(fullPathFromSlug(brainDir, slug));
  const resolvedBrainDir = path.resolve(brainDir);
  if (candidate !== resolvedBrainDir && !candidate.startsWith(`${resolvedBrainDir}${path.sep}`)) {
    throw new Error(`Linked file is outside the brain directory: ${slug}`);
  }
  return candidate;
}

function extractPageReaderSummary(parsed, markdown = parsed.compiledTruth) {
  const titlePattern = new RegExp(`^#\\s+${escapeRegExp(parsed.title)}\\s*$`, 'i');
  const blocks = [];
  let current = [];
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim().replace(/^>\s*/, '');
    if (!line || line === '---' || titlePattern.test(line) || /^#{1,6}\s/.test(line)) {
      flushSummaryBlock(blocks, current);
      current = [];
      if (blocks.length >= 2) break;
      continue;
    }
    current.push(line);
  }
  flushSummaryBlock(blocks, current);
  return blocks.slice(0, 2).join('\n\n').trim();
}

function flushSummaryBlock(blocks, lines) {
  if (!lines.length) return;
  const cleaned = stripSourceReferences(lines.join(' '))
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+-\s+(?:Role|Timezone|WhatsApp|Assistant preference|Physical location):.*$/i, '')
    .trim();
  if (cleaned) blocks.push(cleaned);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function explorerEntryForPath(root, fullPath, includeChildren = false) {
  const stats = await fs.stat(fullPath);
  const relativePath = path.relative(root, fullPath).split(path.sep).join('/');
  const name = relativePath ? path.basename(relativePath) : 'brain';
  const entry = {
    name,
    path: relativePath,
    type: stats.isDirectory() ? 'directory' : 'file',
    size: stats.isFile() ? stats.size : null,
    updated_at: stats.mtime.toISOString(),
    kind: stats.isFile() ? viewerKindForMime(mimeTypeForPath(relativePath), relativePath) : null,
  };
  if (!stats.isDirectory() || !includeChildren) return entry;
  const dirents = await fs.readdir(fullPath, { withFileTypes: true });
  const children = [];
  for (const dirent of dirents) {
    const childFullPath = path.join(fullPath, dirent.name);
    const childRelative = path.relative(root, childFullPath).split(path.sep).join('/');
    if (await shouldSkipExplorerEntry(childFullPath, childRelative, dirent)) continue;
    children.push(await explorerEntryForPath(root, childFullPath, true));
  }
  children.sort(compareExplorerEntries);
  return { ...entry, children };
}

async function explorerRecentFiles(root, fullPath) {
  const dirents = await fs.readdir(fullPath, { withFileTypes: true });
  const files = [];
  for (const dirent of dirents) {
    const childFullPath = path.join(fullPath, dirent.name);
    const childRelative = path.relative(root, childFullPath).split(path.sep).join('/');
    if (await shouldSkipExplorerEntry(childFullPath, childRelative, dirent)) continue;
    if (dirent.isDirectory()) {
      files.push(...await explorerRecentFiles(root, childFullPath));
      continue;
    }
    if (!dirent.isFile()) continue;
    files.push(await explorerEntryForPath(root, childFullPath, false));
  }
  return files;
}

function shouldSkipExplorerPath(relativePath, dirent) {
  const normalized = String(relativePath || '').replace(/\\/g, '/');
  if (!normalized) return false;
  if (normalized === '.git' || normalized.startsWith('.git/')) return true;
  if (normalized === '.bigbrain' || normalized.startsWith('.bigbrain/')) return true;
  if (normalized === '.bigbrain-state' || normalized.startsWith('.bigbrain-state/')) return true;
  if (dirent.name.startsWith('.') && dirent.name !== '.raw') return true;
  return false;
}

async function shouldSkipExplorerEntry(fullPath, relativePath, dirent) {
  if (shouldSkipExplorerPath(relativePath, dirent)) return true;
  const normalized = String(relativePath || '').replace(/\\/g, '/');
  if (normalized === PAGE_SCHEMA_REGISTRY_FILENAME && dirent.isFile()) return true;
  if (normalized !== 'BRAIN.md' || !dirent.isFile()) return false;
  const raw = await fs.readFile(fullPath, 'utf8');
  return isBrainProfileDocument(raw);
}

function compareExplorerEntries(a, b) {
  if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

function normalizeExplorerPath(input) {
  const trimmed = String(input || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed) throw new Error('Explorer path is required.');
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '.' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`Invalid explorer path: ${input}`);
  }
  if (normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid explorer path: ${input}`);
  }
  return normalized;
}

function safeExplorerPath(brainDir, relativePath) {
  const fullPath = path.resolve(brainDir, relativePath);
  const root = path.resolve(brainDir);
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path escapes brain root: ${relativePath}`);
  }
  return fullPath;
}

function viewerKindForMime(mimeType, relativePath) {
  const extension = path.extname(relativePath).toLowerCase();
  if (extension === '.md' || extension === '.markdown') return 'markdown';
  if (mimeType === 'application/pdf') return 'pdf';
  if (isPresentationFile(mimeType, extension)) return 'presentation';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('text/') || ['.json', '.csv', '.yaml', '.yml', '.log'].includes(extension)) return 'text';
  return 'unsupported';
}

function isPresentationFile(mimeType, extension) {
  return ['.ppt', '.pptx'].includes(extension)
    || mimeType === 'application/vnd.ms-powerpoint'
    || mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
}

function mimeTypeForPath(relativePath) {
  const extension = path.extname(relativePath).toLowerCase();
  return {
    '.md': 'text/markdown; charset=utf-8',
    '.markdown': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.yaml': 'text/yaml; charset=utf-8',
    '.yml': 'text/yaml; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.pdf': 'application/pdf',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.heic': 'image/heic',
  }[extension] || 'application/octet-stream';
}

function stripSourceReferences(value) {
  return value.replace(/\[Source:[^\]]+\]/g, '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function buildRecentPayload(db) {
  const sql = 'SELECT slug, title, type, summary, updated_at FROM pages ORDER BY updated_at DESC, slug ASC LIMIT 24';
  const pages = db.backend === 'postgres' ? (await db.query(sql)).rows : db.raw.prepare(sql).all();
  return { pages };
}

async function buildHealthPayload(config, { dashboardSurface = 'local' } = {}) {
  const report = await runHealthCheck(config);
  const dashboardReport = dashboardSurface === 'remote'
    ? sanitizeRemoteHealthPayload(report)
    : report;
  const grouped = new Map();
  for (const finding of dashboardReport.findings) {
    grouped.set(finding.finding_type, (grouped.get(finding.finding_type) || 0) + 1);
  }
  const summary = [...grouped.entries()]
    .map(([finding_type, count]) => ({ finding_type, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);
  return {
    ...dashboardReport,
    runtime: dashboardReport.runtime || runtimeMetadata(),
    summary,
    top_findings: dashboardReport.findings.slice(0, 16),
  };
}

function sanitizeRemoteHealthPayload(value, depth = 0) {
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeRemoteHealthPayload(entry, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;
  const sanitized = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (isRemoteLocalMetadataKey(key) || (key === 'summary' && depth > 0)) continue;
    sanitized[key] = sanitizeRemoteHealthPayload(nestedValue, depth + 1);
  }
  return sanitized;
}

function isRemoteLocalMetadataKey(key) {
  return /(?:^|_)(?:path|root|file|registry|cwd|checkout|remediation)(?:_|$)/i.test(String(key || ''));
}

export async function buildGraphPayload(db, config = null) {
  const pages = await listPages(db, { includeTimeline: true });
  const graphPages = pages.filter(isDirectoryBackedGraphPage);
  const indexedPages = await getPagesBySlugs(db, graphPages.map((page) => page.slug));
  const indexedPageBySlug = new Map(indexedPages.map((page) => [page.slug, page]));
  const loadedDomainRegistry = config ? await loadDomainRegistry(config) : null;
  const domainDefinitions = loadedDomainRegistry?.valid
    ? Object.entries(loadedDomainRegistry.registry.domains)
      .map(([id, definition]) => ({ id, name: definition.name }))
      .sort((left, right) => left.id.localeCompare(right.id))
    : [];
  const candidateNodes = (await Promise.all(graphPages.map(async (page) => {
    const outgoing = await getOutgoingLinks(db, page.slug);
    const backlinks = await getBacklinks(db, page.slug);
    const updatedAt = await resolveGraphNodeUpdatedAt(config, page);
    return {
      slug: page.slug,
      title: page.title,
      type: page.type,
      domains: normalizeGraphDomains(indexedPageBySlug.get(page.slug)?.frontmatter_json),
      updated_at: updatedAt,
      latest_timeline_entry: latestTimelineEntry(page.timeline),
      degree: outgoing.length + backlinks.length,
      outgoing,
    };
  }))).sort((a, b) => b.degree - a.degree || a.slug.localeCompare(b.slug));

  const allowed = new Set(candidateNodes.map((node) => node.slug));
  const collectionDefinitions = (await listSharedGroups(db))
    .map((group) => ({
      id: group.slug,
      title: group.title,
      page_slugs: [...new Set(group.pages.map((page) => page.page_slug).filter((slug) => allowed.has(slug)))],
    }))
    .sort((left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id));
  const legacyProvenanceRows = await listPageProvenance(db, { pageSlugs: [...allowed], limit: 200 });
  const timelineRows = timelineProvenanceRows(graphPages);
  const timelineKeys = new Set(timelineRows.map((row) => `${row.page_slug}:${row.event_id}`));
  const provenanceRows = [
    ...timelineRows,
    ...legacyProvenanceRows.filter((row) => !timelineKeys.has(`${row.page_slug}:${row.event_id}`)),
  ];
  const titles = new Map(candidateNodes.map((node) => [node.slug, node.title]));
  const inputs = buildGraphInputEvents(provenanceRows, { allowed, titles });
  const history = await buildGraphHistory(config, candidateNodes);
  const edges = [];
  for (const node of candidateNodes) {
    for (const link of node.outgoing) {
      if (allowed.has(link.to_slug)) {
        edges.push({ source: node.slug, target: link.to_slug });
      }
    }
  }

  return {
    meta: {
      page_count: candidateNodes.length,
      node_count: candidateNodes.length,
      edge_count: edges.length,
      input_count: inputs.length,
      domain_definitions: domainDefinitions,
      collection_definitions: collectionDefinitions,
    },
    activity: history.activity,
    inputs,
    nodes: candidateNodes.map((node) => ({
      slug: node.slug,
      title: node.title,
      type: node.type,
      domains: node.domains,
      updated_at: node.updated_at,
      created_at: history.createdDays.get(`${node.slug}.md`) || node.updated_at,
      latest_timeline_entry: node.latest_timeline_entry,
      degree: node.degree,
    })),
    edges,
  };
}

function timelineProvenanceRows(pages) {
  return pages.flatMap((page) => parseTimeline(page.timeline).entries.flatMap((entry) => {
    const provenance = entry.provenance;
    if (!provenance?.event_id || !provenance.source_type) return [];
    return [{
      id: `timeline:${page.slug}:${entry.entry_id || provenance.event_id}`,
      page_slug: page.slug,
      event_id: provenance.event_id,
      source_type: provenance.source_type,
      source_label: provenance.source_label || provenance.source_type,
      source_message: provenance.source_message || provenance.source_label || entry.text,
      source_icon: provenance.source_icon || null,
      source_url: provenance.source_url || null,
      listener_id: provenance.listener_id || null,
      codex_execution_id: provenance.codex_execution_id || null,
      codex_thread_id: provenance.codex_thread_id || null,
      raw_ref: provenance.raw_ref || null,
      occurred_at: entry.occurred_at || provenance.occurred_at || null,
      received_at: provenance.received_at || entry.recorded_at || null,
      outcome: provenance.outcome || 'filed',
      commit_message: provenance.commit_message || null,
      significance: entry.significance || provenance.significance || null,
    }];
  }));
}

function buildGraphInputEvents(provenanceRows, { allowed, titles }) {
  const inputsByEvent = new Map();
  for (const row of provenanceRows) {
    if (!isGraphInputOutcome(row.outcome) || !allowed.has(row.page_slug)) continue;
    const eventId = String(row.event_id || '').trim();
    if (!eventId) continue;
    let input = inputsByEvent.get(eventId);
    if (!input) {
      // A source event is the input primitive. Pages are its downstream targets.
      input = {
        id: `event:${eventId}`,
        event_id: eventId,
        source_message: row.source_message || row.source_label || row.commit_message || eventId,
        occurred_at: row.occurred_at || null,
        received_at: row.received_at || null,
        source: {
          id: row.listener_id || row.source_type,
          type: row.source_type,
          label: row.source_label,
          icon: row.source_icon || null,
        },
        listener_id: row.listener_id || null,
        codex_execution_id: row.codex_execution_id || null,
        codex_thread_id: row.codex_thread_id || null,
        source_url: row.source_url || null,
        raw_ref: row.raw_ref || null,
        outcome: row.outcome,
        commit_message: row.commit_message || null,
        target_pages: [],
      };
      inputsByEvent.set(eventId, input);
    }
    if (!input.target_pages.some((page) => page.slug === row.page_slug)) {
      input.target_pages.push({
        slug: row.page_slug,
        title: titles.get(row.page_slug) || row.page_slug,
      });
    }
  }
  return [...inputsByEvent.values()]
    .map((input) => ({
      ...input,
      target_pages: [...input.target_pages].sort((left, right) => left.slug.localeCompare(right.slug)),
      target_count: input.target_pages.length,
    }))
    .sort((left, right) => {
      const leftTime = graphInputTimestamp(left);
      const rightTime = graphInputTimestamp(right);
      return rightTime - leftTime || String(right.event_id).localeCompare(String(left.event_id));
    });
}

const NON_FILED_GRAPH_OUTCOMES = new Set([
  'denied',
  'dry_run',
  'error',
  'failed',
  'ignored',
  'needs_review',
  'no_op',
  'noop',
  'quarantined',
  'verified_noop',
]);

function isGraphInputOutcome(outcome) {
  const normalized = String(outcome || 'filed').trim().toLowerCase();
  return Boolean(normalized) && !NON_FILED_GRAPH_OUTCOMES.has(normalized);
}

function graphInputTimestamp(input) {
  for (const value of [input?.received_at, input?.occurred_at]) {
    const timestamp = Date.parse(value || '');
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return Number.NEGATIVE_INFINITY;
}

export async function buildGraphLineagePayload(db, config, slug) {
  const normalizedSlug = String(slug || '').trim().replace(/\.md$/i, '');
  if (!normalizedSlug) return null;
  const page = (await listPages(db, { includeTimeline: true })).find((item) => item.slug === normalizedSlug);
  if (!page) return null;
  const [outgoing, backlinks, legacyProvenance, events] = await Promise.all([
    getOutgoingLinks(db, normalizedSlug),
    getBacklinks(db, normalizedSlug),
    listPageProvenance(db, { pageSlugs: [normalizedSlug], limit: 200 }),
    getRelatedLinkHistory({ repoRoot: config?.brainDir, pagePath: normalizedSlug, limit: 200 }).catch(() => []),
  ]);
  const timelineProvenance = timelineProvenanceRows([page]);
  const timelineKeys = new Set(timelineProvenance.map((row) => `${row.page_slug}:${row.event_id}`));
  const provenance = [
    ...timelineProvenance,
    ...legacyProvenance.filter((row) => !timelineKeys.has(`${row.page_slug}:${row.event_id}`)),
  ];
  const relatedSlugs = [...new Set([
    normalizedSlug,
    ...outgoing.map((link) => link.to_slug),
    ...backlinks.map((link) => link.from_slug),
    ...events.flatMap((event) => [event.from_page, event.to_page]),
  ])];
  const relatedPages = new Map((await getPagesBySlugs(db, relatedSlugs)).map((item) => [item.slug, item]));
  const pageSummary = (itemSlug) => {
    const item = relatedPages.get(itemSlug);
    return { slug: itemSlug, title: item?.title || itemSlug, type: item?.type || itemSlug.split('/')[0] || 'unknown' };
  };
  return {
    page: pageSummary(normalizedSlug),
    outgoing: outgoing.map((link) => ({ ...link, page: pageSummary(link.to_slug) })),
    backlinks: backlinks.map((link) => ({ ...link, page: pageSummary(link.from_slug) })),
    timeline_updates: buildFocusedTimelineUpdates([page], pageSummary),
    provenance: provenance
      .filter((row) => isGraphInputOutcome(row.outcome))
      .map((row) => ({
        event_id: row.event_id,
        source_type: row.source_type,
        source_label: row.source_label,
        source_message: row.source_message || row.source_label || null,
        source_icon: row.source_icon || null,
        source_url: row.source_url || null,
        commit_message: row.commit_message || null,
        occurred_at: row.occurred_at || null,
        received_at: row.received_at || null,
      })),
    link_events: events.map((event) => ({
      ...event,
      from: pageSummary(event.from_page),
      to: pageSummary(event.to_page),
    })),
  };
}

function buildFocusedTimelineUpdates(pages, pageSummary) {
  return pages.flatMap((page) => parseTimeline(page.timeline).entries.map((entry) => ({
    entry_id: entry.entry_id || null,
    page: pageSummary(page.slug),
    occurred_at: entry.occurred_at || null,
    occurred_label: entry.occurred_label || null,
    recorded_at: entry.recorded_at || null,
    text: entry.text,
    significance: entry.significance || null,
    provenance: entry.provenance ? {
      event_id: entry.provenance.event_id || null,
      source_type: entry.provenance.source_type || null,
      source_label: entry.provenance.source_label || null,
      source_message: entry.provenance.source_message || null,
      source_icon: entry.provenance.source_icon || null,
      source_url: entry.provenance.source_url || null,
      received_at: entry.provenance.received_at || null,
    } : null,
  }))).sort((left, right) => {
    const leftTime = Date.parse(left.occurred_at || left.recorded_at || '') || 0;
    const rightTime = Date.parse(right.occurred_at || right.recorded_at || '') || 0;
    return leftTime - rightTime || String(left.page?.slug || '').localeCompare(String(right.page?.slug || ''));
  });
}

const GRAPH_MUTATION_TOOLS = new Set([
  'create_page',
  'create_raw_file_with_page',
  'rename_page',
  'set_page_visibility',
  'tasks/create',
  'tasks/update',
  'update_page',
]);

const GRAPH_PAGE_READ_TOOLS = new Set(['read', 'get_page_visibility']);

export function graphChangeFromAuditRow(row) {
  if (!row || row.outcome !== 'success' || typeof row.action !== 'string') return null;
  const tool = row.action.replace(/^mcp\.tool\./, '');
  if (!GRAPH_MUTATION_TOOLS.has(tool) && !GRAPH_PAGE_READ_TOOLS.has(tool)) return null;
  let details = {};
  try {
    details = typeof row.details_json === 'string' ? JSON.parse(row.details_json) : row.details_json || {};
  } catch {
    details = {};
  }
  const args = details.arguments || {};
  const slug = row.resource_type === 'page'
    ? row.resource_id
    : args.page_path || args.to_path || args.path || args.slug || null;
  return {
    id: String(row.id),
    event_id: row.event_id || null,
    kind: GRAPH_PAGE_READ_TOOLS.has(tool)
      ? 'read'
      : tool.includes('create') ? 'created' : tool === 'rename_page' ? 'renamed' : 'updated',
    slug: typeof slug === 'string' ? slug.replace(/\.md$/i, '') : null,
    action: tool,
    created_at: row.created_at,
  };
}

async function streamGraphEvents(db, res) {
  const latest = await listMcpAuditLog(db, { limit: 1 });
  let cursor = BigInt(latest[0]?.id || 0);
  let polling = false;
  let heartbeatCount = 0;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('event: ready\ndata: {}\n\n');

  const poll = async () => {
    if (polling || res.destroyed) return;
    polling = true;
    try {
      const rows = await listMcpAuditLog(db, { limit: 100 });
      const fresh = rows
        .filter((row) => BigInt(row.id) > cursor)
        .sort((left, right) => BigInt(left.id) < BigInt(right.id) ? -1 : 1);
      for (const row of fresh) {
        cursor = BigInt(row.id) > cursor ? BigInt(row.id) : cursor;
        const change = graphChangeFromAuditRow(row);
        if (!change) continue;
        res.write(`id: ${change.id}\nevent: graph-change\ndata: ${JSON.stringify(change)}\n\n`);
      }
      heartbeatCount += 1;
      if (heartbeatCount % 20 === 0) res.write(': keepalive\n\n');
    } catch {
      res.write('event: graph-error\ndata: {}\n\n');
    } finally {
      polling = false;
    }
  };
  const interval = setInterval(poll, 750);
  interval.unref?.();
  res.once('close', () => clearInterval(interval));
}

async function buildGraphHistory(config, nodes) {
  let gitLog = '';
  if (config?.brainDir) {
    try {
      ({ stdout: gitLog } = await execFileAsync('git', [
        'log', '--reverse', '--format=%x1e%aI', '--name-only', '--', '.',
      ], { cwd: config.brainDir, maxBuffer: 16 * 1024 * 1024 }));
    } catch {
      // Non-git brains use current page timestamps as a bounded fallback.
    }
  }
  const currentPaths = new Set(nodes.map((node) => `${node.slug}.md`));
  return {
    activity: buildContinuousActivity(nodes, gitLog),
    createdDays: firstSeenDaysByPath(gitLog, currentPaths),
  };
}

function firstSeenDaysByPath(gitLog, currentPaths) {
  const result = new Map();
  for (const record of String(gitLog).split('\x1e').filter(Boolean)) {
    const [timestamp, ...files] = record.trim().split('\n').map((line) => line.trim()).filter(Boolean);
    const day = timestamp?.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) continue;
    for (const file of files) {
      const normalized = file.replace(/^\.\//, '').replace(/\\/g, '/');
      if (currentPaths.has(normalized) && !result.has(normalized)) result.set(normalized, day);
    }
  }
  return result;
}

export function buildContinuousActivity(nodes, gitLog = '', todayDay = new Date().toISOString().slice(0, 10)) {
  const currentPaths = new Set(nodes.map((node) => `${node.slug}.md`));
  const pathsByDay = new Map();
  let firstDay = null;

  for (const record of String(gitLog).split('\x1e').filter(Boolean)) {
    const [timestamp, ...files] = record.trim().split('\n').map((line) => line.trim()).filter(Boolean);
    const day = timestamp?.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) continue;
    if (!firstDay || day < firstDay) firstDay = day;
    const changed = pathsByDay.get(day) || new Set();
    for (const file of files) {
      const normalized = file.replace(/^\.\//, '').replace(/\\/g, '/');
      if (currentPaths.has(normalized)) changed.add(normalized);
    }
    pathsByDay.set(day, changed);
  }

  if (!firstDay) {
    const days = nodes.map((node) => String(node.updated_at || '').slice(0, 10)).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day));
    firstDay = days.sort()[0] || null;
    for (const node of nodes) {
      const day = String(node.updated_at || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      const changed = pathsByDay.get(day) || new Set();
      changed.add(`${node.slug}.md`);
      pathsByDay.set(day, changed);
    }
  }
  if (!firstDay) return [];

  const result = [];
  for (let cursor = Date.parse(`${firstDay}T00:00:00.000Z`), end = Date.parse(`${todayDay}T00:00:00.000Z`); cursor <= end; cursor += 86_400_000) {
    const day = new Date(cursor).toISOString().slice(0, 10);
    result.push({ day, count: pathsByDay.get(day)?.size || 0 });
  }
  return result;
}

async function resolveGraphNodeUpdatedAt(config, page) {
  if (!config?.brainDir || !page?.slug) return page.updated_at;
  try {
    const stats = await fs.stat(fullPathFromSlug(config.brainDir, page.slug));
    return stats.mtime.toISOString();
  } catch {
    return page.updated_at;
  }
}

function latestTimelineEntry(timeline) {
  const entry = latestStructuredTimelineEntry(timeline);
  return entry?.display || '';
}

export function isDirectoryBackedGraphPage(page) {
  return typeof page?.slug === 'string' && page.slug.includes('/');
}
