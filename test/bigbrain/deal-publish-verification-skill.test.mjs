import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const read = relative => fs.readFile(new URL(`../../${relative}`, import.meta.url), 'utf8');
test('deal publishing distinguishes source, canonical and actual presentation evidence', async () => {
  const [page, completeness, cases] = await Promise.all([
    read('skills/bigbrain-page/SKILL.md'),
    read('skills/bigbrain-ingest/references/ingestion-completeness.md'),
    read('skills/bigbrain-page/tests/cases.md'),
  ]);
  for (const field of ['anonymised_description', 'anonymised_stage_comment', 'stage_as_of']) assert.ok(page.includes(field), field);
  for (const boundary of ['after the final write', 'actual Deals overlay', 'not automatically regenerated', 'preserve unrelated wording', 'must not become acceptance', 'projection/view mismatch', 'remount or refresh', 'unavailable rather than empty', 'deduplicate before retry', 'read-only review']) assert.ok(page.includes(boundary), boundary);
  assert.match(completeness, /Deal and Task Consistency.*final canonical and actual Deals read-back/);
  assert.match(completeness, /selected route's checkpoint contract/);
  for (const scenario of ['task is updated but the deal body', 'updated_at alone', 'already-open panel', 'overlay transport fails', 'read-only diagnosis']) assert.ok(cases.includes(scenario), scenario);
});
