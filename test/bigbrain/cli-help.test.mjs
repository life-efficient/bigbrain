import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const cli = new URL('../../bin/bigbrain.js', import.meta.url);

test('help at any command depth exits before configuration or mutation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-help-'));
  try {
    const brain = path.join(root, 'must-not-be-created');
    const config = path.join(root, 'invalid-config.json');
    await fs.writeFile(config, 'not valid JSON');
    for (const args of [
      ['--help'],
      ['events', '--help'],
      ['events', 'drain', '--help'],
      ['events', 'drain', '-h'],
      ['init', brain, '--help'],
      ['put', 'example', '--help'],
      ['sync', '--help'],
      ['identity', 'set-name', 'changed', '-h'],
    ]) {
      const result = spawnSync(process.execPath, [cli.pathname, ...args,
        '--brain-home', brain, '--config', config], {
        encoding: 'utf8', input: '# Must not be written', timeout: 10000,
      });
      assert.equal(result.error, undefined, args.join(' '));
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
      assert.match(result.stdout, /Usage: bigbrain <command>/);
      assert.equal(result.stderr, '');
      assert.deepEqual(await fs.readdir(root), ['invalid-config.json']);
      assert.equal(await fs.readFile(config, 'utf8'), 'not valid JSON');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
