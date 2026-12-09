import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openSubstackLedger } from '../../src/bigbrain/substack-ledger.js';
import { callRssLedger } from '../../src/bigbrain/rss-mcp.js';
import { callSubstackLedger } from '../../src/bigbrain/substack-mcp.js';
import { openRssLedger } from '../../src/bigbrain/rss-ledger.js';
import { repairVerificationPaths, verificationPathRepairInput } from '../../src/bigbrain/verification-path-repair.js';

function fixture({ generic = false, outcome = 'source_partial' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-relocate-')));
  const git = args => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git(['init', '-q']); git(['config', 'user.email', 'test@example.test']); git(['config', 'user.name', 'Test']);
  const url = generic ? 'https://example.test/article?post=1' : 'https://publisher.substack.com/p/one';
  const oldRawPath = 'concepts/.raw/source.json', newRawPath = 'articles/.raw/source.json';
  const oldSide = oldRawPath.replace('.json', '.md'), newSide = newRawPath.replace('.json', '.md');
  const write = (p, content) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), content); };
  const side = raw => `---\ntitle: Source\npost_key: "${url}"\nraw_file: ${raw}\n---\n# Source\n`;
  write(oldRawPath, '{"source":"complete original bytes"}'); write(oldSide, side(oldRawPath));
  git(['add', '.']); git(['commit', '-qm', 'Retain original']); const commit = git(['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(root, 'articles/.raw'), { recursive: true }); fs.renameSync(path.join(root, oldRawPath), path.join(root, newRawPath)); fs.unlinkSync(path.join(root, oldSide)); write(newSide, side(newRawPath));
  const ledger = (generic ? openRssLedger : openSubstackLedger)({ ledgerPath: path.join(root, 'ledger.sqlite'), now: () => new Date('2026-12-09T01:00:00Z') });
  if (generic) { ledger.feedUpsert({ feedId: 'feed', feedUrl: 'https://example.test/feed', title: 'Feed' }); ledger.discover({ feedId: 'feed', url, publishedAt: '2026-09-01T00:00:00Z', title: 'Source', channel: 'rss' }); }
  else { ledger.publicationUpsert({ publicationUrl: 'https://publisher.substack.com', feedUrl: 'https://publisher.substack.com/feed', title: 'Publisher' }); ledger.discover({ publicationUrl: 'https://publisher.substack.com', url, publishedAt: '2026-09-01T00:00:00Z', title: 'Source', channel: 'rss' }); }
  const claim = ledger.claim({ url, owner: 'test' });
  ledger.complete({ url, leaseToken: claim.leaseToken, outcome, reason: 'Original capture boundary', verification: { readBack: true, verifiedAt: '2026-12-08T00:00:00Z', brainId: 'brain-one', paths: [oldRawPath, oldSide], evidence: 'Original source verification' } });
  const before = ledger.post(url);
  return { root, git, ledger, before, url, write, side, newSide, oldSide, config: { brainDir: root, brainId: 'brain-one' }, input: { url, expectedUpdatedAt: before.updated_at, expectedPaths: before.verification.paths, oldRawPath, newRawPath, historicalCommit: commit }, close() { ledger.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
for (const generic of [false, true]) test(`proof-based relocation preserves terminal capture and history (${generic ? 'RSS' : 'Substack'})`, () => {
  const f = fixture({ generic });
  try {
    const previous = process.env.BIGBRAIN_SUBSTACK_LEDGER_PATH;
    let result;
    try {
      process.env.BIGBRAIN_SUBSTACK_LEDGER_PATH = path.join(f.root, 'ledger.sqlite');
      result = (generic ? callRssLedger : callSubstackLedger)(f.config, { operation: 'repair-verification-paths', input: f.input });
    } finally {
      if (previous === undefined) delete process.env.BIGBRAIN_SUBSTACK_LEDGER_PATH;
      else process.env.BIGBRAIN_SUBSTACK_LEDGER_PATH = previous;
    }
    const after = result.post;
    assert.deepEqual({ ...after, verification: f.before.verification, updated_at: f.before.updated_at }, f.before);
    assert.deepEqual(after.verification, { ...f.before.verification, paths: [f.input.newRawPath, f.newSide] });
    assert.equal(after.outcome, 'source_partial');
    const ev = f.ledger.db.prepare("SELECT details FROM events WHERE operation='repair-verification-paths'").get();
    assert.deepEqual(JSON.parse(ev.details).previousVerification, f.before.verification);
    assert.throws(() => repairVerificationPaths(f.config, f.ledger, f.input), /Stale/);
  } finally { f.close(); }
});

const negatives = {
  'stale paths': f => { f.input.expectedPaths = ['other.md']; },
  'stale timestamp': f => { f.input.expectedUpdatedAt = '2020-01-01T00:00:00.000Z'; },
  'wrong Brain': f => { f.config.brainId = 'other'; },
  'missing proof': f => { delete f.input.historicalCommit; },
  'missing history': f => { f.input.historicalCommit = '0'.repeat(40); },
  'changed raw bytes': f => f.write(f.input.newRawPath, '{}'),
  'wrong source identity': f => f.write(f.newSide, f.side(f.input.newRawPath).replace('/p/one', '/p/other')),
  'wrong raw binding': f => f.write(f.newSide, f.side('wrong.json')),
  'status promotion': f => { f.input.outcome = 'source_and_update'; },
  'path traversal': f => { f.input.newRawPath = '../source.json'; },
  'duplicate target': f => { f.input.newRawPath = f.input.oldRawPath; },
  'missing current artifact': f => fs.unlinkSync(path.join(f.root, f.input.newRawPath)),
  'symlink artifact': f => { const p = path.join(f.root, f.input.newRawPath); fs.renameSync(p, p + '.real'); fs.symlinkSync(p + '.real', p); },
  'symlink ancestor': f => { const p = path.join(f.root, 'articles'); fs.renameSync(p, p + '-real'); fs.symlinkSync(p + '-real', p); },
  'unavailable Git history': f => fs.rmSync(path.join(f.root, '.git'), { recursive: true }),
  'active lease': f => f.ledger.db.prepare('UPDATE posts SET lease_owner=? WHERE url=?').run('active', f.url),
};
for (const state of ['pending', 'processing', 'needs_review', 'ignored']) negatives[`state ${state}`] = f => f.ledger.db.prepare('UPDATE posts SET outcome=? WHERE url=?').run(state, f.url);
for (const [name, alter] of Object.entries(negatives)) test(`relocation rejects ${name} without changing state`, () => {
  const f = fixture();
  try {
    alter(f);
    const before = f.ledger.post(f.url);
    const events = f.ledger.db.prepare('SELECT count(*) n FROM events').get().n;
    assert.throws(() => repairVerificationPaths(f.config, f.ledger, f.input));
    assert.deepEqual(f.ledger.post(f.url), before);
    assert.equal(f.ledger.db.prepare('SELECT count(*) n FROM events').get().n, events);
  } finally { f.close(); }
});

test('strict repair input cannot choose ledger or filesystem root', () => {
  assert.equal(verificationPathRepairInput.safeParse({ ledgerPath: '/tmp/arbitrary' }).success, false);
});


test('generic RSS identity cannot collapse query parameters', () => {
  const f = fixture({ generic: true });
  try {
    f.write(f.newSide, f.side(f.input.newRawPath).replace('post=1', 'post=2'));
    assert.throws(() => repairVerificationPaths(f.config, f.ledger, f.input), /identity mismatch/);
    assert.deepEqual(f.ledger.post(f.url), f.before);
  } finally { f.close(); }
});

test('generic CLI does not expose proof-based repair', () => {
  const source = fs.readFileSync(new URL('../../src/bigbrain/substack-ledger.js', import.meta.url), 'utf8');
  const operations = source.match(/const OPERATIONS = (.*);/)[1];
  assert.equal(operations.includes('repair-verification-paths'), false);
});
