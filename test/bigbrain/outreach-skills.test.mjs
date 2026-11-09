import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

for (const phase of ['prospect', 'draft', 'send', 'track', 'run']) {
  test(`Outreach ${phase} skill is packaged with executable boundaries and forward cases`, async () => {
    const name = `bigbrain-outreach-${phase}`;
    const base = new URL(`../../skills/${name}/`, import.meta.url);
    const skill = await fs.readFile(new URL('SKILL.md', base), 'utf8');
    const metadata = await fs.readFile(new URL('agents/openai.yaml', base), 'utf8');
    const runtime = await fs.readFile(new URL('references/runtime.md', base), 'utf8');
    const cases = await fs.readFile(new URL('tests/cases.md', base), 'utf8');
    const frontmatter = skill.match(/^---\nname: (.+)\ndescription: (.+)\n---/);
    assert.equal(frontmatter?.[1], name);
    assert.ok(frontmatter[2].length <= 1024);
    for (const heading of ['Contract Checklist', 'Workflow', 'Anti-Patterns', 'Output']) assert.ok(skill.includes(`## ${heading}`));
    assert.ok(metadata.includes(`$${name}`));
    assert.ok(skill.includes('references/runtime.md'));
    assert.match(runtime, /Candidate staging and explicit match resolution are supported/);
    assert.match(runtime, /approved_brain_context/);
    assert.match(runtime, /messages\/update_draft/);
    assert.match(runtime, /messages\/due/);
    assert.match(runtime, /next_check_at/);
    assert.match(skill, /read.back|Read back|Re-read/);
    for (const edge of ['Positive trigger', 'Negative trigger', 'Ambiguous', 'same name', 'logging', 'inaccessible', 'unapproved', 'stale text', 'introducer']) assert.ok(cases.toLowerCase().includes(edge.toLowerCase()), edge);
    const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');
    assert.ok(resolver.includes(`skills/${name}/SKILL.md`));
    if (phase === 'draft' || phase === 'send') assert.ok(skill.includes('$external-content-review'));
  });
}

test('Outreach skill runtime references only advertised MCP tools and preserves phase boundaries', async () => {
  const { outreachMcpToolDefinitions } = await import('../../src/bigbrain/overlays/outreach-mcp.js');
  const names = new Set(outreachMcpToolDefinitions().map(tool => tool.name));
  for (const phase of ['prospect', 'draft', 'send', 'track', 'run']) {
    const base = new URL(`../../skills/bigbrain-outreach-${phase}/`, import.meta.url);
    const runtime = await fs.readFile(new URL('references/runtime.md', base), 'utf8');
    for (const match of runtime.matchAll(/`(overlays\/outreach\/[a-z_/-]+)`/g)) assert.ok(names.has(match[1]), `Unadvertised skill operation: ${match[1]}`);
    assert.match(runtime, /record_sent.*records externally verified delivery/);
    assert.match(runtime, /unavailable.*one.hour retry/i);
    assert.match(runtime, /candidate.*draft_message|draft_message.*candidate/i);
    assert.doesNotMatch(runtime, /no draft.edit endpoint|no personalized text input|not dedicated MCP/);
  }
});

test('Prospecting distinguishes saved audience attachment from organization and people UI counts', async () => {
  const base = new URL('../../skills/bigbrain-outreach-prospect/', import.meta.url);
  const skill = await fs.readFile(new URL('SKILL.md', base), 'utf8');
  const cases = await fs.readFile(new URL('tests/cases.md', base), 'utf8');
  assert.match(skill, /filtered by its exact `audience_id`/);
  assert.match(skill, /follow pagination and reconcile saved IDs/);
  assert.match(skill, /distinguish staged organization candidates, enrolled organizations and person prospects/);
  assert.match(skill, /Preserve pending review, identity holds, canonical links and existing approvals/);
  for (const scenario of ['Correct attachment, misleading overview', 'Actual wrong audience', 'Paginated mixed batch', 'Canonical identity without membership', 'Browser unavailable', 'Duplicate false repair']) {
    assert.ok(cases.includes(scenario), `Missing audience regression scenario: ${scenario}`);
  }
});
