import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBlindSplit, claimBlindRun } from '../../src/bigbrain/eval-split.js';

const sample = (name, overrides = {}) => ({
  group_id: name, query: 'Where is ' + name, expected_slug: 'projects/' + name,
  relevant_slugs: [], acceptable_slugs: [], supporting_slugs: [], required_source_groups: [], ...overrides,
});

test('blind evaluation rejects query, entity group and supporting-source leakage', () => {
  const known = [sample('north')];
  assert.doesNotThrow(() => validateBlindSplit(known, [sample('south')]));
  for (const edit of [{ group_id: 'NORTH' }, { query: 'Where IS north?' }, { expected_slug: 'projects/north' },
    { supporting_slugs: ['projects/north'] }, { required_source_groups: [['projects/north']] }, { group_id: '' }]) {
    assert.throws(() => validateBlindSplit(known, [sample('south', edit)]));
  }
  assert.throws(() => validateBlindSplit(known, [sample('south'), sample('east', { group_id: 'south' })]));
});

test('a frozen evaluation can only be claimed once, even concurrently', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'split-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const claim = () => claimBlindRun(join(dir, 'receipt'), 'hash', {});
  const results = await Promise.allSettled([claim(), claim()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.reason).reason.code, 'EEXIST');
});
