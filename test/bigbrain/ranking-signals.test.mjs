import test from 'node:test';
import assert from 'node:assert/strict';
import { requestedCollection } from '../../src/bigbrain/ranking-signals.js';
import { applyRankingExperimentPolicy, RANKING_EXPERIMENT_POLICIES } from '../../src/bigbrain/search.js';

test('answer type follows the question, not the subjects of the question', () => {
  for (const [query, type] of [
    ['Which meeting covered the deal?', 'meetings'],
    ['Which project involved the company?', 'projects'],
    ['Show me the open tasks for this project', 'tasks'],
    ['What are the current deals?', 'deals'],
    ['What is the project status?', null],
    ['Tell me about the company', null],
    ['Find action photography', null],
  ]) assert.equal(requestedCollection(query), type);
});

test('page kind is a soft preference and explicit raw evidence is protected', () => {
  const row = type => ({ slug: type + '/sample', type, score: 1, boosts: [] });
  const run = (query, rows) => {
    applyRankingExperimentPolicy(rows, { query, profile: RANKING_EXPERIMENT_POLICIES.contextual });
    return rows.map(r => r.score);
  };
  assert.deepEqual(run('Which meeting covered the project?', [row('meetings'), row('projects')]), [1.5, 1]);
  assert.deepEqual(run('Which meeting transcript?', [row('meetings'), row('projects')]), [1, 1]);
  const weak = { ...row('people'), lexicalHits: 1, semantic_score: 0.3 };
  const exact = { ...weak, boosts: [{ type: 'exact_match' }] };
  const scores = run('background', [{ ...row('people'), semantic_score: 0.8 }, weak, exact]);
  assert.ok(scores[1] < scores[0]);
  assert.equal(scores[2], scores[0]);
});
