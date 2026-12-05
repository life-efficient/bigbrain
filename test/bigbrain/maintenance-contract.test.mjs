import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'js-yaml';

const root = new URL('../../', import.meta.url);
const read = (relative) => fs.readFile(new URL(relative, root), 'utf8');

test('maintenance is installed as a complete referenced workflow with bounded continuation', async () => {
  const skill = await read('skills/bigbrain-maintain/SKILL.md');
  const match = skill.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match);
  const meta = yaml.load(match[1]);
  assert.deepEqual(Object.keys(meta).sort(), ['description', 'name']);
  assert.equal(meta.name, 'bigbrain-maintain');
  assert.ok(meta.description.length <= 1024);
  for (const heading of ['Contract Checklist', 'Workflow', 'Anti-Patterns', 'Output']) {
    assert.ok(skill.includes(`## ${heading}`));
  }
  const steps = [...skill.matchAll(/^\d+\. .*:\n([\s\S]*?)(?=^\d+\. |^## )/gm)];
  assert.equal(steps.length, 5);
  for (const [, content] of steps) assert.match(content, /Anti-patterns:/);
  for (const [, target] of skill.matchAll(/\]\(([^)]+\.md)\)/g)) {
    const resource = path.posix.join('skills/bigbrain-maintain', target);
    assert.ok((await read(resource)).trim().length > 0, resource);
  }
  assert.match(skill, /--brain-home <verified-brain-home>/);
  assert.match(skill, /Continue with the next independently safe batch/);
  assert.match(skill, /Stop the affected repair class on any failed verification/);
  assert.match(skill, /stage only the exact intentional files/);
  const agent = yaml.load(await read('skills/bigbrain-maintain/agents/openai.yaml'));
  assert.match(agent.interface.default_prompt, /\$bigbrain-maintain/);
});

test('maintenance repair guide protects evidence while addressing recurring drift', async () => {
  const rules = await read('skills/bigbrain-maintain/references/repair-rules.md');
  for (const requirement of [
    'zero incoming links, zero outgoing links, and fully disconnected pages',
    'source context and destination content establish one target',
    'Do not distort valid Markdown',
    'actual page usage and existing approved taxonomy',
    'Read the whole current briefing',
    'Do not truncate the first paragraph',
    'multiple existing pages or owning workflow code',
    'never delete it just to pass validation',
    'A per-batch bound is not a reason',
    'establishing idempotency or reading back the original write',
    'Never bulk-release quarantines',
  ]) assert.ok(rules.includes(requirement), requirement);
});

test('recurring template requests verified repair continuation without private machine paths', async () => {
  const template = await read('automations/bigbrain-nightly-maintenance/automation.toml');
  assert.match(template, /\$bigbrain-maintain/);
  assert.match(template, /--brain-home <verified-brain-home>/);
  assert.match(template, /successive batches of at most 25 pages/);
  assert.match(template, /next scheduled run resumes verified work/);
  assert.match(template, /FREQ=DAILY;BYHOUR=3;BYMINUTE=30/);
  assert.doesNotMatch(template, /\/Users\//);
});


test('missing-target guidance distinguishes restoration, supported proposals, and speculative matches', async () => {
  const rules = await read('skills/bigbrain-maintain/references/repair-rules.md');
  for (const requirement of [
    'Distinguish restoration from evidence-backed reconstruction',
    'Absence from Git history is not by itself a blocker',
    "collection's approved filing rules",
    'named parties, a defined parent deal or project purpose, and an explicit retained proposal',
    'candidate/proposed state with no arrangement unless separately evidenced',
    'Do not infer that an introduction occurred, recipient interest, consent, mandate, or commercial authority',
    'Defer a mere potential match',
  ]) assert.ok(rules.includes(requirement), requirement);
  const cases = await read('skills/bigbrain-maintain/tests/cases.md');
  for (const scenario of [
    'approved filing permits proposals',
    'no retained proposal connects them',
    'verified retained original with a dated completed introduction',
    'reaction whose timestamp is unknown',
  ]) assert.ok(cases.includes(scenario), scenario);
});


test('required collection validators retain failure evidence without inventing repairs', async () => {
  const skill = await read('skills/bigbrain-maintain/SKILL.md');
  assert.match(skill, /Inspect current collection filing rules for required maintenance validators/);
  const rules = await read('skills/bigbrain-maintain/references/repair-rules.md');
  for (const requirement of [
    'Preserve full stdout, stderr and exit code',
    'nonzero exit is a failed check',
    'Classify exact affected paths and findings',
    'Never fill an event date from page creation or a maintenance timestamp',
    'bulk-generate boilerplate sections or tasks',
    'rerun the affected validator',
  ]) assert.ok(rules.includes(requirement), requirement);
  const cases = await read('skills/bigbrain-maintain/tests/cases.md');
  assert.match(cases, /Runtime health passes but meeting filing rules require/);
  assert.match(cases, /only a creation timestamp and a proposed call/);
  assert.match(cases, /missing or whose inspection reveals record mutations/);
});


test('recurring checkpoints survive missing scratch evidence without false unchanged claims', async () => {
  const skill = await read('skills/bigbrain-maintain/SKILL.md');
  assert.match(skill, /temporary workspace reports must not be the sole evidence/);
  const rules = await read('skills/bigbrain-maintain/references/repair-rules.md');
  for (const requirement of [
    'exact unresolved delivery IDs, listener names, errors, source status, dispositions and next actions',
    'same-basename Markdown sidecar',
    'verify both the binding and readable contents',
    'Matching aggregate counts do not establish unchanged IDs, errors or dispositions',
    'Record the new baseline and the unavailable comparison distinctly',
  ]) assert.ok(rules.includes(requirement), requirement);
  const cases = await read('skills/bigbrain-maintain/tests/cases.md');
  assert.match(cases, /prior daily workspace was deleted/);
  assert.match(cases, /saved only as a JSON file in a temporary work directory/);
});
