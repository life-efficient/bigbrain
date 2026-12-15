import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { loadBrainProfile } from '../../src/bigbrain/brain-profile.js';
import { buildDefaultConfig, configPathForBrainHome, initializeBrainHome, loadConfig, loadUserEnv, metaDirForBrainHome, updateBrainName, userEnvPath } from '../../src/bigbrain/config.js';
import { getHostedBrainGitState, openDatabase } from '../../src/bigbrain/db.js';
import { filingRulesForBrain } from '../../src/bigbrain/filing-rules.js';
import { runHealthCheck } from '../../src/bigbrain/health.js';
import { loadRetrievalEvalCases, runRetrievalEvalOnConfig } from '../../src/bigbrain/eval-retrieval.js';
import { migrateBrain } from '../../src/bigbrain/migrate.js';
import { applyRankingExperimentPolicy, boostResultsForQuery, buildRankedRetrievalContext, classifyQueryIntent, DEFAULT_RANKING_POLICY, DEFAULT_SEARCH_MODE, formatRetrievalContext, fuseResults, queryBrain, RANKING_EXPERIMENT_POLICIES, searchBrain, shouldAutoExpandQuery, shouldExpandGraphForQuery } from '../../src/bigbrain/search.js';
import { renderSchemaMarkdown, recommendFolderForInput } from '../../src/bigbrain/schema.js';
import { syncBrain } from '../../src/bigbrain/sync.js';

const execFileAsync = promisify(execFile);

test('search context budget supports new config and legacy answer-context settings', async () => {
  const fixture = await createFixture('bigbrain-search-budget-config-');
  try {
    assert.equal(buildDefaultConfig(fixture.brainHome, {}).search_context_max_bytes, 65_536);
    assert.equal(buildDefaultConfig(fixture.brainHome, { BIGBRAIN_SEARCH_CONTEXT_MAX_BYTES: '4096' }).search_context_max_bytes, 4096);
    assert.equal(buildDefaultConfig(fixture.brainHome, { BIGBRAIN_ANSWER_CONTEXT_MAX_BYTES: '8192' }).search_context_max_bytes, 8192);
    assert.equal(buildDefaultConfig(fixture.brainHome, {
      BIGBRAIN_SEARCH_CONTEXT_MAX_BYTES: '4096', BIGBRAIN_ANSWER_CONTEXT_MAX_BYTES: '8192',
    }).search_context_max_bytes, 4096);
    assert.throws(() => buildDefaultConfig(fixture.brainHome, { BIGBRAIN_SEARCH_CONTEXT_MAX_BYTES: '0' }), /positive integer/);

    const raw = JSON.parse(await fs.readFile(fixture.configPath, 'utf8'));
    delete raw.search_context_max_bytes;
    raw.answer_context_max_bytes = 8192;
    await fs.writeFile(fixture.configPath, JSON.stringify(raw));
    assert.equal((await loadConfig({ configPath: fixture.configPath })).searchContextMaxBytes, 8192);
    raw.search_context_max_bytes = 4096;
    await fs.writeFile(fixture.configPath, JSON.stringify(raw));
    assert.equal((await loadConfig({ configPath: fixture.configPath })).searchContextMaxBytes, 4096);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('init creates an external brain home with runtime state under the home-level state root', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-init-'));
  const pointerPath = path.join(rootDir, 'pointer');
  const stateRoot = path.join(rootDir, 'state-root');
  const brainHome = path.join(rootDir, 'brain-home');
  try {
    const env = { ...process.env, BIGBRAIN_POINTER_PATH: pointerPath, BIGBRAIN_STATE_ROOT: stateRoot };
    const result = await initializeBrainHome(brainHome, { env });
    assert.equal(result.brainHome, brainHome);
    assert.equal(result.configPath, configPathForBrainHome(brainHome, env));
    await fs.stat(path.join(metaDirForBrainHome(brainHome, env), 'config.json'));
    await fs.stat(path.join(metaDirForBrainHome(brainHome, env), 'state.json'));
    await fs.stat(path.join(brainHome, 'tasks'));
    await fs.stat(path.join(brainHome, 'organizations'));
    await fs.stat(path.join(brainHome, 'protocol'));
    await fs.stat(path.join(brainHome, 'page-schemas.yaml'));
    await assert.rejects(fs.stat(path.join(brainHome, 'companies')));
    await assert.rejects(fs.stat(path.join(brainHome, 'sources')));
    await assert.rejects(fs.stat(path.join(brainHome, 'ops')));
    await assert.rejects(fs.stat(path.join(brainHome, '.bigbrain', 'config.json')));
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('init defaults runtime state under the selected brain home', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-init-local-state-'));
  try {
    const brainHome = path.join(rootDir, 'brain-home');
    const env = {
      ...process.env,
      HOME: path.join(rootDir, 'home'),
      BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
      BIGBRAIN_STATE_ROOT: undefined,
    };

    const init = await initializeBrainHome(brainHome, { env });
    assert.equal(init.configPath, path.join(brainHome, '.bigbrain-state', 'config.json'));
    await fs.stat(path.join(brainHome, '.bigbrain-state'));
    assert.equal(await fs.readFile(path.join(brainHome, '.gitignore'), 'utf8'), '.bigbrain-state/\n');
    await assert.rejects(fs.stat(path.join(env.HOME, '.bigbrain-state', 'brains')));
    const storedConfig = JSON.parse(await fs.readFile(init.configPath, 'utf8'));
    assert.match(storedConfig.brain_id, /^brn_[0-9a-f-]{36}$/);
    assert.equal(storedConfig.brain_name, 'Brain Home');
    assert.equal('tasks_file' in storedConfig, false);
    assert.equal('sqlite_path' in storedConfig, false);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('init preserves existing gitignore rules and adds the local runtime once', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-init-gitignore-'));
  try {
    const brainHome = path.join(rootDir, 'brain-home');
    await fs.mkdir(brainHome, { recursive: true });
    await fs.writeFile(path.join(brainHome, '.gitignore'), 'private-notes.md', 'utf8');
    const env = {
      ...process.env,
      HOME: path.join(rootDir, 'home'),
      BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
      BIGBRAIN_STATE_ROOT: undefined,
    };

    await initializeBrainHome(brainHome, { env });
    await initializeBrainHome(brainHome, { env });

    assert.equal(
      await fs.readFile(path.join(brainHome, '.gitignore'), 'utf8'),
      'private-notes.md\n.bigbrain-state/\n',
    );
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('brain identity supports an explicit editable name and immutable ID', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-identity-'));
  try {
    const brainHome = path.join(rootDir, 'brain');
    const env = { ...process.env, BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'), BIGBRAIN_STATE_ROOT: path.join(rootDir, 'state') };
    const init = await initializeBrainHome(brainHome, {
      env,
      brainName: 'Personal Brain',
      brainDescription: 'Private notes and personal operating context.',
    });
    const before = await loadConfig({ configPath: init.configPath });
    assert.equal(before.brainName, 'Personal Brain');
    const after = await updateBrainName({ configPath: init.configPath }, 'Private Brain');
    assert.equal(after.brainName, 'Private Brain');
    assert.equal(after.brainId, before.brainId);
    const profile = await loadBrainProfile(after);
    assert.equal(profile.profile.identity.brain_name, 'Private Brain');
    assert.equal(profile.profile.identity.brain_id, before.brainId);
    assert.equal(profile.profile.identity.description, 'Private notes and personal operating context.');
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI shows the conservative routing description metadata', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-about-cli-'));
  try {
    const brainHome = path.join(rootDir, 'brain');
    const env = {
      ...process.env,
      BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
      BIGBRAIN_STATE_ROOT: path.join(rootDir, 'state'),
    };
    const init = await initializeBrainHome(brainHome, { env, brainName: 'CLI Profile Brain' });
    const result = await runNode(['./bin/bigbrain.js', '--config', init.configPath, 'about', 'show', '--json'], { cwd: process.cwd() });
    assert.equal(result.code, 0, result.stderr);
    const about = JSON.parse(result.stdout);
    assert.equal(about.brain_name, 'CLI Profile Brain');
    assert.equal(about.manifest.reviewed, true);
    assert.equal(about.meeting_ingestion_approval_required, true);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI imports a legacy desktop UUID registry using canonical local brain identity and preserves a backup', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-registry-import-'));
  try {
    const home = path.join(rootDir, 'home');
    const brainHome = path.join(rootDir, 'existing-brain');
    const registryPath = path.join(rootDir, 'registry.json');
    const legacyDesktopId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const env = {
      ...process.env,
      HOME: home,
      BIGBRAIN_CONFIG_DIR: path.join(home, '.config', 'bigbrain'),
      BIGBRAIN_POINTER_PATH: path.join(home, '.config', 'bigbrain', 'default-brain-home'),
      BIGBRAIN_STATE_ROOT: '',
      BIGBRAIN_CATALOG_PATH: '',
    };
    const initialized = await initializeBrainHome(brainHome, { env, brainName: 'Canonical Local Brain' });
    const legacyRegistry = {
      version: 1,
      activeBrainId: legacyDesktopId,
      brains: [{
        id: legacyDesktopId,
        name: 'Stale Desktop Name',
        home: brainHome,
        host: '127.0.0.1',
        port: 3333,
        serviceLabel: `ai.diffusing.bigbrain.${legacyDesktopId}`,
        status: 'running',
        owner: { name: 'Private Owner', email: 'owner@example.com' },
        createdAt: '2026-07-01T00:00:00.000Z',
      }],
    };
    const original = `${JSON.stringify(legacyRegistry, null, 2)}\n`;
    await fs.writeFile(registryPath, original, 'utf8');

    const result = await runNode([
      './bin/bigbrain.js',
      'brains',
      'import-registry',
      '--from',
      registryPath,
      '--json',
    ], { cwd: process.cwd(), env });
    assert.equal(result.code, 0, result.stderr);
    const imported = JSON.parse(result.stdout);
    assert.deepEqual(imported.unresolved_local_entries, []);
    assert.equal(imported.catalog.active_entry_id, initialized.config.brain_id);
    assert.equal(imported.catalog.brains.length, 1);
    assert.equal(imported.catalog.brains[0].entry_id, initialized.config.brain_id);
    assert.equal(imported.catalog.brains[0].brain_id, initialized.config.brain_id);
    assert.equal(imported.catalog.brains[0].brain_name, 'Canonical Local Brain');
    assert.equal(imported.catalog.brains[0].local.home, brainHome);
    assert.equal(imported.catalog.brains[0].local.port, 3333);
    assert.equal(await fs.readFile(registryPath, 'utf8'), original);
    assert.equal(await fs.readFile(imported.backup, 'utf8'), original);
    const savedCatalog = JSON.parse(await fs.readFile(path.join(env.BIGBRAIN_CONFIG_DIR, 'brains.json'), 'utf8'));
    assert.deepEqual(savedCatalog, imported.catalog);
    assert.doesNotMatch(JSON.stringify(imported.catalog), /owner@example\.com|Private Owner/);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('legacy read-only config gets stable in-memory identity without a config write', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-legacy-identity-'));
  try {
    const brainHome = path.join(rootDir, 'legacy-brain');
    const configPath = path.join(rootDir, 'config.json');
    await fs.mkdir(brainHome, { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify({ brain_dir: brainHome })}\n`, 'utf8');
    const before = await fs.readFile(configPath, 'utf8');
    const first = await loadConfig({ configPath });
    const second = await loadConfig({ configPath });
    assert.equal(first.brainId, second.brainId);
    assert.equal(first.brainName, 'Legacy Brain');
    assert.equal(await fs.readFile(configPath, 'utf8'), before);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('loads BigBrain user env from the current home config directory', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-user-env-'));
  try {
    const env = { HOME: path.join(rootDir, 'home') };
    const envPath = userEnvPath(env);
    await fs.mkdir(path.dirname(envPath), { recursive: true });
    await fs.writeFile(envPath, `
# BigBrain local secrets
OPENAI_API_KEY="from-user-env"
export BIGBRAIN_TEST_VALUE='quoted value'
`, 'utf8');

    const result = await loadUserEnv(env);
    assert.equal(result.missing, false);
    assert.equal(result.path, envPath);
    assert.deepEqual(result.loaded, ['OPENAI_API_KEY', 'BIGBRAIN_TEST_VALUE']);
    assert.equal(env.OPENAI_API_KEY, 'from-user-env');
    assert.equal(env.BIGBRAIN_TEST_VALUE, 'quoted value');
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('BigBrain user env does not override existing process values', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-user-env-existing-'));
  try {
    const env = {
      HOME: path.join(rootDir, 'home'),
      OPENAI_API_KEY: 'already-set',
    };
    const envPath = userEnvPath(env);
    await fs.mkdir(path.dirname(envPath), { recursive: true });
    await fs.writeFile(envPath, 'OPENAI_API_KEY=from-user-env\n', 'utf8');

    const result = await loadUserEnv(env);
    assert.deepEqual(result.loaded, []);
    assert.equal(env.OPENAI_API_KEY, 'already-set');
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI commands honor explicit --config paths', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-cli-config-'));
  try {
    const brainHome = path.join(rootDir, 'brain-home');
    const runtimeDir = path.join(rootDir, 'runtime');
    const configPath = path.join(runtimeDir, 'config.json');
    await fs.mkdir(path.join(brainHome, 'people'), { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.writeFile(path.join(brainHome, 'people', 'cli-config.md'), `---
title: CLI Config
---
# CLI Config

Explicit config path page.
`, 'utf8');
    await fs.writeFile(configPath, `${JSON.stringify({
      brain_dir: brainHome,
      sqlite_path: path.join(runtimeDir, 'bigbrain.sqlite'),
      include_globs: ['**/*.md'],
      exclude_globs: [],
    }, null, 2)}\n`, 'utf8');

    const sync = await runNode(['./bin/bigbrain.js', '--config', configPath, 'sync', '--json'], { cwd: process.cwd() });
    assert.equal(sync.code, 0, sync.stderr);
    const result = await runNode(['./bin/bigbrain.js', '--config', configPath, 'list', '--json'], { cwd: process.cwd() });
    assert.equal(result.code, 0, result.stderr);
    const rows = JSON.parse(result.stdout);
    assert.equal(rows.some((row) => row.slug === 'people/cli-config'), true);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI configures webhook event types and prompt payload fields', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-cli-events-'));
  try {
    const registryPath = path.join(rootDir, 'event-registry.json');
    await fs.writeFile(registryPath, `${JSON.stringify({
      version: 2,
      revision: 0,
      runtime: { id: 'client-1', kind: 'client' },
      brains: [],
      listeners: [{ id: 'granola', type: 'webhook', provider: 'granola' }],
      subscriptions: [],
    })}\n`, 'utf8');
    const result = await runNode(['./bin/bigbrain.js', '--json', 'events', 'configure', 'granola', '--event-type-path', 'event_type', '--event-type', 'note.generated', '--prompt-field', 'event_type', '--prompt-field', 'granola_id', '--prompt-field', 'title', '--prompt-omit-field', 'calendar_event'], {
      cwd: process.cwd(),
      env: { BIGBRAIN_EVENT_REGISTRY: registryPath, BIGBRAIN_EVENT_INBOX: path.join(rootDir, 'event-inbox.json') },
    });
    assert.equal(result.code, 0, result.stderr);
    const configured = JSON.parse(result.stdout);
    assert.equal(configured.event_type_path, 'event_type');
    assert.deepEqual(configured.event_types, ['note.generated']);
    assert.deepEqual(configured.prompt_payload_fields, ['event_type', 'granola_id', 'title']);
    assert.deepEqual(configured.prompt_omit_fields, ['calendar_event']);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI search prints whole-page evidence and deprecated query returns it without an answer', async () => {
  const fixture = await createFixture('bigbrain-cli-search-evidence-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/renewal.md', `---\ntitle: Renewal\nstatus: active\n---\n# Renewal\n\n${'Background context. '.repeat(40)}\nUnique complete evidence: renewal in November.\n`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const options = { cwd: process.cwd(), env: { OPENAI_API_KEY: '' } };
    const searched = await runNode(['./bin/bigbrain.js', '--config', fixture.configPath, 'search', 'Renewal'], options);
    assert.equal(searched.code, 0, searched.stderr);
    assert.match(searched.stdout, /Unique complete evidence: renewal in November/);
    assert.doesNotMatch(searched.stdout, /status: active/);
    const queried = await runNode(['./bin/bigbrain.js', '--config', fixture.configPath, 'query', 'Renewal', '--json'], options);
    assert.equal(queried.code, 0, queried.stderr);
    const result = JSON.parse(queried.stdout);
    assert.equal(result.answer, null);
    assert.match(result.search.retrieval_context.context, /Unique complete evidence: renewal in November/);
    assert.match(result.warnings.join('\n'), /query is deprecated/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('CLI reports search mode bundles', async () => {
  const result = await runNode(['./bin/bigbrain.js', 'search', 'modes', '--json'], { cwd: process.cwd() });
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.default_mode, 'balanced');
  assert.equal(report.default_ranking_policy, DEFAULT_RANKING_POLICY);
  assert.equal(report.active_mode, 'balanced');
  assert.equal(report.bundles.balanced.rerank, false);
  assert.equal(report.bundles.tokenmax.rerank, true);
  assert.equal(report.bundles.tokenmax.expansion, true);
});

test('CLI dashboard starts the dashboard server without opening a browser', async () => {
  const fixture = await createFixture('bigbrain-cli-dashboard-');
  let child;
  try {
    child = spawn(process.execPath, [
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'dashboard',
      '--port',
      '0',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    const line = await waitForStdoutLine(child, stdout, /Dashboard running at http:\/\/127\.0\.0\.1:\d+/);
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(url);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /dashboard-client\.js/);
    assert.equal(Buffer.concat(stderr).toString('utf8'), '');
  } finally {
    child?.kill();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('CLI runs deterministic retrieval evals', async () => {
  const text = await runNode(['./bin/bigbrain.js', 'eval', 'retrieval'], { cwd: process.cwd() });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Retrieval eval \(conservative, limit 5\)/);
  assert.match(text.stdout, /Hit@1:/);

  const json = await runNode(['./bin/bigbrain.js', 'eval', 'retrieval', '--json'], { cwd: process.cwd() });
  assert.equal(json.code, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.schema_version, 2);
  assert.equal(report.mode, 'conservative');
  assert.equal(report.case_count >= 8, true);
  assert.equal(report.metrics.hit_at_1, report.case_count);
  assert.equal(report.metrics.hit_at_5, report.case_count);
  assert.equal(report.gates.passed, true);
  assert.equal(report.family_metrics['alias-synonym'].hit_at_1, 2);
  assert.equal(typeof report._meta.metric_glossary.mrr, 'string');
});

test('CLI retrieval eval can load private cases outside the repo', async () => {
  const fixture = await createFixture('bigbrain-private-eval-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/private-eval.md', `---
title: Private Eval
---
# Private Eval

Private eval retrieval target.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const casesPath = path.join(fixture.rootDir, 'private-cases.json');
    await fs.writeFile(casesPath, `${JSON.stringify([
      {
        id: 'private-target',
        query: 'Private Eval',
        expected_slug: 'people/private-eval',
      },
    ], null, 2)}\n`, 'utf8');

    const result = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'retrieval',
      '--cases',
      casesPath,
      '--no-ai',
      '--json',
    ], { cwd: process.cwd() });
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.case_source, 'external');
    assert.equal(report.metrics.hit_at_1, 1);
    assert.equal(report.results[0].expected_slug, 'people/private-eval');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('real-brain retrieval evals use configured API access and support an explicit no-ai baseline', async () => {
  const fixture = await createFixture('bigbrain-private-eval-api-access-');
  const fakeKey = 'sk-test-eval-api-access-do-not-print';
  try {
    await writeMarkdown(fixture.brainHome, 'people/api-access.md', `---
title: API Access
---
# API Access

Private eval API access target.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const casesPath = path.join(fixture.rootDir, 'private-cases.jsonl');
    await fs.writeFile(casesPath, `# private corpus\n${JSON.stringify({
      id: 'api-access-target',
      query: 'API Access',
      expected_slug: 'people/api-access',
    })}\n`, 'utf8');

    const withAccess = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'retrieval',
      '--cases',
      casesPath,
      '--mode',
      'conservative',
      '--json',
    ], { cwd: process.cwd(), env: { OPENAI_API_KEY: fakeKey } });
    assert.equal(withAccess.code, 0, withAccess.stderr);
    const withAccessReport = JSON.parse(withAccess.stdout);
    assert.match(withAccessReport.warnings.join('\n'), /index has no embeddings/);
    assert.doesNotMatch(withAccessReport.warnings.join('\n'), /OPENAI_API_KEY is not set/);
    assert.doesNotMatch(`${withAccess.stdout}\n${withAccess.stderr}`, new RegExp(fakeKey));

    const withoutAccess = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'retrieval',
      '--cases',
      casesPath,
      '--mode',
      'conservative',
      '--no-ai',
      '--json',
    ], { cwd: process.cwd(), env: { OPENAI_API_KEY: fakeKey } });
    assert.equal(withoutAccess.code, 0, withoutAccess.stderr);
    const withoutAccessReport = JSON.parse(withoutAccess.stdout);
    assert.match(withoutAccessReport.warnings.join('\n'), /OPENAI_API_KEY is not set/);

    const synthetic = await runNode([
      './bin/bigbrain.js',
      'eval',
      'retrieval',
      '--mode',
      'conservative',
      '--json',
    ], { cwd: process.cwd(), env: { OPENAI_API_KEY: fakeKey } });
    assert.equal(synthetic.code, 0, synthetic.stderr);
    const syntheticReport = JSON.parse(synthetic.stdout);
    assert.match(syntheticReport.warnings.join('\n'), /OPENAI_API_KEY is not set/);
    assert.doesNotMatch(`${synthetic.stdout}\n${synthetic.stderr}`, new RegExp(fakeKey));
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('private retrieval eval cases reject duplicate ids and contradictory labels', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-private-eval-validation-'));
  try {
    const duplicatePath = path.join(rootDir, 'duplicate.jsonl');
    await fs.writeFile(duplicatePath, [
      JSON.stringify({ id: 'same-case', query: 'one', expected_slug: 'people/one' }),
      JSON.stringify({ id: 'same-case', query: 'two', expected_slug: 'people/two' }),
      '',
    ].join('\n'), 'utf8');
    await assert.rejects(loadRetrievalEvalCases(duplicatePath), /Duplicate retrieval eval case id/);

    const contradictoryPath = path.join(rootDir, 'contradictory.jsonl');
    await fs.writeFile(contradictoryPath, `# private corpus\n${JSON.stringify({
      id: 'contradictory-case',
      query: 'contradictory',
      relevant_slugs: ['people/one'],
      forbidden_slugs: ['people/one'],
    })}\n`, 'utf8');
    await assert.rejects(loadRetrievalEvalCases(contradictoryPath), /both relevant and forbidden/);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('CLI retrieval eval supports default private cases, redaction, replay, and compare', async () => {
  const fixture = await createFixture('bigbrain-private-eval-default-');
  const homeDir = path.join(fixture.rootDir, 'home');
  try {
    await writeMarkdown(fixture.brainHome, 'people/private-eval.md', `---
title: Private Eval
---
# Private Eval

Private eval retrieval target.
`);
    await writeMarkdown(fixture.brainHome, 'notes/private-decoy.md', `---
title: Private Decoy
---
# Private Decoy

Private eval retrieval target decoy.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const defaultCasesPath = path.join(homeDir, '.config', 'bigbrain', 'evals', 'retrieval-cases.jsonl');
    await fs.mkdir(path.dirname(defaultCasesPath), { recursive: true });
    await fs.writeFile(defaultCasesPath, [
      JSON.stringify({
        id: 'private-target',
        family: 'title-substring',
        query: 'Private Eval',
        expected_slug: 'people/private-eval',
      }),
      JSON.stringify({
        id: 'private-negative',
        family: 'hard-negative',
        query: 'Private Decoy',
        expected_slug: 'notes/private-decoy',
        forbidden_slugs: ['people/private-eval'],
      }),
      '',
    ].join('\n'), 'utf8');

    const env = { HOME: homeDir };
    const evalResult = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'retrieval',
      '--private',
      '--no-ai',
      '--redact',
      '--json',
    ], { cwd: process.cwd(), env });
    assert.equal(evalResult.code, 0, evalResult.stderr);
    const report = JSON.parse(evalResult.stdout);
    assert.equal(report.case_source, 'default-private');
    assert.equal(report.redacted, true);
    assert.equal(report.results[0].query, null);
    assert.equal(report.results[0].expected_slug.startsWith('slug-'), true);

    const exported = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'export',
      '--no-ai',
    ], { cwd: process.cwd(), env });
    assert.equal(exported.code, 0, exported.stderr);
    const baselinePath = path.join(fixture.rootDir, 'baseline.ndjson');
    await fs.writeFile(baselinePath, exported.stdout, 'utf8');
    const baselineRows = exported.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(baselineRows.length, 2);
    assert.equal(baselineRows[0].case_id, 'private-target');

    const replay = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'replay',
      '--against',
      baselinePath,
      '--no-ai',
      '--json',
    ], { cwd: process.cwd(), env });
    assert.equal(replay.code, 0, replay.stderr);
    const replayReport = JSON.parse(replay.stdout);
    assert.equal(replayReport.metrics.top1_stability_rate, 1);
    assert.equal(replayReport.moved_queries.length, 0);

    const compare = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'compare',
      '--private',
      '--no-ai',
      '--modes',
      'conservative',
      '--markdown',
    ], { cwd: process.cwd(), env });
    assert.equal(compare.code, 0, compare.stderr);
    assert.match(compare.stdout, /\| Mode \| Hit@1 \| Hit@3 \| Hit@5 \| MRR \| Recall@k \| Gates \|/);
    assert.match(compare.stdout, /\| conservative \|/);

    const policyCompare = await runNode([
      './bin/bigbrain.js',
      '--config',
      fixture.configPath,
      'eval',
      'compare',
      '--private',
      '--no-ai',
      '--arm',
      'lexical-only',
      '--policies',
      'baseline,combined',
      '--markdown',
    ], { cwd: process.cwd(), env });
    assert.equal(policyCompare.code, 0, policyCompare.stderr);
    assert.match(policyCompare.stdout, /\| Policy \| Hit@1 \| Hit@3 \| Hit@5 \|/);
    assert.match(policyCompare.stdout, /\| combined \|/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('folder recommendation routes operating preferences to protocol', () => {
  const result = recommendFolderForInput('Calendar organization preference for travel days');
  assert.equal(result.folder, 'protocol');
  assert.equal(result.relative_path.startsWith('protocol/'), true);
});

test('sync indexes markdown pages and search finds lexical matches', async () => {
  const fixture = await createFixture('bigbrain-sync-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alice-example.md', `---
title: Alice Example
---
# Alice Example

AI operator working on retrieval systems.
---
2026-05-18 | Met to discuss retrieval.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    const sync = await syncBrain({ config, apiKey: null });
    assert.equal(sync.indexed_pages >= 1, true);

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'retrieval systems', apiKey: null });
    assert.equal(result.fused[0].slug, 'people/alice-example');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search tolerates punctuation in natural-language queries', async () => {
  const fixture = await createFixture('bigbrain-search-punctuation-');
  try {
    await writeMarkdown(fixture.brainHome, 'deals/exampleco-process.md', `---
title: ExampleCo Process
---
# ExampleCo Process

Current ExampleCo sale timeline and next step.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'What is the current ExampleCo sale timeline and next step?', apiKey: null });
    assert.equal(result.fused.length > 0, true);
    assert.equal(result.fused.some((row) => row.slug === 'deals/exampleco-process'), true);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search falls back to lexical results and warns when OpenAI-backed retrieval fails', async () => {
  const fixture = await createFixture('bigbrain-search-fallback-');
  const originalFetch = globalThis.fetch;
  try {
    await writeMarkdown(fixture.brainHome, 'projects/seed-stage-advisory.md', `---
title: Seed-Stage Advisory
---
# Seed-Stage Advisory

Seed-stage companies I have advised include software, education, and workflow startups at the early operating stage.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({
      config,
      apiKey: 'test-key',
      embedder: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
    });

    globalThis.fetch = async () => {
      throw new Error('fetch failed');
    };

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'What seed-stage companies have I advised?', apiKey: 'test-key' });
    assert.equal(result.fused[0].slug, 'projects/seed-stage-advisory');
    assert.equal(result.warnings.length >= 1, true);
    assert.match(result.warnings.join('\n'), /falling back to lexical-only results/);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('deprecated query returns search evidence without calling an answer model', async () => {
  const fixture = await createFixture('bigbrain-query-fallback-');
  const originalFetch = globalThis.fetch;
  try {
    await writeMarkdown(fixture.brainHome, 'people/alex-rivera.md', `---
title: Alex Rivera
---
# Alex Rivera

Alex Rivera is the founder of ExampleCo and a useful customer-discovery contact.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    let modelCalls = 0;
    globalThis.fetch = async () => {
      modelCalls += 1;
      throw new Error('No model call expected without indexed embeddings');
    };

    const db = await openDatabase(config);
    const result = await queryBrain({ db, config, question: 'Who is Alex Rivera?', apiKey: 'test-key' });
    assert.equal(result.answer, null);
    assert.equal(result.search.fused[0].slug, 'people/alex-rivera');
    assert.equal(result.warnings.length >= 1, true);
    assert.match(result.warnings.join('\n'), /query is deprecated/);
    assert.match(result.search.retrieval_context.context, /useful customer-discovery contact/);
    assert.equal(modelCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search returns complete ranked content within budget, without frontmatter or synthesis calls', async () => {
  const fixture = await createFixture('bigbrain-query-complete-context-');
  const originalFetch = globalThis.fetch;
  try {
    const buriedEvidence = `Buried evidence: ${'context '.repeat(80)}the agreement renews in November.`;
    await writeMarkdown(fixture.brainHome, 'deals/example-agreement.md', `---
title: Example Agreement
aliases: [Renewal Agreement]
status: active
priority: p1
---
# Example Agreement

Opening context that is intentionally much longer than the former snippet.

${buriedEvidence}
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({
      config,
      apiKey: 'index-key',
      embedder: async (texts) => texts.map(() => [1, 0]),
    });

    let responseCalls = 0;
    globalThis.fetch = async (url, options) => {
      if (String(url).endsWith('/embeddings')) {
        return { ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) };
      }
      responseCalls += 1;
      throw new Error('Search must not synthesize an answer');
    };

    const db = await openDatabase(config);
    const result = await searchBrain({
      db,
      config,
      query: 'When does the agreement renew?',
      expand: false,
      apiKey: 'answer-key',
    });
    assert.equal(result.answer, undefined);
    assert.match(result.retrieval_context.context, /the agreement renews in November/);
    assert.match(result.retrieval_context.context, /Aliases: Renewal Agreement/);
    assert.doesNotMatch(JSON.stringify(result), /status: active|priority: p1|frontmatter_json|embedding_text/);
    assert.equal(result.retrieval_context.max_bytes, 65_536);
    assert.deepEqual(result.retrieval_context.included_pages, ['deals/example-agreement']);
    assert.deepEqual(result.retrieval_context.omitted_pages, []);
    assert.equal(responseCalls, 0);

    config.searchContextMaxBytes = 1;
    const overBudget = await searchBrain({
      db,
      config,
      query: 'When does the agreement renew?',
      explain: true,
      expand: false,
      apiKey: 'answer-key',
    });
    assert.equal(responseCalls, 0);
    assert.equal(overBudget.retrieval_context.context, '');
    assert.equal(overBudget.retrieval_context.used_bytes, 0);
    assert.deepEqual(overBudget.retrieval_context.included_pages, []);
    assert.deepEqual(overBudget.retrieval_context.omitted_pages, [{
      slug: 'deals/example-agreement',
      reason: 'over_budget',
    }]);
    assert.match(overBudget.warnings.join('\n'), /No page content was truncated/);
    assert.doesNotMatch(JSON.stringify(overBudget), /the agreement renews in November|frontmatter_json|embedding_text/);
    assert.equal(overBudget.fused[0].slug, 'deals/example-agreement');
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('oversized one-line pages cannot escape the context budget through lexical or alias previews', async () => {
  const fixture = await createFixture('bigbrain-search-preview-budget-');
  let db;
  try {
    const body = `Needle ${'large one-line body '.repeat(6000)}unique evidence at the end.`;
    await writeMarkdown(fixture.brainHome, 'projects/long-page.md', `---\ntitle: Long Page\naliases: [Shortcut]\n---\n${body}\n`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    config.searchContextMaxBytes = 1;
    db = await openDatabase(config);
    for (const query of ['Needle', 'Shortcut']) {
      for (const explain of [false, true]) {
        const result = await searchBrain({ db, config, query, explain, apiKey: null });
        assert.equal(result.fused[0].slug, 'projects/long-page');
        assert.equal(result.retrieval_context.context, '');
        assert.equal(result.retrieval_context.omitted_pages[0].reason, 'over_budget');
        for (const row of [...result.lexical, ...result.semantic, ...result.fused]) {
          assert.ok((row.summary?.length ?? 0) <= 240);
          assert.ok((row.snippet?.length ?? 0) <= 240);
        }
        assert.doesNotMatch(JSON.stringify(result), /unique evidence at the end/);
        assert.ok(Buffer.byteLength(JSON.stringify(result)) < 10_000);
      }
    }
  } finally {
    await db?.close?.();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search warns when semantic search is skipped because api key is missing', async () => {
  const fixture = await createFixture('bigbrain-search-no-api-key-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alex-rivera.md', `---
title: Alex Rivera
---
# Alex Rivera

Alex Rivera is the founder of ExampleCo.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'Alex Rivera', apiKey: null });
    assert.equal(result.fused[0].slug, 'people/alex-rivera');
    assert.match(result.warnings.join('\n'), /semantic search skipped because OPENAI_API_KEY is not set/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('deprecated query returns lexical page content without an API key', async () => {
  const fixture = await createFixture('bigbrain-query-no-api-key-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alex-rivera.md', `---
title: Alex Rivera
---
# Alex Rivera

Alex Rivera is the founder of ExampleCo.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const result = await queryBrain({ db, config, question: 'Alex Rivera', apiKey: null });
    assert.equal(result.answer, null);
    assert.equal(result.preferred_sources[0], 'people/alex-rivera');
    assert.match(result.warnings.join('\n'), /query is deprecated/);
    assert.match(result.search.retrieval_context.context, /Alex Rivera is the founder of ExampleCo/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search warns when semantic search is skipped because the index has no embeddings', async () => {
  const fixture = await createFixture('bigbrain-search-no-embeddings-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/alex-rivera.md', `---
title: Alex Rivera
---
# Alex Rivera

Alex Rivera is the founder of ExampleCo.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'Alex Rivera', apiKey: 'test-key' });
    assert.equal(result.fused[0].slug, 'people/alex-rivera');
    assert.match(result.warnings.join('\n'), /semantic search skipped because the index has no embeddings/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search defaults to hybrid fusion and supports explicit mocked reranking', async () => {
  const fixture = await createFixture('bigbrain-search-rerank-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/alpha.md', `---
title: Alpha Result
---
# Alpha Result

shared retrieval target
`);
    await writeMarkdown(fixture.brainHome, 'projects/beta.md', `---
title: Beta Result
---
# Beta Result

shared retrieval target
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    let rerankCalls = 0;
    const reranker = async ({ results }) => {
      rerankCalls += 1;
      return results.map((row, index) => ({
        index,
        score: row.slug === 'projects/beta' ? 1 : 0.1,
      }));
    };
    const defaultResult = await searchBrain({
      db,
      config,
      query: 'shared retrieval target',
      apiKey: 'test-key',
      explain: true,
      reranker,
    });
    assert.equal(DEFAULT_SEARCH_MODE, 'balanced');
    assert.equal(defaultResult.mode, 'balanced');
    assert.equal(defaultResult.explain.rerank_enabled, false);
    assert.equal(defaultResult.ranking_policy, 'contextual');
    assert.equal(rerankCalls, 0);

    const rerankedResult = await searchBrain({
      db,
      config,
      query: 'shared retrieval target',
      apiKey: 'test-key',
      explain: true,
      ablationArm: 'hybrid-reranked',
      reranker,
    });
    assert.equal(rerankCalls, 1);
    assert.equal(rerankedResult.fused[0].slug, 'projects/beta');
    assert.equal(rerankedResult.fused[0].rerank_score, 1);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('model reranking receives complete indexed bodies and timelines instead of previews', async () => {
  const fixture = await createFixture('bigbrain-rerank-whole-page-');
  const originalFetch = globalThis.fetch;
  let db;
  try {
    for (const id of ['alpha', 'beta']) {
      await writeMarkdown(fixture.brainHome, `projects/${id}.md`, `---\ntitle: ${id}\naliases: [${id} alias]\nstatus: active\npriority: p1\n---\n# ${id}\n\nshared retrieval target\n\n${'Background detail. '.repeat(80)}\nBuried ${id} evidence beyond every preview.\n\n## Timeline\n- 2026-09-14: ${id} agreement was renewed.\n<!-- bigbrain:timeline hidden provenance -->\n`);
    }
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    db = await openDatabase(config);
    let modelCalls = 0;
    globalThis.fetch = async (url, options) => {
      assert.match(String(url), /\/responses$/);
      modelCalls += 1;
      const payload = JSON.parse(options.body);
      const prompt = payload.input[1].content[0].text;
      for (const id of ['alpha', 'beta']) {
        assert.match(prompt, new RegExp(`Buried ${id} evidence beyond every preview`));
        assert.match(prompt, new RegExp(`${id} agreement was renewed`));
        assert.match(prompt, new RegExp(`Aliases: ${id} alias`));
      }
      assert.doesNotMatch(prompt, /status: active|priority: p1|hidden provenance|Snippet:|Summary:/);
      assert.match(payload.input[0].content[0].text, /zero-based candidate index/);
      return { ok: true, json: async () => ({ output_text: JSON.stringify({ scores: [{ index: 0, score: 0 }, { index: 1, score: 1 }] }) }) };
    };
    const result = await searchBrain({ db, config, query: 'shared retrieval target', mode: 'tokenmax', expand: false, apiKey: 'mock-key' });
    assert.equal(modelCalls, 1);
    assert.equal(result.reranking.status, 'completed');
    assert.deepEqual(result.reranking.included_pages, ['projects/alpha', 'projects/beta']);
    assert.equal(result.fused[0].slug, 'projects/beta');
    assert.deepEqual(result.retrieval_context.included_pages, ['projects/beta', 'projects/alpha']);
    assert.equal(result.reranking.context, undefined);
    assert.doesNotMatch(JSON.stringify(result.fused), /Buried .* evidence|retrieval_content|embedding_text/);
  } finally {
    globalThis.fetch = originalFetch;
    await db?.close?.();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('reranking respects whole-page budget, preserves unread tail, and rejects incomplete scores', async () => {
  const fixture = await createFixture('bigbrain-rerank-budget-');
  let db;
  try {
    for (const id of ['alpha', 'bravo', 'delta']) {
      await writeMarkdown(fixture.brainHome, `projects/${id}.md`, `---\ntitle: Match\n---\n# Match\n\nshared retrieval target\n\n${'Context '.repeat(60)}\nEvidence for ${id}.\n`);
    }
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    db = await openDatabase(config);
    const baseline = await searchBrain({ db, config, query: 'shared retrieval target', limit: 3, apiKey: null });
    const firstTwo = await searchBrain({ db, config, query: 'shared retrieval target', limit: 2, apiKey: null });
    config.searchContextMaxBytes = firstTwo.retrieval_context.used_bytes;
    let modelCalls = 0;
    const reranker = async ({ results, context }) => {
      modelCalls += 1;
      assert.equal(results.length, 2);
      assert.equal(context, firstTwo.retrieval_context.context);
      assert.ok(Buffer.byteLength(context) <= config.searchContextMaxBytes);
      assert.doesNotMatch(context, /Evidence for delta/);
      return [{ index: 0, score: 0 }, { index: 1, score: 1 }];
    };
    const options = { db, config, query: 'shared retrieval target', mode: 'tokenmax', expand: false, limit: 3, apiKey: 'mock-key', reranker };
    const result = await searchBrain(options);
    assert.equal(modelCalls, 1);
    assert.deepEqual(result.fused.map((row) => row.slug), ['projects/bravo', 'projects/alpha', 'projects/delta']);
    assert.equal(result.fused[2].rerank_score, undefined);
    assert.deepEqual(result.reranking.omitted_pages, [{ slug: 'projects/delta', reason: 'over_budget' }]);
    assert.ok(result.reranking.used_bytes <= result.reranking.max_bytes);

    const incomplete = await searchBrain({ ...options, reranker: async () => [{ index: 0, score: 1 }] });
    assert.equal(incomplete.reranking.status, 'failed');
    assert.deepEqual(incomplete.fused.map((row) => row.slug), baseline.fused.map((row) => row.slug));
    assert.ok(incomplete.fused.every((row) => row.rerank_score === undefined));

    config.searchContextMaxBytes = 1;
    const skipped = await searchBrain(options);
    assert.equal(modelCalls, 1);
    assert.equal(skipped.reranking.status, 'skipped');
    assert.deepEqual(skipped.reranking.included_pages, []);
    assert.deepEqual(skipped.fused.map((row) => row.slug), baseline.fused.map((row) => row.slug));
  } finally {
    await db?.close?.();
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('retrieval ablation arms isolate lexical, semantic, fusion, and reranking calls', async () => {
  const fixture = await createFixture('bigbrain-search-ablation-arms-');
  const originalFetch = globalThis.fetch;
  try {
    await writeMarkdown(fixture.brainHome, 'projects/semantic-target.md', `---
title: Semantic Target
---
# Semantic Target

Durable orchid evidence for the intended semantic page.
`);
    await writeMarkdown(fixture.brainHome, 'notes/semantic-decoy.md', `---
title: Semantic Decoy
---
# Semantic Decoy

Unrelated background evidence for the decoy page.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({
      config,
      apiKey: 'index-key',
      embedder: async (texts) => texts.map((text) => (
        text.includes('orchid evidence') ? [1, 0] : [0, 1]
      )),
    });
    const db = await openDatabase(config);
    let embeddingCalls = 0;
    let rerankCalls = 0;
    globalThis.fetch = async (url) => {
      assert.match(String(url), /\/embeddings$/);
      embeddingCalls += 1;
      return {
        ok: true,
        json: async () => ({ data: [{ embedding: [1, 0] }] }),
      };
    };
    const reranker = async ({ results }) => {
      rerankCalls += 1;
      return results.map((row, index) => ({ index, score: row.slug === 'notes/semantic-decoy' ? 1 : 0.1 }));
    };

    const lexical = await searchBrain({
      db,
      config,
      query: 'Semantic Target',
      apiKey: 'ambient-key',
      mode: 'balanced',
      ablationArm: 'lexical-only',
      reranker,
      explain: true,
    });
    assert.equal(embeddingCalls, 0);
    assert.equal(rerankCalls, 0);
    assert.equal(lexical.semantic.length, 0);
    assert.equal(lexical.explain.expansion_enabled, false);

    const semantic = await searchBrain({
      db,
      config,
      query: 'meaning without lexical overlap',
      apiKey: 'ambient-key',
      mode: 'balanced',
      ablationArm: 'semantic-only',
      strictRetrieval: true,
      reranker,
      explain: true,
    });
    assert.equal(embeddingCalls, 1);
    assert.equal(rerankCalls, 0);
    assert.equal(semantic.lexical.length, 0);
    assert.equal(semantic.fused[0].slug, 'projects/semantic-target');
    assert.equal(semantic.fused[0].page_kind, 'canonical');
    assert.match(semantic.fused[0].updated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(semantic.fused[0].boosts.length, 0);

    const fusion = await searchBrain({
      db,
      config,
      query: 'Semantic Target',
      apiKey: 'ambient-key',
      mode: 'balanced',
      ablationArm: 'hybrid-fusion',
      strictRetrieval: true,
      reranker,
      explain: true,
    });
    assert.equal(embeddingCalls, 2);
    assert.equal(rerankCalls, 0);
    assert.equal(fusion.lexical.length > 0, true);
    assert.equal(fusion.semantic.length > 0, true);

    const reranked = await searchBrain({
      db,
      config,
      query: 'Semantic Target',
      apiKey: 'ambient-key',
      mode: 'conservative',
      ablationArm: 'hybrid-reranked',
      strictRetrieval: true,
      reranker,
      explain: true,
    });
    assert.equal(embeddingCalls, 3);
    assert.equal(rerankCalls, 1);
    assert.equal(reranked.explain.rerank_enabled, true);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('semantic retrieval eval arms fail closed without model access', async () => {
  const fixture = await createFixture('bigbrain-eval-ablation-access-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/eval-target.md', `---
title: Eval Target
---
# Eval Target

Evaluation target.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    await assert.rejects(
      runRetrievalEvalOnConfig({
        config,
        arm: 'semantic-only',
        apiKey: null,
        cases: [{ id: 'target', query: 'Eval Target', expected_slug: 'people/eval-target' }],
      }),
      /requires configured OpenAI API access/,
    );
    await assert.rejects(
      runRetrievalEvalOnConfig({
        config,
        arm: 'hybrid-fusion',
        apiKey: 'test-key',
        cases: [{ id: 'target', query: 'Eval Target', expected_slug: 'people/eval-target' }],
      }),
      /index has no embeddings/,
    );
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('CLI rejects contradictory or mixed retrieval ablation options', async () => {
  const noAiSemantic = await runNode([
    './bin/bigbrain.js',
    'eval',
    'retrieval',
    '--arm',
    'semantic-only',
    '--no-ai',
  ], { cwd: process.cwd() });
  assert.notEqual(noAiSemantic.code, 0);
  assert.match(noAiSemantic.stderr, /only be combined with the lexical-only/);

  const mixedCompare = await runNode([
    './bin/bigbrain.js',
    'eval',
    'compare',
    '--arms',
    'lexical-only,semantic-only',
    '--modes',
    'conservative,balanced',
  ], { cwd: process.cwd() });
  assert.notEqual(mixedCompare.code, 0);
  assert.match(mixedCompare.stderr, /only one of --arms, --modes, or --policies/);
});

test('tokenmax mode enables query expansion', async () => {
  const fixture = await createFixture('bigbrain-search-tokenmax-expansion-');
  const originalFetch = globalThis.fetch;
  try {
    await writeMarkdown(fixture.brainHome, 'tasks/current-priorities.md', `---
title: Current Priorities
---
# Current Priorities

Next on my TODO list is retrieval quality and MCP query behavior.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ output_text: '["retrieval quality priorities","MCP query behavior"]' }),
    });

    const db = await openDatabase(config);
    const result = await searchBrain({
      db,
      config,
      query: "What's next on my TODO list?",
      apiKey: 'test-key',
      mode: 'tokenmax',
      reranker: async ({ results }) => results.map((row, index) => ({ index, score: 1 - (index * 0.01) })),
    });
    assert.equal(result.mode, 'tokenmax');
    assert.equal(result.expanded, true);
    assert.equal(result.queries.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('search matches frontmatter aliases and stamps create safety', async () => {
  const fixture = await createFixture('bigbrain-search-alias-');
  try {
    await writeMarkdown(fixture.brainHome, 'concepts/mingtang.md', `---
title: Mingtang
aliases: [Hall of Light]
---
# Mingtang

Canonical concept page for the hall.
`);
    await writeMarkdown(fixture.brainHome, 'notes/hall-of-light-mention.md', `---
title: Hall of Light Mention
---
# Hall of Light Mention

A passing note that mentions Hall of Light.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });

    const db = await openDatabase(config);
    const result = await searchBrain({ db, config, query: 'Hall of Light', apiKey: null, mode: 'conservative', explain: true });
    assert.equal(result.fused[0].slug, 'concepts/mingtang');
    assert.equal(result.fused[0].evidence, 'alias_hit');
    assert.equal(result.fused[0].create_safety, 'exists');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('fused search favors the strongest semantic page across multiple ranked lists', () => {
  const fused = fuseResults(
    [
      { slug: 'deals/exampleco-jordan-engagement-proposal', title: 'Jordan Lee Engagement Proposal', type: 'deals', summary: '', snippet: 'next step', lexical_score: -1 },
      { slug: 'people/jordan-lee', title: 'Jordan Lee', type: 'people', summary: '', snippet: 'sale', lexical_score: -2 },
    ],
    [
      { slug: 'deals/exampleco-process', title: 'ExampleCo Process', type: 'deals', summary: '', snippet: 'sale timeline', semantic_score: 0.9 },
      { slug: 'deals/exampleco-jordan-engagement-proposal', title: 'Jordan Lee Engagement Proposal', type: 'deals', summary: '', snippet: 'next step', semantic_score: 0.7 },
    ],
    3,
  );

  assert.equal(fused[0].slug, 'deals/exampleco-jordan-engagement-proposal');
  assert.equal(fused.some((row) => row.slug === 'deals/exampleco-process'), true);
});

test('retrieval context includes only whole pages in rank order within the byte budget', () => {
  const results = [
    {
      slug: 'deals/exampleco-process',
      title: 'ExampleCo Process',
      embedding_text: 'Title: ExampleCo Process\n\nContent:\nComplete competitive sale timeline with buried evidence.',
    },
    {
      slug: 'companies/exampleco',
      title: 'ExampleCo',
      embedding_text: 'Title: ExampleCo\n\nContent:\nComplete company context.',
    },
  ];
  const context = formatRetrievalContext(results);

  assert.match(context, /Top-ranked sources:/);
  assert.match(context, /1\. deals\/exampleco-process — ExampleCo Process/);
  assert.match(context, /Result 1\nSlug: deals\/exampleco-process/);
  assert.match(context, /Complete competitive sale timeline with buried evidence/);
  assert.match(context, /Complete company context/);
  assert.doesNotMatch(context, /Snippet:/);

  const firstOnly = formatRetrievalContext([results[0]]);
  const budgeted = buildRankedRetrievalContext(results, { maxBytes: Buffer.byteLength(firstOnly, 'utf8') });
  assert.equal(budgeted.context, firstOnly);
  assert.equal(budgeted.used_bytes <= budgeted.max_bytes, true);
  assert.deepEqual(budgeted.included_pages, ['deals/exampleco-process']);
  assert.deepEqual(budgeted.omitted_pages, [{ slug: 'companies/exampleco', reason: 'over_budget' }]);
  assert.equal(budgeted.stop_reason, 'budget');
  assert.doesNotMatch(budgeted.context, /Complete company context/);

  const unicodeResult = [{
    slug: 'concepts/unicode',
    title: 'Unicode',
    embedding_text: `Title: Unicode\n\nContent:\n${'🙂'.repeat(20)}`,
  }];
  const unicodeContext = formatRetrievalContext(unicodeResult);
  const unicodeBudgeted = buildRankedRetrievalContext(unicodeResult, {
    maxBytes: Buffer.byteLength(unicodeContext, 'utf8') - 1,
  });
  assert.equal(unicodeBudgeted.context, '');
  assert.deepEqual(unicodeBudgeted.included_pages, []);
});

test('auto expansion stays off for direct entity lookups and on for broader questions', () => {
  assert.equal(shouldAutoExpandQuery('Jordan Lee'), false);
  assert.equal(shouldAutoExpandQuery('Who is Jordan Lee?'), false);
  assert.equal(shouldAutoExpandQuery("What's next on my TODO list?"), true);
  assert.equal(shouldAutoExpandQuery('what did i mention recently about example ai?'), true);
});

test('direct multi-word lookups classify as entity intent', () => {
  assert.equal(classifyQueryIntent('Alex Rivera'), 'entity');
  assert.equal(classifyQueryIntent('Wellness App'), 'entity');
  assert.equal(classifyQueryIntent('current buyer status'), 'general');
});

test('query boosts keep exact title matches ahead of semantic neighbors', () => {
  const results = [
    {
      slug: 'people/taylor-brooks',
      title: 'Taylor Brooks',
      type: 'people',
      summary: '',
      snippet: '',
      score: 1,
      lexicalHits: 0,
      semanticHits: 1,
    },
    {
      slug: 'people/alex-rivera',
      title: 'Alex Rivera',
      type: 'people',
      summary: '',
      snippet: '',
      score: 0.92,
      lexicalHits: 1,
      semanticHits: 1,
    },
  ];

  boostResultsForQuery(results, 'Alex Rivera');
  results.sort((left, right) => right.score - left.score || left.slug.localeCompare(right.slug));
  assert.equal(results[0].slug, 'people/alex-rivera');
});

test('ranking experiment policies isolate title, canonical-kind, and active-state signals', () => {
  const entityRows = [
    { slug: 'people/luciano-vital', title: 'Luciano Vital', type: 'people', page_kind: 'canonical', score: 1, boosts: [] },
    { slug: 'meetings/.raw/luciano-note', title: 'Luciano source note', type: 'meetings', page_kind: 'attachment', score: 1, boosts: [] },
  ];
  applyRankingExperimentPolicy(entityRows, {
    query: 'Who is Luciano Vital and what role does he play?',
    intent: 'entity',
    profile: RANKING_EXPERIMENT_POLICIES.combined,
  });
  assert.equal(entityRows[0].score, 1.25);
  assert.equal(entityRows[1].score, 0.72);

  const taskRows = [
    { slug: 'tasks/current', title: 'Current Task', type: 'tasks', page_kind: 'canonical', frontmatter_json: '{"status":"in_progress"}', score: 1, boosts: [] },
    { slug: 'tasks/archived', title: 'Archived Task', type: 'tasks', page_kind: 'canonical', frontmatter_json: '{"status":"archived"}', score: 1, boosts: [] },
  ];
  applyRankingExperimentPolicy(taskRows, {
    query: 'What is the current task?',
    intent: 'temporal',
    profile: RANKING_EXPERIMENT_POLICIES['active-state'],
  });
  assert.equal(taskRows[0].score, 1.15);
  assert.equal(taskRows[1].score, 0.7);
});

test('graph ranking policies add bounded one-hop and two-hop candidates with provenance', async () => {
  const fixture = await createFixture('bigbrain-graph-ranking-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/seed-page.md', `---
title: Seed Page
---
# Seed Page

Unique graph seed phrase. Related person: [[people/target-person]].
`);
    await writeMarkdown(fixture.brainHome, 'people/target-person.md', `---
title: Target Person
---
# Target Person

Relationship bridge to [[organizations/endpoint-org]].
`);
    await writeMarkdown(fixture.brainHome, 'organizations/endpoint-org.md', `---
title: Endpoint Org
---
# Endpoint Org

Graph traversal endpoint.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const db = await openDatabase(config);
    try {
      const oneHop = await searchBrain({
        db,
        config,
        query: 'Unique graph seed phrase',
        limit: 10,
        apiKey: null,
        ablationArm: 'lexical-only',
        rankingPolicy: 'graph-one-hop',
        explain: true,
      });
      const target = oneHop.fused.find((row) => row.slug === 'people/target-person');
      assert.equal(target?.rank_contributions.some((entry) => entry.source === 'graph' && entry.hop === 1), true);
      assert.deepEqual(target?.graph_paths[0].path, ['projects/seed-page', 'people/target-person']);

      const twoHop = await searchBrain({
        db,
        config,
        query: 'Unique graph seed phrase',
        limit: 10,
        apiKey: null,
        ablationArm: 'lexical-only',
        rankingPolicy: 'combined-graph-two-hop',
        explain: true,
      });
      const endpoint = twoHop.fused.find((row) => row.slug === 'organizations/endpoint-org');
      assert.equal(endpoint?.rank_contributions.some((entry) => entry.source === 'graph' && entry.hop === 2), true);
      assert.deepEqual(endpoint?.graph_paths[0].path, [
        'projects/seed-page',
        'people/target-person',
        'organizations/endpoint-org',
      ]);
    } finally {
      await db.close?.();
    }
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('relational graph gate activates only for explicit relationship questions', () => {
  assert.equal(shouldExpandGraphForQuery('Which project is directly linked from Luciano Vital?'), true);
  assert.equal(shouldExpandGraphForQuery('Which company is connected through the July meeting?'), true);
  assert.equal(shouldExpandGraphForQuery('Which meeting covered Ivana\'s DoorDash strategy?'), true);
  assert.equal(shouldExpandGraphForQuery('Who is Luciano Vital?'), false);
  assert.equal(shouldExpandGraphForQuery('What is the active Taleem task?'), false);
});

test('health reports page-shape issues', async () => {
  const fixture = await createFixture('bigbrain-health-');
  try {
    await writeMarkdown(fixture.brainHome, 'people/broken.md', '# Broken Page Without Frontmatter');
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config);
    assert.equal(report.finding_count > 0, true);
    assert.equal(report.findings.some((finding) => finding.finding_type === 'missing_frontmatter'), true);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health flags folders missing FILING.md', async () => {
  const fixture = await createFixture('bigbrain-filing-health-');
  try {
    await writeAllDefaultFilingRules(fixture.brainHome);
    await writeMarkdown(fixture.brainHome, 'projects/acme-rollout.md', `---
type: project
title: Acme Rollout
---
# Acme Rollout

Operational rollout notes.

---

## Timeline

- 2026-06-29: Created.
`);
    await fs.mkdir(path.join(fixture.brainHome, 'projects', 'client-work'), { recursive: true });
    await fs.mkdir(path.join(fixture.brainHome, 'projects', '.raw', 'nested-asset-folder'), { recursive: true });
    await fs.mkdir(path.join(fixture.brainHome, '.bigbrain-state', 'runtime'), { recursive: true });

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config);
    const missing = report.findings.filter((finding) => finding.finding_type === 'missing_filing_rules');

    assert.equal(report.filing_rules_status.missing_count, 1);
    assert.deepEqual(missing.map((finding) => finding.details.expected_path), ['projects/client-work/FILING.md']);

    await writeMarkdown(fixture.brainHome, 'projects/client-work/FILING.md', '# Client Work Filing\n\nUse for client work project subfolders.\n');
    await syncBrain({ config, apiKey: null });
    const repaired = await runHealthCheck(config);

    assert.equal(repaired.filing_rules_status.missing_count, 0);
    assert.equal(repaired.findings.some((finding) => finding.finding_type === 'missing_filing_rules'), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health verifies the bigbrain command is available on PATH from outside the repo', async () => {
  const fixture = await createFixture('bigbrain-cli-health-');
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const fakeBinDir = path.join(fixture.rootDir, 'fake-bin');
    const probeDir = path.join(fixture.rootDir, 'probe-dir');
    await fs.mkdir(fakeBinDir, { recursive: true });
    await fs.mkdir(probeDir, { recursive: true });
    await fs.writeFile(path.join(fakeBinDir, 'bigbrain'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.resolve('bin/bigbrain.js'))} \"$@\"\n`, 'utf8');
    await fs.chmod(path.join(fakeBinDir, 'bigbrain'), 0o755);

    const report = await runHealthCheck(config, {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
      cliCwd: probeDir,
    });

    assert.equal(report.cli_status.available, true);
    assert.equal(report.findings.some((finding) => finding.finding_type === 'cli_not_available_globally'), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health persists compact hosted brain git durability state', async () => {
  const fixture = await createFixture('bigbrain-git-health-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/git-health.md', `---
title: Git Health
---
# Git Health

Git durability status page.
`);
    const remoteDir = path.join(fixture.rootDir, 'remote.git');
    await execFileAsync('git', ['init', '--bare', remoteDir]);
    await execFileAsync('git', ['-C', fixture.brainHome, 'init']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'config', 'user.name', 'Test User']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'add', '.']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'commit', '-m', 'initial brain']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'branch', '-M', 'main']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'remote', 'add', 'origin', remoteDir]);
    await execFileAsync('git', ['-C', fixture.brainHome, 'push', '-u', 'origin', 'main']);

    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    await execFileAsync('git', ['-C', fixture.brainHome, 'add', '.']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'commit', '-m', 'sync state']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'push']);
    const cleanReport = await runHealthCheck(config, { cliCommand: process.execPath });

    assert.equal(cleanReport.git_status.sync_status, 'in_sync');
    assert.equal(cleanReport.git_status.needs_attention, false);
    assert.equal(cleanReport.findings.some((finding) => finding.finding_type === 'git_status'), false);

    await fs.appendFile(path.join(fixture.brainHome, 'projects/git-health.md'), '\nUncommitted runtime edit.\n', 'utf8');
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config, { cliCommand: process.execPath });

    assert.equal(report.git_status.canonical_remote, 'origin');
    assert.equal(report.git_status.canonical_branch, 'main');
    assert.equal(report.git_status.ahead_count, 0);
    assert.equal(report.git_status.behind_count, 0);
    assert.equal(report.git_status.sync_status, 'dirty');
    assert.equal(report.git_status.needs_attention, true);
    const gitFinding = report.findings.find((finding) => finding.finding_type === 'git_status');
    assert.equal(gitFinding.severity, 'medium');

    const db = await openDatabase(config);
    const state = await getHostedBrainGitState(db, config.brainDir);
    assert.equal(state.brain_dir, config.brainDir);
    assert.equal(state.canonical_remote, 'origin');
    assert.equal(state.canonical_branch, 'main');
    assert.equal(state.sync_status, 'dirty');
    assert.equal(state.health_status, 'needs_attention');
    assert.equal(state.needs_attention, true);
    assert.equal(state.dirty, true);
    assert.equal(state.latest_error_code, null);
    await db.close?.();
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health treats an unconfigured Git upstream as an optional backup recommendation', async () => {
  const fixture = await createFixture('bigbrain-git-backup-optional-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/local-only.md', `---
title: Local Only
---
# Local Only

Git backup is optional.
`);
    await execFileAsync('git', ['-C', fixture.brainHome, 'init']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'config', 'user.name', 'Test User']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'add', '.']);
    await execFileAsync('git', ['-C', fixture.brainHome, 'commit', '-m', 'local brain']);

    const config = await loadConfig({ configPath: fixture.configPath });
    const report = await runHealthCheck(config, { cliCommand: process.execPath });

    assert.equal(report.git_status.sync_status, 'no_upstream');
    assert.equal(report.git_status.needs_attention, false);
    assert.equal(report.git_status.health_status, 'ok');
    const gitFinding = report.findings.find((finding) => finding.finding_type === 'git_status');
    assert.equal(gitFinding.severity, 'low');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health treats a brain without Git as an optional backup recommendation', async () => {
  const fixture = await createFixture('bigbrain-without-git-');
  try {
    await writeMarkdown(fixture.brainHome, 'projects/workshop-brain.md', `---
title: Workshop Brain
---
# Workshop Brain

No Git setup is required.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    const report = await runHealthCheck(config, { cliCommand: process.execPath });

    assert.equal(report.git_status.sync_status, 'no_repository');
    assert.equal(report.git_status.needs_attention, false);
    assert.equal(report.git_status.health_status, 'ok');
    const gitFinding = report.findings.find((finding) => finding.finding_type === 'git_status');
    assert.equal(gitFinding.severity, 'low');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health accepts active automations that match repo templates', async () => {
  const fixture = await createFixture('bigbrain-automation-template-health-');
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const templateDir = path.join(fixture.rootDir, 'templates', 'automations');
    const activeDir = path.join(fixture.rootDir, 'active', 'automations');
    const automation = `version = 1
id = "bigbrain-frequent-sync"
kind = "cron"
name = "BigBrain Frequent Sync"
prompt = "Run sync."
status = "ACTIVE"
rrule = "FREQ=MINUTELY;INTERVAL=45"
created_at = 1
updated_at = 2
`;

    await writeAutomationToml(templateDir, 'bigbrain-frequent-sync', automation);
    await writeAutomationToml(activeDir, 'bigbrain-frequent-sync', automation
      .replace('updated_at = 2', 'updated_at = 3')
      .replace('created_at = 1', 'target = { type = "project", project_id = "local-project" }\ncreated_at = 1'));

    const report = await runHealthCheck(config, {
      cliCommand: process.execPath,
      automationTemplateDir: templateDir,
      automationActiveDir: activeDir,
    });

    assert.equal(report.automation_template_status.checked_count, 1);
    assert.equal(report.automation_template_status.mismatch_count, 0);
    assert.equal(report.findings.some((finding) => finding.finding_type === 'automation_template_mismatch'), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health flags active automation definitions that drift from repo templates', async () => {
  const fixture = await createFixture('bigbrain-automation-template-drift-');
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const templateDir = path.join(fixture.rootDir, 'templates', 'automations');
    const activeDir = path.join(fixture.rootDir, 'active', 'automations');
    await writeAutomationToml(templateDir, 'bigbrain-nightly-maintenance', `version = 1
id = "bigbrain-nightly-maintenance"
kind = "cron"
name = "BigBrain Nightly Maintenance"
prompt = "Run sync, health, and refresh."
status = "ACTIVE"
rrule = "FREQ=DAILY;BYHOUR=3;BYMINUTE=30;BYSECOND=0"
`);
    await writeAutomationToml(activeDir, 'bigbrain-nightly-maintenance', `version = 1
id = "bigbrain-nightly-maintenance"
kind = "cron"
name = "BigBrain Nightly Maintenance"
prompt = "Run only health."
status = "ACTIVE"
rrule = "FREQ=DAILY;BYHOUR=3;BYMINUTE=30;BYSECOND=0"
`);

    const report = await runHealthCheck(config, {
      cliCommand: process.execPath,
      automationTemplateDir: templateDir,
      automationActiveDir: activeDir,
    });
    const finding = report.findings.find((item) => item.finding_type === 'automation_template_mismatch');

    assert.equal(report.automation_template_status.mismatch_count, 1);
    assert.equal(Boolean(finding), true);
    assert.equal(finding.severity, 'medium');
    assert.equal(finding.details.id, 'bigbrain-nightly-maintenance');
    assert.equal(finding.details.status, 'mismatch');
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health applies the generic page boundary to meeting pages', async () => {
  const fixture = await createFixture('bigbrain-meeting-health-');
  try {
    await writeMarkdown(fixture.brainHome, 'meetings/client-sync.md', `---
title: Client Sync
date: 2026-05-19
---
# Client Sync

**Attendees:** Alex, Jordan
**Date:** 2026-05-19

## Prep
### Context
- Discuss renewal and open commercial questions.

### Meeting Plan
- Confirm decision-maker.
- Push for next step.

## Summary
- Good call.

## Key Decisions
- Follow up with revised draft.

## Action Items
- Alex to send the draft.

## Discussion Notes
- Commercial terms remain open.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config);
    const meetingFindings = report.findings.filter((finding) => finding.page_slug === 'meetings/client-sync');
    assert.equal(meetingFindings.some((finding) => finding.finding_type === 'missing_separator'), true);
    assert.equal(meetingFindings.some((finding) => finding.finding_type === 'missing_timeline'), true);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health does not require meeting-specific headings', async () => {
  const fixture = await createFixture('bigbrain-meeting-headings-');
  try {
    await writeMarkdown(fixture.brainHome, 'meetings/missing-sections.md', `---
title: Missing Sections
date: 2026-05-19
---
# Missing Sections

**Attendees:** Alex
**Date:** 2026-05-19

## Summary
- Only summary exists.

---

## Timeline

- **2026-05-19** | Captured meeting note.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config);
    const meetingFindings = report.findings.filter((item) => item.page_slug === 'meetings/missing-sections');
    assert.equal(meetingFindings.some((finding) => finding.finding_type.startsWith('missing_meeting_')), false);
    assert.equal(meetingFindings.some((finding) => finding.finding_type.startsWith('invalid_meeting_')), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health accepts arbitrary current meeting sections with the generic boundary', async () => {
  const fixture = await createFixture('bigbrain-meeting-prep-headings-');
  try {
    await writeMarkdown(fixture.brainHome, 'meetings/prep-missing-plan.md', `---
title: Prep Missing Plan
date: 2026-05-19
---
# Prep Missing Plan

**Attendees:** Alex
**Date:** 2026-05-19

## Prep
### Context
- Background only.

## Summary
- Good call.

## Key Decisions
- None yet.

## Action Items
- Follow up.

## Discussion Notes
- Notes.

---

## Timeline

- **2026-05-19** | Captured meeting note.
`);
    const config = await loadConfig({ configPath: fixture.configPath });
    await syncBrain({ config, apiKey: null });
    const report = await runHealthCheck(config);
    const meetingFindings = report.findings.filter((item) => item.page_slug === 'meetings/prep-missing-plan');
    assert.equal(meetingFindings.some((finding) => finding.finding_type.startsWith('missing_meeting_')), false);
    assert.equal(meetingFindings.some((finding) => finding.finding_type.startsWith('invalid_meeting_')), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('fusion prefers lexical hits over semantic-only ties for direct lookups', () => {
  const fused = fuseResults(
    [
      {
        slug: 'companies/professional-expertise-trading-company',
        title: 'Professional Expertise Trading Company',
        type: 'companies',
        summary: '# Professional Expertise Trading Company',
        snippet: 'Example Ventures exact hit',
      },
    ],
    [
      {
        slug: 'companies/sample-investment',
        snippet: 'semantic-only near miss',
        semantic_score: 0.9,
      },
    ],
    10,
  );

  assert.equal(fused[0].slug, 'companies/professional-expertise-trading-company');
});

test('migrate copies a brain-style source tree into a separate brain home', async () => {
  const fixture = await createFixture('bigbrain-migrate-');
  const sourceDir = path.join(fixture.rootDir, 'source-brain');
  try {
    await fs.mkdir(path.join(sourceDir, 'companies'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'companies/acme.md'), `---
title: Acme
---
# Acme

Important company.
---
2026-05-18 | Added.
`, 'utf8');
    await fs.mkdir(path.join(sourceDir, 'inbox'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'inbox/legacy-note.md'), `---
title: Legacy Note
---
# Legacy Note

Historical unresolved capture.
`, 'utf8');

    const config = await loadConfig({ configPath: fixture.configPath });
    assert.equal(config.schemaDirs.includes('inbox'), false);
    const report = await migrateBrain({ sourceDir, config });
    assert.equal(report.copied_files.includes('companies/acme.md'), true);
    assert.equal(report.copied_files.includes('inbox/legacy-note.md'), true);
    await fs.stat(path.join(fixture.brainHome, 'companies/acme.md'));
    await fs.stat(path.join(fixture.brainHome, 'inbox/legacy-note.md'));
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('schema and filing guidance stay inspectable', async () => {
  const fixture = await createFixture('bigbrain-schema-filing-');
  const markdown = renderSchemaMarkdown();
  const recommendation = recommendFolderForInput('board meeting prep for Acme');
  try {
    assert.match(markdown, /Directory Structure/);
    assert.match(markdown, /One concise opening compiled-truth paragraph/);
    assert.match(markdown, /Write timeline text as a concise, subject-first summary/);
    assert.doesNotMatch(markdown, /Meeting Page Shape/);
    assert.match(markdown, /Deal Page Shape/);
    assert.match(markdown, /deal_involvement.*public_unrelated.*network_observed.*network_actionable.*active/s);
    assert.match(markdown, /actual deal that needs its own evolving current state/);
    assert.match(markdown, /Keep preparation on the relevant `meetings\//);
    assert.match(markdown, /Task Page Shape/);
    assert.match(markdown, /status.*open.*in_progress.*waiting.*done.*archived/s);
    assert.match(markdown, /readiness.*underspecified.*ready/s);
    assert.match(markdown, /execution_mode.*agent.*user.*interactive/s);
    assert.match(markdown, /Status and readiness are independent/);
    assert.match(markdown, /What Counts as Completed/);
    assert.match(markdown, /No successor task needed/);
    assert.match(markdown, /Do not use `ops\/tasks\.md`/);
    assert.match(markdown, /Use `tasks\/` for actionable work by default/);
    assert.equal(recommendation.folder, 'meetings');
    assert.equal(recommendFolderForInput('follow up task for the launch owner').folder, 'tasks');
    assert.equal(recommendFolderForInput('Acme LLC relationship note').folder, 'organizations');
    assert.equal(recommendFolderForInput('raw PDF snapshot with unclear owner').folder, 'writing');
    assert.equal(recommendFolderForInput('unclassified note with no obvious subject').folder, 'ideas');

    const config = await loadConfig({ configPath: fixture.configPath });
    const filingRules = await filingRulesForBrain({ config });
    assert.match(filingRules.markdown, /Task Page Schema/);
    assert.match(filingRules.markdown, /Deal Page Schema/);
    assert.match(filingRules.markdown, /## Timeline Writing/);
    assert.match(filingRules.timeline_guidance.join('\n'), /concise, subject-first summary/);
    assert.match(filingRules.timeline_guidance.join('\n'), /do not lead with the current user's name/);
    assert.match(filingRules.markdown, /Pattern: `tasks\/<task-slug>\.md`/);
    assert.match(filingRules.markdown, /does not need to match or mirror the full task title/);
    assert.deepEqual(filingRules.task_schema.frontmatter.status, ['open', 'in_progress', 'waiting', 'done', 'archived']);
    assert.deepEqual(filingRules.task_schema.frontmatter.readiness, ['underspecified', 'ready']);
    assert.deepEqual(filingRules.task_schema.frontmatter.execution_mode, ['agent', 'user', 'interactive']);
    assert.deepEqual(filingRules.task_schema.frontmatter.priority, ['p0', 'p1', 'p2', 'p3']);
    assert.deepEqual(filingRules.deal_schema.frontmatter.deal_involvement, ['public_unrelated', 'network_observed', 'network_actionable', 'active']);
    assert.match(filingRules.collections.find((collection) => collection.name === 'deals').purpose, /One canonical page per distinct transaction/);
    assert.match(filingRules.deal_schema.guidance.join('\n'), /meeting prep, meeting summaries, and transcripts/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /readiness: underspecified/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /human-readable identifier/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /status to in_progress/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /Status and readiness are independent/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /execution_mode: interactive/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /Anti-Patterns/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /Next task: tasks\/<slug>/);
    assert.match(filingRules.task_schema.guidance.join('\n'), /Do not use ops\/tasks\.md/);
    assert.match(filingRules.filing_principles.join('\n'), /Use tasks\/ for assignable work by default/);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('check-update source fallback preserves filing rules and routes packaged installs to the client', async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const [skill, automation] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'skills/bigbrain-check-update/SKILL.md'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'automations/bigbrain-check-update/automation.toml'), 'utf8'),
  ]);

  assert.match(skill, /## Filing-Rule Update Policy/);
  assert.match(skill, /Replace old default wording only when the file still matches that default/);
  assert.match(skill, /Merge new bullets, sections, values, examples, or timeline rules/);
  assert.match(skill, /Keep the user's rule when a new default conflicts/);
  assert.match(skill, /packaged desktop installations to the in-app updater/i);
  assert.match(automation, /^status = "PAUSED"$/m);
  assert.match(automation, /source-managed BigBrain checkout/);
});

async function createFixture(prefix) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const pointerPath = path.join(rootDir, 'pointer');
  const stateRoot = path.join(rootDir, 'state-root');
  const brainHome = path.join(rootDir, 'brain-home');
  const init = await initializeBrainHome(brainHome, { env: { ...process.env, BIGBRAIN_POINTER_PATH: pointerPath, BIGBRAIN_STATE_ROOT: stateRoot } });
  return { rootDir, brainHome, configPath: init.configPath, statePath: init.statePath };
}

async function writeMarkdown(brainHome, relativePath, content) {
  const fullPath = path.join(brainHome, relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
}

async function writeAllDefaultFilingRules(brainHome) {
  await writeMarkdown(brainHome, 'FILING.md', '# Brain Filing\n\nShared filing rules.\n');
  const entries = await fs.readdir(brainHome, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    await writeMarkdown(brainHome, `${entry.name}/FILING.md`, `# ${entry.name} Filing\n\nRules for ${entry.name}.\n`);
  }
}

async function writeAutomationToml(automationRoot, id, content) {
  const fullPath = path.join(automationRoot, id, 'automation.toml');
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
}

async function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      ...options,
      env: { ...process.env, ...(options.env || {}) },
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('exit', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

async function waitForStdoutLine(child, chunks, pattern) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}. Stdout: ${Buffer.concat(chunks).toString('utf8')}`));
    }, 10_000);
    const onData = () => {
      const line = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).find((candidate) => pattern.test(candidate));
      if (line) {
        cleanup();
        resolve(line);
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Process exited before ${pattern} with code ${code}. Stdout: ${Buffer.concat(chunks).toString('utf8')}`));
    };
    function cleanup() {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    }
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    onData();
  });
}

test('context reserves evidence across sources and skips missing or oversized results', () => {
  const passage = { kind: 'section', key: 'section:sample', text: 'Terms\n\nRenewal in November.' };
  const results = [
    { slug: 'long', retrieval_content: '詳細'.repeat(140), getPassage: () => passage },
    { slug: 'missing', retrieval_content: '', embedding_text: 'preview must not leak' },
    { slug: 'oversized', retrieval_content: '🙂'.repeat(400) },
    { slug: 'small', retrieval_content: '保険'.repeat(120) },
  ];
  const packed = buildRankedRetrievalContext(results, { maxBytes: 1200 });
  assert.deepEqual(packed.included_pages, ['long', 'small']);
  assert.deepEqual(packed.omitted_pages, [
    { slug: 'missing', reason: 'missing_indexed_content' },
    { slug: 'oversized', reason: 'over_budget' },
  ]);
  assert.match(packed.context, /Passage only \(section\)/);
  assert.match(packed.context, /Renewal in November/);
  assert.match(packed.context, /保険/);
  assert.doesNotMatch(packed.context, /詳細|🙂|preview/);
  assert.equal(packed.used_bytes, Buffer.byteLength(packed.context));
  assert.ok(packed.used_bytes <= packed.max_bytes);

  const expanded = buildRankedRetrievalContext(results.slice(0, 3), { maxBytes: 1200 });
  assert.match(expanded.context, /詳細/);
  assert.deepEqual(expanded.passages, []);
});

test('semantic and keyword search return verifiable passages from oversized indexed pages', async t => {
  const fixture = await createFixture('bigbrain-evidence-passages-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  const markdown = '---\ntitle: Agreement\npriority: p1\n---\n# Agreement\n## Background\n' +
    'Unrelated details. '.repeat(4000) + '\n## Renewal\nCobalt renews in November.\n---\n## Timeline\n- 2026-03-21: Terms confirmed.\n';
  await writeMarkdown(fixture.brainHome, 'deals/agreement.md', markdown);
  const config = await loadConfig({ configPath: fixture.configPath });
  config.searchContextMaxBytes = 600;
  await syncBrain({ config, apiKey: 'mock-key', embedder: async texts =>
    texts.map(text => text.includes('Terms confirmed.') ? [1, 0] : [0, 1]) });
  const db = await openDatabase(config);
  t.after(() => db.close());
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }),
  }));
  const { readPassage } = await import('../../src/bigbrain/embedding-index.js');
  for (const [apiKey, query, kind, target] of [
    ['mock-key', 'when was the contract signed', 'timeline_entry', /Terms confirmed/],
    [null, 'Cobalt', 'section', /Cobalt renews in November/],
  ]) {
    const result = await searchBrain({ db, config, query, apiKey });
    const { context, passages, included_pages, omitted_pages } = result.retrieval_context;
    assert.deepEqual(included_pages, ['deals/agreement']);
    assert.deepEqual(omitted_pages, []);
    assert.equal(passages.length, 1);
    const [entry] = passages;
    assert.equal(entry.kind, kind);
    assert.equal(entry.revision, result.fused[0].revision);
    assert.equal(entry.page_id, result.fused[0].page_id);
    const read = readPassage({ ...entry, markdown }, entry.passage_key, entry.revision);
    assert.ok(context.includes(read.text));
    assert.match(context, target);
    assert.doesNotMatch(context, /Unrelated details|priority: p1/);
    assert.ok(Buffer.byteLength(context) <= config.searchContextMaxBytes);
  }
});

test('empty offline searches broaden to two terms with an evidence warning, while exact results stay strict', async t => {
  const fixture = await createFixture('bigbrain-partial-keywords-');
  t.after(() => fs.rm(fixture.rootDir, { recursive: true, force: true }));
  await writeMarkdown(fixture.brainHome, 'projects/north.md', '# North\nCobalt bicycle workshop');
  await writeMarkdown(fixture.brainHome, 'projects/south.md', '# South\nCobalt studio');
  const config = await loadConfig({ configPath: fixture.configPath });
  await syncBrain({ config, apiKey: null });
  const db = await openDatabase(config);
  t.after(() => db.close());
  const search = query => searchBrain({ db, config, apiKey: null, query });
  const partial = await search('Where is the cobalt bicycle repair?');
  assert.deepEqual(partial.lexical.map(r => r.slug), ['projects/north']);
  assert.match(partial.warnings.join(' '), /Partial matches/);
  assert.match(partial.retrieval_context.context, /Cobalt bicycle workshop/);
  const strict = await search('cobalt bicycle workshop');
  assert.doesNotMatch(strict.warnings.join(' '), /Partial matches/);
  assert.equal((await search('cobalt telescope')).lexical.length, 0);
  assert.equal((await search('cobalt telescope nebula')).lexical.length, 0);
});
