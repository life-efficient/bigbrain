import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runRetrievalEval, scoreRetrievalEvalCase, summarizeRetrievalEvalResults, validateRetrievalEvalCases,
} from '../../src/bigbrain/eval-retrieval.js';
import { DEFAULT_RANKING_POLICY } from '../../src/bigbrain/search.js';

const expected = 'projects/garden';
const support = 'meetings/review';
const labels = {
  query: 'garden', expected_slug: expected,
  required_evidence: ['decision confirmed'], forbidden_evidence: ['cancelled'],
  supporting_slugs: [support], required_source_groups: [[support]],
};
function score(retrieval_context) {
  return scoreRetrievalEvalCase({
    testCase: validateRetrievalEvalCases([labels])[0], latencyMs: 1, redact: true,
    search: { fused: [{ slug: expected, snippet: 'decision confirmed' }, { slug: support }],
      warnings: ['private warning'], retrieval_context },
  });
}

test('evidence scoring separates ranked pages, passage delivery, support coverage and literal facts', () => {
  const context = { context: 'Decision\nconfirmed', included_pages: [expected, support] };
  const full = score(context);
  const passage = score({ ...context, passages: [{ slug: expected }] });
  const noSupport = score({ ...context, included_pages: [expected] });
  const missing = score({ ...context, context: 'Unknown.' });
  const forbidden = score({ ...context, context: 'Decision confirmed. CANCELLED.' });
  const empty = score({ context: '', included_pages: [] });
  assert.equal(passage.evidence_passed, true);
  assert.equal(noSupport.supporting_recall_at_k, 1);
  assert.equal(noSupport.context_supporting_recall, 0);
  assert.equal(noSupport.context_source_group_recall, 0);
  assert.equal(missing.evidence_missing, 1);
  assert.equal(forbidden.evidence_violations, 1);
  for (const result of [missing, forbidden, noSupport, empty]) {
    assert.equal(result.hit_at_1, true);
    assert.equal(result.passed, false);
  }
  const summary = summarizeRetrievalEvalResults([full, passage, noSupport, missing, forbidden, empty, score()]);
  assert.equal(summary.context_case_count, 6);
  assert.equal(summary.context_full_count, 4);
  assert.equal(summary.context_passage_count, 1);
  assert.equal(summary.context_expected_rate, 5 / 6);
  assert.equal(summary.context_empty_rate, 1 / 6);
  assert.equal(summary.evidence_pass_rate, 2 / 6);
  assert.doesNotMatch(JSON.stringify(forbidden), /private warning|confirmed|cancelled|garden/i);
});

test('rank-only replay rows leave context rates unavailable and evidence labels reject contradictions', () => {
  const summary = summarizeRetrievalEvalResults([score()]);
  assert.equal(summary.context_expected_rate, null);
  assert.equal(summary.context_empty_rate, null);
  assert.equal(summary.evidence_pass_rate, null);
  assert.throws(() => validateRetrievalEvalCases([{ ...labels, forbidden_evidence: ['CONFIRMED'] }]), /forbidden/);
  assert.throws(() => validateRetrievalEvalCases([{ ...labels, required_evidence: 'text' }]), /array/);
});

test('an explicit missing fact fails the evaluation despite a correct top result', async () => {
  const report = await runRetrievalEval({
    pages: [{ path: expected + '.md', markdown: '# Garden\nPending review.' }],
    cases: [{ query: 'Garden', expected_slug: expected, required_evidence: ['decision confirmed'] }],
    redact: true,
  });
  assert.equal(report.ranking_policy, DEFAULT_RANKING_POLICY);
  assert.equal(report.metrics.expected_hit_at_1, 1);
  assert.equal(report.metrics.evidence_pass_rate, 0);
  assert.equal(report.gates.passed, false);
  assert.doesNotMatch(JSON.stringify(report), /confirmed|pending review|garden/i);
});

test('latency reporting includes the tail and leaves unrecorded times unscored', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...score(), latency_ms: i + 1 }));
  const report = summarizeRetrievalEvalResults([...rows, { ...score(), latency_ms: null }]);
  assert.equal(report.latency_ms_p50, 10);
  assert.equal(report.latency_ms_p95, 19);
  assert.equal(summarizeRetrievalEvalResults([]).latency_ms_p95, null);
});
