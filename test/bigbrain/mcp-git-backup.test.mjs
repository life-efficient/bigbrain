import test from 'node:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { backupGitChanges } from '../../src/bigbrain/mcp-server.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeGit({ root, calls, firstPull = null, failFirstPull = false }) {
  let pulls = 0;
  return async (cwd, args) => {
    if (args[0] === 'rev-parse') return { stdout: `${root}\n` };
    calls.push([cwd, ...args]);
    if (args[0] === 'status') return { stdout: ' M meetings/note.md\n' };
    if (args[0] === 'pull' && ++pulls === 1) {
      await firstPull?.promise;
      if (failFirstPull) throw new Error('synthetic pull failure');
    }
    if (args[0] === 'diff' && args.includes('--quiet')) throw Object.assign(new Error('staged changes'), { code: 1 });
    if (args[0] === 'diff') return { stdout: 'meetings/note.md\n' };
    return { stdout: '' };
  };
}

test('timer and write backups serialize the entire Git operation for the same repository', async () => {
  const calls = [];
  const firstPull = deferred();
  const runGit = fakeGit({ root: '/repo', calls, firstPull });
  const first = backupGitChanges({ brainDir: '/repo' }, 'timer', { runGit });
  const second = backupGitChanges({ brainDir: '/repo/nested-brain' }, 'write', { runGit });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => call[1]), ['log', 'status', 'pull']);
  firstPull.resolve();
  assert.deepEqual(await Promise.all([first, second]), [
    { committed: true, pushed: true }, { committed: true, pushed: true },
  ]);
  assert.deepEqual(calls.map((call) => call[1]), [
    'log', 'status', 'pull', 'add', 'diff', 'commit', 'push',
    'log', 'status', 'pull', 'add', 'diff', 'commit', 'push',
  ]);
  assert.equal(calls[5][3], 'timer');
  assert.equal(calls[12][3], 'write');
});

test('a failed backup releases the repository queue without losing the next attempt', async () => {
  const calls = [];
  const runGit = fakeGit({ root: '/failed-repo', calls, failFirstPull: true });
  const first = backupGitChanges({ brainDir: '/failed-repo' }, 'first', { runGit });
  const second = backupGitChanges({ brainDir: '/failed-repo' }, 'retry', { runGit });
  await assert.rejects(first, /synthetic pull failure/);
  assert.deepEqual(await second, { committed: true, pushed: true });
  assert.deepEqual(calls.map((call) => call[1]), [
    'log', 'status', 'pull', 'log', 'status', 'pull', 'add', 'diff', 'commit', 'push',
  ]);
});

test('a blocked repository does not stall backups of another repository', async () => {
  const firstPull = deferred();
  const first = backupGitChanges({ brainDir: '/blocked-repo' }, 'blocked', {
    runGit: fakeGit({ root: '/blocked-repo', calls: [], firstPull }),
  });
  try {
    const other = await backupGitChanges({ brainDir: '/independent-repo' }, 'independent', {
      runGit: fakeGit({ root: '/independent-repo', calls: [] }),
    });
    assert.deepEqual(other, { committed: true, pushed: true });
  } finally {
    firstPull.resolve();
    await first;
  }
});

test('clean retry pushes only the failed backup and preserves unrelated staged files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-backup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'work');
  const remote = path.join(root, 'remote.git');
  const brainDir = path.join(repo, 'brain');
  const runGit = (cwd, args) => promisify(execFile)('git', args, {
    cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
  });
  const cmd = (...args) => runGit(repo, args);
  await fs.mkdir(brainDir, { recursive: true });
  await cmd('init', '--bare', remote);
  await cmd('init', '-b', 'main');
  await cmd('config', 'user.name', 'Test');
  await cmd('config', 'user.email', 'test@example.org');
  await cmd('commit', '--allow-empty', '-m', 'Initial commit');
  await cmd('remote', 'add', 'origin', remote);
  await cmd('push', '-u', 'origin', 'main');
  await fs.writeFile(path.join(repo, 'other.md'), 'Unrelated');
  await cmd('add', 'other.md');
  await fs.writeFile(path.join(brainDir, 'note.md'), 'Example');
  const config = { brainDir, brainId: 'test' };
  await assert.rejects(backupGitChanges(config, 'First backup', {
    runGit: (cwd, args) => {
      if (args[0] === 'push') throw new Error('Offline');
      return runGit(cwd, args);
    },
  }), /Offline/);
  assert.equal((await cmd('diff', '--cached', '--name-only')).stdout.trim(), 'other.md');
  assert.deepEqual(await backupGitChanges(config, 'Retry', { runGit }), { committed: false, pushed: true });
  assert.deepEqual(await backupGitChanges(config, 'Retry', { runGit }), { committed: false, pushed: false });
  assert.equal((await cmd('ls-tree', '-r', '--name-only', 'origin/main')).stdout.trim(), 'brain/note.md');
  await cmd('commit', '-m', 'Unrelated');
  await assert.rejects(backupGitChanges(config, 'Retry', { runGit }), /other unpushed/);
});
