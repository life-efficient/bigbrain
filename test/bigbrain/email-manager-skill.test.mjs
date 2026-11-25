import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import yaml from 'js-yaml';

const root = new URL('../../skills/bigbrain-manage-email/', import.meta.url);
const read = (path) => fs.readFile(new URL(path, root), 'utf8');

test('installed email dispatcher entry point links scoped run evidence and keeps routing boundaries', async () => {
  const skill = await read('SKILL.md');
  const fm = yaml.load(skill.match(/^---\n([\s\S]*?)\n---/)[1]);
  assert.deepEqual(Object.keys(fm).sort(), ['description', 'name']);
  assert.equal(fm.name, 'bigbrain-manage-email');
  assert.ok(fm.description.length <= 1024);
  assert.match(fm.description, /scheduled or user-requested email review/);
  assert.match(fm.description, /Do not use for a single supplied email ingest/);
  for (const heading of ['Contract Checklist', 'Workflow', 'Anti-Patterns', 'Output']) {
    assert.ok(skill.includes(`## ${heading}`));
  }
  const steps = [...skill.matchAll(/^\d+\. [^\n]+:\n([\s\S]*?)(?=^\d+\. |^## )/gm)];
  assert.equal(steps.length, 6);
  for (const [, body] of steps) assert.match(body, /Anti-patterns:/);
  assert.match(skill, /references\/run-evidence\.md/);
  assert.match(skill, /Verify the connector profile/);
  assert.match(skill, /retain the existing verified mailbox/);
  assert.match(skill, /do not add accounts or change schedules or credentials/);
  assert.match(skill, /per mailbox and thread/);
  assert.match(skill, /do not advance a scan-wide boundary past the gap/);
  assert.match(skill, /Independently read the exact canonical page after the worker's final write/);
  assert.match(skill, /Gmail is read-only except/);
  assert.match(skill, /Human-authorship eligibility applies only/);
  const agent = yaml.load(await read('agents/openai.yaml'));
  assert.match(agent.interface.default_prompt, /\$bigbrain-manage-email/);
  assert.match(agent.interface.default_prompt, /existing authorized bounded mailbox scope/);
  const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');
  assert.match(resolver, /bigbrain-manage-email\/SKILL\.md/);
});

test('email evidence contract distinguishes freshness failure modes and forward cases', async () => {
  const evidence = await read('references/run-evidence.md');
  for (const stage of ['Trigger', 'Fetch', 'Processing', 'Publish', 'View']) assert.ok(evidence.includes(`| ${stage} |`));
  assert.match(evidence, /independent read after final write/);
  assert.match(evidence, /Legacy cursors without mailbox identity/);
  assert.match(evidence, /worker that preserves a source but omits its material canonical update/);
  assert.match(evidence, /only the Deals view is stale/);
  assert.match(evidence, /not authorization to add it/);
  const cases = await read('tests/cases.md');
  for (const scenario of ['Positive trigger', 'Negative trigger', 'Ambiguous request', 'Authentication failure with a green job', 'Personal and work mailbox mismatch', 'Partial pagination', 'Source arrives after run boundary', 'Worker green but canonical fact missing', 'Canonical current but Deals view stale', 'Authenticated empty scan']) {
    assert.ok(cases.includes(`## ${scenario}`), scenario);
  }
  assert.doesNotMatch(evidence, /WhatsApp|whatsapp|web\.whatsapp/);
});
