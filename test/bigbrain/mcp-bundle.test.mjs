import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  MCP_BUNDLE_RUNTIME_PATHS,
  createMcpBundleManifest,
} from '../../scripts/build-mcp-bundle.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const execFileAsync = promisify(execFile);

test('MCP bundle manifest identifies an independently versioned runtime', async () => {
  const packageJson = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts['mcp:bundle'], 'node ./scripts/build-mcp-bundle.mjs');
  const manifest = createMcpBundleManifest({ packageJson, repoRoot, mcpVersion: '0.25.0' });
  assert.equal(manifest.kind, 'bigbrain_mcp_bundle');
  assert.equal(manifest.mcp_version, '0.25.0');
  assert.equal(manifest.source_version, packageJson.version);
  assert.equal(manifest.entrypoint, 'bin/bigbrain.js');
  assert.equal(manifest.release_manifest.components.local_mcp, '0.25.0');
  assert.deepEqual(manifest.runtime_paths, [...MCP_BUNDLE_RUNTIME_PATHS, 'mcp-bundle.json', 'MCP-BUNDLE.md']);
});

test('MCP bundle runtime paths exist in the source checkout', async () => {
  await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts', 'build-dashboard-client.mjs')], { cwd: repoRoot });
  for (const relativePath of MCP_BUNDLE_RUNTIME_PATHS) {
    await assert.doesNotReject(() => fs.stat(path.join(repoRoot, relativePath)), relativePath);
  }
});

test('production dashboard is minified, map-free and within the transfer budget', async () => {
  const { dashboardBuildOptions } = await import('../../src/bigbrain/dashboard-build.js');
  const { build } = await import('esbuild');
  const options = dashboardBuildOptions(path.join(repoRoot, 'src/dashboard-client/main.jsx'), 'dashboard-client.js');
  const dev = dashboardBuildOptions('main.jsx', 'out.js', { development: true });
  assert.equal(dev.sourcemap, 'inline');
  assert.deepEqual(options.plugins, dev.plugins);
  const result = await build({ ...options, write: false });
  assert.ok(result.outputFiles[0].contents.length < 3_500_000);
  assert.equal(result.outputFiles[0].text.includes('//# sourceMappingURL=data:'), false);
});
