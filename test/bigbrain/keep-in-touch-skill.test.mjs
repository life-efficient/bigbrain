import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Keep in Touch skill owns the review protocol and visible report contract', async () => {
  const skill = await fs.readFile(new URL('../../skills/bigbrain-keep-in-touch/SKILL.md', import.meta.url), 'utf8');
  const agent = await fs.readFile(new URL('../../skills/bigbrain-keep-in-touch/agents/openai.yaml', import.meta.url), 'utf8');
  const cases = await fs.readFile(new URL('../../skills/bigbrain-keep-in-touch/tests/cases.md', import.meta.url), 'utf8');
  const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');

  assert.match(skill, /^---\nname: bigbrain-keep-in-touch\ndescription: .+\n---/);
  for (const heading of ['Contract Checklist', 'Workflow', 'Anti-Patterns', 'Output']) {
    assert.match(skill, new RegExp(`^## ${heading}$`, 'm'));
  }
  const steps = [...skill.matchAll(/^\d+\. [^\n]+:\n([\s\S]*?)(?=^\d+\. |^## )/gm)];
  assert.equal(steps.length, 5);
  assert.match(steps[1][0], /Reconcile candidate evidence/);
  assert.match(steps[2][0], /Record a frozen daily batch before contact mutations/);
  assert.match(steps[3][0], /Apply and verify confirmed contact corrections/);
  assert.match(steps[4][0], /Refresh and report the reconciled queue/);
  for (const [, body] of steps) assert.match(body, /Anti-patterns:/);
  for (const phrase of [
    'overlays/keep-in-touch/review', 'overlays/keep-in-touch/list_due',
    'record_review', 'set_frequency', 'log_contact',
    'exactly one outcome per frozen daily candidate',
    'default seven-day addition frequency', '3, 7, 14, 30, or 60 days',
    'at most 20 by default, oldest-first', 'limit: 20', 'cursor result',
    'concise prose report', 'Do not add reminder fields',
    'Never send or queue a message', 'unsent drafts', 'unresolved coverage',
  ]) assert.match(skill, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(agent, /\$bigbrain-keep-in-touch/);
  assert.match(cases, /research-only/);
  assert.match(cases, /needs_review/);
  assert.match(resolver, /bigbrain-keep-in-touch\/SKILL\.md/);
  assert.doesNotMatch(skill, /—/);
  assert.doesNotMatch(agent, /—/);
  assert.doesNotMatch(cases, /—/);
});
