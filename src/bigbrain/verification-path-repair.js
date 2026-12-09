import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { parseMarkdownPage } from './markdown.js';

const relativePath = z.string().min(1).max(4096).refine(value =>
  !path.isAbsolute(value) && !value.includes('\\') && !value.split('/').some(part => ['..', '.', ''].includes(part))
  && !/^[a-z][a-z0-9+.-]*:/i.test(value), 'Expected a relative Brain path');
export const verificationPathRepairInput = z.strictObject({
  url: z.string().url(),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  expectedPaths: z.array(relativePath).min(1).max(1000),
  oldRawPath: relativePath,
  newRawPath: relativePath,
  historicalCommit: z.string().regex(/^[a-f0-9]{40}$/),
});
const retained = new Set(['source_only', 'source_partial', 'source_and_update', 'verified_noop']);
const maxBytes = 16 * 1024 * 1024;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sidecar = value => value.slice(0, -path.extname(value).length) + '.md';

// Only the owning MCP calls this helper. No generic CLI dispatch or caller-supplied
// filesystem/ledger handle is exposed by the tool schema.
export function repairVerificationPaths(config, ledger, args) {
  const input = verificationPathRepairInput.parse(args);
  const root = fs.realpathSync(config.brainDir);
  const git = argv => execFileSync('git', argv, { cwd: root, maxBuffer: maxBytes, timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (fs.realpathSync(git(['rev-parse', '--show-toplevel']).toString().trim()) !== root) throw new Error('Brain must be its own Git root for relocation proof.');
  if (git(['cat-file', '-t', input.historicalCommit]).toString().trim() !== 'commit') throw new Error('Historical proof must name a commit.');
  git(['merge-base', '--is-ancestor', input.historicalCommit, 'HEAD']);
  const readCurrent = relative => {
    const absolute = path.join(root, relative);
    if (fs.realpathSync(absolute) !== absolute) throw new Error('Symlink paths are not allowed for relocation proof.');
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Relocation proof requires a bounded regular file.');
    return fs.readFileSync(absolute);
  };
  const historical = relative => {
    const entry = git(['ls-tree', input.historicalCommit, '--', relative]).toString();
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error('Historical proof must be a regular Git blob.');
    return git(['cat-file', 'blob', `${input.historicalCommit}:${relative}`]);
  };
  return ledger.transaction(() => {
    const post = ledger.post(input.url);
    const verification = post.verification;
    if (!retained.has(post.outcome) || post.lease_owner || post.lease_token || post.lease_expires_at) throw new Error('Only unleased retained terminal sources can repair verification paths.');
    if (!config.brainId || verification?.brainId !== config.brainId || verification.readBack !== true || !Number.isFinite(Date.parse(verification.verifiedAt || '')) || !verification.evidence?.trim()) throw new Error('Verified owning Brain required.');
    if (post.updated_at !== input.expectedUpdatedAt || JSON.stringify(verification.paths) !== JSON.stringify(input.expectedPaths)) throw new Error('Stale verification path expectation.');
    const oldPair = [input.oldRawPath, sidecar(input.oldRawPath)];
    const newPair = [input.newRawPath, sidecar(input.newRawPath)];
    if (!path.extname(input.oldRawPath) || path.extname(input.oldRawPath) !== path.extname(input.newRawPath)
      || new Set([...oldPair, ...newPair]).size !== 4 || new Set(verification.paths).size !== verification.paths.length
      || oldPair.some(p => !verification.paths.includes(p)) || newPair.some(p => verification.paths.includes(p))) throw new Error('Expected one distinct raw artifact and sidecar relocation.');
    for (const old of oldPair) {
      try { fs.lstatSync(path.join(root, old)); throw new Error('Original relocation paths must be absent.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const paths = verification.paths.map(p => p === oldPair[0] ? newPair[0] : p === oldPair[1] ? newPair[1] : p);
    // Validate stored paths too: old verification was produced by earlier versions.
    paths.forEach(p => relativePath.parse(p));
    const bytes = new Map(paths.map(p => [p, readCurrent(p)]));
    const oldRaw = historical(oldPair[0]);
    if (!oldRaw.equals(bytes.get(newPair[0]))) throw new Error('Relocated raw bytes differ from historical source.');
    const oldPage = parseMarkdownPage(historical(oldPair[1]).toString('utf8'), oldPair[1]);
    const newPage = parseMarkdownPage(bytes.get(newPair[1]).toString('utf8'), newPair[1]);
    for (const [page, rawPath] of [[oldPage, oldPair[0]], [newPage, newPair[0]]]) {
      if (page.frontmatter.raw_file !== rawPath) throw new Error('Source sidecar raw_file binding mismatch.');
      const urls = ['post_key', 'article_url', 'transport_url'].map(k => page.frontmatter[k]).filter(Boolean);
      if (!urls.length || urls.some(url => ledger.postUrl(url) !== post.url)) throw new Error('Source sidecar identity mismatch.');
    }
    for (const [p, original] of bytes) if (!readCurrent(p).equals(original)) throw new Error('Source changed during relocation proof.');
    const repaired = { ...verification, paths };
    const now = ledger.time();
    ledger.db.prepare('UPDATE posts SET verification=?,updated_at=MAX(updated_at,?) WHERE url=?').run(JSON.stringify(repaired), now, post.url);
    ledger.event('repair-verification-paths', post.url, { oldPaths: oldPair, newPaths: newPair, historicalCommit: input.historicalCommit, rawSha256: sha(oldRaw), previousVerification: verification, repairedAt: now });
    return { repaired: true, post: ledger.post(post.url) };
  });
}
