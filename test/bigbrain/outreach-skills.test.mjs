import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

for (const phase of ['prospect', 'draft', 'send', 'track']) {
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
    assert.match(runtime, /no personalized text input/);
    assert.match(skill, /read.back|Read back|Re-read/);
    for (const edge of ['Positive trigger', 'Negative trigger', 'Ambiguous', 'same name', 'logging', 'inaccessible', 'unapproved', 'stale text', 'introducer']) assert.ok(cases.toLowerCase().includes(edge.toLowerCase()), edge);
    const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');
    assert.ok(resolver.includes(`skills/${name}/SKILL.md`));
    if (phase === 'draft' || phase === 'send') assert.ok(skill.includes('$external-content-review'));
  });
}
