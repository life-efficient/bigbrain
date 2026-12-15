// Paired evaluation on one read-only SQLite snapshot. Never log source text.
import { readFile, readdir, appendFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, loadUserEnv } from '../src/bigbrain/config.js';
import { openDatabase } from '../src/bigbrain/db.js';
import { embedTexts } from '../src/bigbrain/openai.js';
import { searchBrain } from '../src/bigbrain/search.js';
import { validateRetrievalEvalCases, scoreRetrievalEvalCase, exactTwoSidedMcNemarPValue } from '../src/bigbrain/eval-retrieval.js';
import { digest, validateBlindSplit, claimBlindRun } from '../src/bigbrain/eval-split.js';

async function cases(bytes) {
  const rows = bytes.toString().split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#')).map(s => JSON.parse(s));
  return validateRetrievalEvalCases(rows).map((row, i) => ({ ...row, group_id: rows[i].group_id }));
}

const [file, hash, option] = process.argv.slice(2);
if (!['--check', '--run'].includes(option) || process.argv.length !== 5) throw Error('Specify --check or --run');
if (!file || !/^[a-f0-9]{64}$/.test(hash || '')) throw Error('Expected private JSONL path and frozen SHA-256');
const dir = dirname(resolve(file));
const receipt = join(dir, 'consumed-' + hash + '.jsonl');
if ((await readdir(dir)).includes('consumed-' + hash + '.jsonl')) throw Error('This split has already been used');
const bytes = await readFile(file);
if (digest(bytes) !== hash) throw Error('Frozen file changed');
const blind = await cases(bytes);
const prior = (await readdir(dir)).filter(f => /^retrieval-.*\.jsonl$/.test(f) && join(dir, f) !== resolve(file));
if (!prior.length) throw Error('No comparison splits');
const known = (await Promise.all(prior.map(async p => cases(await readFile(join(dir, p)))))).flat();
validateBlindSplit(known, blind);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('status', '--porcelain')) throw Error('Freeze the candidate in a clean checkout first');
const revision = git('rev-parse', 'HEAD');
await loadUserEnv();
const config = await loadConfig();
if (config.storageBackend !== 'sqlite' || !process.env.OPENAI_API_KEY) throw Error('Requires SQLite and embedding access');
const db = await openDatabase(config, { readOnly: true });
const policies = ['combined', 'contextual'];
const scores = [[], []];
try {
  db.raw.exec('BEGIN');
  const pages = db.raw.prepare('SELECT slug,content_hash FROM pages ORDER BY slug').all();
  const available = new Set(pages.map(p => p.slug));
  if (blind.some(c => !available.has(c.expected_slug))) throw Error('Blind target missing. Stop before scoring.');
  const metadata = { revision, policies, corpus: digest(JSON.stringify(pages)), model: config.openaiEmbeddingModel, cases: blind.length };
  if (option === '--check') {
    console.log('Split checks passed', metadata);
  } else {
    const vectors = [];
    for (let i = 0; i < blind.length; i += 32) {
      const batch = blind.slice(i, i + 32);
      const result = await embedTexts(batch.map(c => c.query), config.openaiEmbeddingModel, process.env.OPENAI_API_KEY);
      if (result.length !== batch.length) throw Error('Incomplete query embeddings');
      vectors.push(...result);
    }
    await claimBlindRun(receipt, hash, metadata);
    for (const [i, testCase] of blind.entries()) {
      for (const j of i % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        const search = await searchBrain({ db, config, query: testCase.query, rankingPolicy: policies[j],
          queryEmbedder: async () => [vectors[i]], mode: 'balanced', limit: 10, strictRetrieval: true });
        if (!search.semantic.length) throw Error('No semantic matches');
        scores[j].push(scoreRetrievalEvalCase({ testCase, search, latencyMs: performance.now() - start, redact: true }));
      }
    }
    const report = {};
    for (const [j, rows] of scores.entries()) {
      const count = fn => rows.filter(fn).length;
      const times = rows.slice(1).map(r => r.latency_ms).sort((a,b) => a-b);
      report[policies[j]] = {
        first: count(r => r.expected_hit_at_1), top5: count(r => r.expected_hit_at_5),
        top10: count(r => r.expected_rank != null), delivered: count(r => r.context_expected),
        labeled: count(r => r.evidence_passed != null), evidence: count(r => r.evidence_passed),
        empty: count(r => r.context_empty), median_ms: times[Math.floor(times.length / 2)],
      };
    }
    const wins = scores[1].filter((r,i) => r.expected_hit_at_1 && !scores[0][i].expected_hit_at_1).length;
    const losses = scores[0].filter((r,i) => r.expected_hit_at_1 && !scores[1][i].expected_hit_at_1).length;
    report.paired = { wins, losses, p: exactTwoSidedMcNemarPValue(wins, losses) };
    await appendFile(receipt, JSON.stringify(report) + '\n');
    console.log({ ...metadata, ...report });
  }
} finally { db.close(); }
