import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { initializeBrainHome, loadConfig } from '../../src/bigbrain/config.js';
import { runHealthCheck } from '../../src/bigbrain/health.js';

test('media ingest skill enforces YouTube video-title and channel-suffix naming', async () => {
  const skillPath = new URL('../../skills/bigbrain-media-ingest/SKILL.md', import.meta.url);
  const skill = await fs.readFile(skillPath, 'utf8');
  const agentPath = new URL('../../skills/bigbrain-media-ingest/agents/openai.yaml', import.meta.url);
  const agent = await fs.readFile(agentPath, 'utf8');

  assert.match(skill, /<exact YouTube video title> - <exact YouTube channel name>/);
  assert.match(skill, /<slugified video title>-<slugified channel name>/);
  assert.match(skill, /Keep the channel name as the final suffix/);
  assert.match(skill, /Do not use a generated topic label/);
  assert.match(skill, /Store the raw values separately in frontmatter as `youtube_title`, `channel`, and `youtube_id`/);
  assert.match(skill, /preserve every chapter label and its order/);
  assert.match(skill, /`chapter_source: none`/);
  assert.match(skill, /validateYouTubeMetadata/);
  assert.match(skill, /parseYouTubeChapters/);
  assert.match(skill, /findYouTubeRecordById/);
  assert.match(skill, /assertExistingYouTubeRecordCompatible/);
  assert.match(skill, /validateYouTubeSidecar/);
  assert.match(skill, /a thrown error stops the run before any raw or page write/);
  assert.match(skill, /a failed read-back assertion is a failed run/);
  assert.match(skill, /directly read back the canonical page and source sidecar/);
  assert.match(agent, /\$bigbrain-media-ingest/);
  assert.match(agent, /exact source metadata and published chapters/);
});

test('source article ingest keeps filing optional and gates writes on relevance', async () => {
  const skillPath = new URL('../../skills/bigbrain-source-article-ingest/SKILL.md', import.meta.url);
  const skill = await fs.readFile(skillPath, 'utf8');
  const agentPath = new URL('../../skills/bigbrain-source-article-ingest/agents/openai.yaml', import.meta.url);
  const agent = await fs.readFile(agentPath, 'utf8');

  assert.match(skill, /Filing is optional/);
  assert.match(skill, /registered source guidance/);
  assert.match(skill, /sole article relevance and filing owner/);
  assert.match(skill, /references\/relevance-gate\.md/);
  assert.match(skill, /Do not apply one global content taxonomy/);
  assert.doesNotMatch(skill, /first-party promotional material as `ignored` by default/);
  assert.match(skill, /Require a short user-specific relevance rationale before any raw-file or Brain-page write/);
  assert.match(skill, /Entity mention, topical similarity, regional relevance/);
  assert.match(skill, /Visit the supplied article page and confirm that you landed on the correct article/);
  assert.match(skill, /Do not substitute another page/);
  assert.doesNotMatch(skill, /source-retrieval fallback order/);
  assert.doesNotMatch(skill, /after all fallbacks/);
  assert.match(skill, /“ingest this article” or “put it in the right Brain pages”/);
  assert.match(skill, /A not-ingested article's response must make clear that nothing was added to the Brain/);
  assert.match(skill, /respond in natural prose/);
  assert.match(skill, /one paragraph summarizing the article's substance whenever the article was readable/);
  assert.match(skill, /never fabricate one from a title, snippet, or feed description/);
  assert.match(agent, /sole relevance and filing workflow/);
  assert.match(agent, /shared relevance gate before any write/);
});

test('email manager separates human correspondence from automated article delivery', async () => {
  const skill = await fs.readFile(new URL('../../skills/bigbrain-manage-email/SKILL.md', import.meta.url), 'utf8');
  const agent = await fs.readFile(new URL('../../skills/bigbrain-manage-email/agents/openai.yaml', import.meta.url), 'utf8');
  const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');

  assert.match(skill, /Human-authorship eligibility applies only/);
  assert.match(skill, /automated single-post delivery as a transport exception/);
  assert.match(skill, /\$bigbrain-email-ingest/);
  assert.match(skill, /\$bigbrain-substack-ingest/);
  assert.match(skill, /\$bigbrain-source-article-ingest/);
  assert.match(skill, /ignored_verified/);
  assert.match(agent, /\$bigbrain-manage-email/);
  assert.match(resolver, /bigbrain-manage-email\/SKILL\.md/);
});

test('Substack ingest skill owns canonical posts and routes Gmail handoffs safely', async () => {
  const skillPath = new URL('../../skills/bigbrain-substack-ingest/SKILL.md', import.meta.url);
  const skill = await fs.readFile(skillPath, 'utf8');
  const agentPath = new URL('../../skills/bigbrain-substack-ingest/agents/openai.yaml', import.meta.url);
  const agent = await fs.readFile(agentPath, 'utf8');
  const casesPath = new URL('../../skills/bigbrain-substack-ingest/tests/cases.md', import.meta.url);
  const cases = await fs.readFile(casesPath, 'utf8');
  const resolver = await fs.readFile(new URL('../../skills/RESOLVER.md', import.meta.url), 'utf8');

  assert.match(skill, /^---\nname: bigbrain-substack-ingest\ndescription: .+\n---/);
  for (const heading of ['Contract Checklist', 'Workflow', 'Anti-Patterns', 'Output']) {
    assert.match(skill, new RegExp(`^## ${heading}$`, 'm'));
  }
  const steps = [...skill.matchAll(/^\d+\. [^\n]+:\n([\s\S]*?)(?=^\d+\. |^## )/gm)];
  assert.equal(steps.length, 5);
  for (const [, body] of steps) assert.match(body, /Anti-patterns:/);
  for (const phrase of [
    'does not search Gmail, change Gmail state, send email',
    'List-Id',
    'List-Post',
    'publication_key',
    'post_key',
    'source_type: substack',
    '$bigbrain-source-article-ingest',
    '$bigbrain-page',
    'high_watermark',
    'low_watermark',
    'backfill_page_cursor',
    'same-Brain read-back',
  ]) assert.match(skill, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(agent, /\$bigbrain-substack-ingest/);
  assert.match(agent, /without changing Gmail/);
  assert.match(cases, /Gmail handoff for a followed new-post alert/);
  assert.match(cases, /Explicit bounded archive backfill/);
  assert.match(cases, /Adjacent prompt that should not trigger/);
  assert.match(resolver, /bigbrain-substack-ingest\/SKILL\.md/);
  assert.doesNotMatch(skill, /—/);
  assert.doesNotMatch(agent, /—/);
  assert.doesNotMatch(cases, /—/);
});

test('Comprehension skill preserves iterative evidence-based summary behavior', async () => {
  const skillPath = new URL('../../skills/bigbrain-comprehension/SKILL.md', import.meta.url);
  const skill = await fs.readFile(skillPath, 'utf8');
  const agentPath = new URL('../../skills/bigbrain-comprehension/agents/openai.yaml', import.meta.url);
  const agent = await fs.readFile(agentPath, 'utf8');

  assert.match(skill, /name: bigbrain-comprehension/);
  assert.match(skill, /## Contract Checklist/);
  assert.match(skill, /## Workflow/);
  assert.match(skill, /## Anti-Patterns/);
  assert.match(skill, /## Output/);
  assert.match(skill, /overlays\/comprehension\/session/);
  assert.match(skill, /after every meaningful interaction/);
  assert.match(skill, /especially during voice or realtime sessions/);
  assert.match(skill, /prior session summaries across pages/);
  assert.match(skill, /After each meaningful answer, correction, teaching milestone, misunderstanding, conflict, strong question, or clear evidence of understanding/);
  assert.match(skill, /Do not defer it until the conversation ends/);
  assert.match(skill, /five dimensions/);
  assert.match(skill, /Do not create or edit task pages/);
  assert.doesNotMatch(skill, /tasks\/create/);
  assert.match(agent, /\$bigbrain-comprehension/);
  assert.match(agent, /persist the evolving summary/);
});

test('health accepts active skill symlinks that match repo skills', async () => {
  const fixture = await createFixture('bigbrain-skill-template-health-');
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const templateDir = path.join(fixture.rootDir, 'skills');
    const activeDir = path.join(fixture.rootDir, '.agents', 'skills');

    await writeSkill(templateDir, 'bigbrain-maintain', {
      skill: '---\nname: "BigBrain: Maintain"\n---\n# BigBrain: Maintain\n',
      agent: 'interface:\n  display_name: "BigBrain: Maintain"\n',
    });
    await fs.mkdir(activeDir, { recursive: true });
    await fs.symlink(path.join(templateDir, 'bigbrain-maintain'), path.join(activeDir, 'bigbrain-maintain'));

    const report = await runHealthCheck(config, {
      cliCommand: process.execPath,
      automationTemplateDir: path.join(fixture.rootDir, 'automations'),
      skillTemplateDir: templateDir,
      skillActiveDir: activeDir,
    });

    assert.equal(report.skill_template_status.checked_count, 1);
    assert.equal(report.skill_template_status.mismatch_count, 0);
    assert.equal(report.skill_template_status.checks[0].install_type, 'symlink');
    assert.equal(report.findings.some((finding) => finding.finding_type === 'skill_template_mismatch'), false);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

test('health flags active skill definitions that drift from repo skills', async () => {
  const fixture = await createFixture('bigbrain-skill-template-drift-');
  try {
    const config = await loadConfig({ configPath: fixture.configPath });
    const templateDir = path.join(fixture.rootDir, 'skills');
    const activeDir = path.join(fixture.rootDir, '.agents', 'skills');

    await writeSkill(templateDir, 'bigbrain-query', {
      skill: '---\nname: "BigBrain: Query"\n---\n# BigBrain: Query\n',
      agent: 'interface:\n  display_name: "BigBrain: Query"\n',
    });
    await writeSkill(activeDir, 'bigbrain-query', {
      skill: '---\nname: bigbrain-query\n---\n# Query\n',
      agent: 'interface:\n  display_name: "Query"\n',
    });

    const report = await runHealthCheck(config, {
      cliCommand: process.execPath,
      automationTemplateDir: path.join(fixture.rootDir, 'automations'),
      skillTemplateDir: templateDir,
      skillActiveDir: activeDir,
    });
    const finding = report.findings.find((item) => item.finding_type === 'skill_template_mismatch');

    assert.equal(report.skill_template_status.mismatch_count, 1);
    assert.equal(Boolean(finding), true);
    assert.equal(finding.details.id, 'bigbrain-query');
    assert.equal(finding.details.status, 'mismatch');
    assert.deepEqual(finding.details.changed, ['SKILL.md', 'agents/openai.yaml']);
  } finally {
    await fs.rm(fixture.rootDir, { recursive: true, force: true });
  }
});

async function createFixture(prefix) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const pointerPath = path.join(rootDir, 'pointer');
  const stateRoot = path.join(rootDir, 'state-root');
  const brainHome = path.join(rootDir, 'brain-home');
  const init = await initializeBrainHome(brainHome, { env: { ...process.env, BIGBRAIN_POINTER_PATH: pointerPath, BIGBRAIN_STATE_ROOT: stateRoot } });
  return { rootDir, brainHome, configPath: init.configPath };
}

async function writeSkill(skillsRoot, id, { skill, agent }) {
  const skillDir = path.join(skillsRoot, id);
  await fs.mkdir(path.join(skillDir, 'agents'), { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), skill, 'utf8');
  await fs.writeFile(path.join(skillDir, 'agents', 'openai.yaml'), agent, 'utf8');
}


test('Substack preflight timeout recovery is delayed, bounded and read-only', async () => {
  const skill = await fs.readFile(new URL('../../skills/bigbrain-substack-ingest/SKILL.md', import.meta.url), 'utf8');
  for (const guard of [
    'at most two additional read-only retries',
    'Wait 5 seconds before the first retry and 15 seconds before the second',
    'do not issue back-to-back discovery probes',
    'Preserve the already verified canonical URL',
    'verify the live owning Brain identity',
    'Never retry uncertain writes under this rule',
    'Transport recovery is not capture completion',
    'Do not assert a startup cause without evidence',
  ]) assert.ok(skill.includes(guard), guard);
  const cases = await fs.readFile(new URL('../../skills/bigbrain-substack-ingest/tests/cases.md', import.meta.url), 'utf8');
  for (const scenario of ['Read-only preflight timeout with later recovery', 'Exhausted or ineligible recovery', 'Uncertain content write']) assert.ok(cases.includes(scenario));
});
