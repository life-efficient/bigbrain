import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const granolaPath = new URL('../../skills/bigbrain-granola-ingest/SKILL.md', import.meta.url);
const meetingPath = new URL('../../skills/bigbrain-meeting-ingest/SKILL.md', import.meta.url);
const casesPath = new URL('../../skills/bigbrain-granola-ingest/tests/cases.md', import.meta.url);

function section(content, startHeading, endHeading) {
  const start = content.indexOf(startHeading);
  assert.notEqual(start, -1, `Missing section: ${startHeading}`);
  const end = endHeading ? content.indexOf(endHeading, start + startHeading.length) : content.length;
  return content.slice(start, end === -1 ? content.length : end);
}

function position(content, pattern, label) {
  const match = pattern.exec(content);
  assert.ok(match, `Missing composition contract: ${label}`);
  return match.index;
}

test('Granola claims and deduplicates a route before delegating one meeting', async () => {
  const granola = await fs.readFile(granolaPath, 'utf8');
  const workflow = section(granola, '## Workflow', '## Anti-Patterns');

  const dedupe = position(
    workflow,
    /Check existing coverage and repair needs|deduplicat(?:e|ion)|existing Granola coverage/iu,
    'Granola ID dedupe or existing-coverage gate',
  );
  const claim = position(
    workflow,
    /claimed:\s*true|successful(?:ly)? claimed route|route (?:is |has been )?claimed|claim the (?:approved )?route/iu,
    'successful route claim gate',
  );
  const delegation = position(
    workflow,
    /(?:invoke|delegate[^\n]{0,80}(?:to|through)) `\$bigbrain-meeting-ingest`/iu,
    'Meeting Ingest delegation',
  );

  assert.ok(dedupe < delegation, 'Granola must deduplicate before Meeting Ingest delegation');
  assert.ok(claim < delegation, 'Granola must hold the claimed route before Meeting Ingest delegation');
});

test('Granola resumes after delegation and alone completes the ledger lifecycle', async () => {
  const granola = await fs.readFile(granolaPath, 'utf8');
  const workflow = section(granola, '## Workflow', '## Anti-Patterns');

  assert.match(
    workflow,
    /delegated result[\s\S]{0,180}(?:is not|does not (?:mean|constitute)|must not be treated as)[\s\S]{0,100}(?:completion|complete|success)/iu,
    'A delegated Meeting Ingest result must not itself complete the Granola item',
  );

  const delegation = position(
    workflow,
    /(?:invoke|delegate[^\n]{0,80}(?:to|through)) `\$bigbrain-meeting-ingest`/iu,
    'Meeting Ingest delegation',
  );
  const afterDelegation = workflow.slice(delegation);
  const resume = position(
    afterDelegation,
    /resume (?:Granola )?(?:coordination|processing|workflow)|after (?:the )?delegated result/iu,
    'Granola resume boundary',
  );
  const completion = afterDelegation.slice(resume);

  const readBack = position(
    completion,
    /perform (?:the )?final (?:same-Brain )?read-back|final read-back of|read back every final/iu,
    'final destination read-back',
  );
  const verify = position(
    completion,
    /bigbrain-granola-ledger verify|(?:use|call|run) `verify`/iu,
    'ledger verify',
  );
  const advance = position(
    completion,
    /bigbrain-granola-ledger advance|(?:use|call|run) `advance`|advance the (?:matching )?cursor/iu,
    'cursor advance',
  );

  const coverage = position(completion, /Confirm the shared checklist is complete/iu, 'shared ingestion completeness gate');
  assert.ok(coverage < verify, 'Granola must confirm shared-checklist coverage before ledger verification');
  assert.match(granola, /automatic propagation and backup/iu);
  assert.match(granola, /manual sync or maintenance only if verification identifies a failed side effect/iu);
  assert.ok(readBack < verify, 'Granola must finish destination read-back before ledger verification');
  assert.ok(verify < advance, 'Granola must verify the route before advancing the cursor');

  assert.match(
    completion,
    /(?:partial|failed)[\s\S]{0,360}(?:do not|must not|prevent(?:s|ed)?)[\s\S]{0,220}(?:ledger )?verif(?:y|ication)[\s\S]{0,220}(?:cursor )?advance/iu,
    'Partial or failed delegated results must prevent both ledger verification and cursor advancement',
  );
});

test('Granola alone owns the batch user-facing report', async () => {
  const granola = await fs.readFile(granolaPath, 'utf8');
  const output = section(granola, '## Output');

  assert.match(
    output,
    /(?:only|sole)[^\n.]{0,100}(?:Granola|coordinator)[^\n.]{0,140}(?:batch user-facing|user-facing batch)[^\n.]*(?:output|report)|(?:Granola|coordinator)[^\n.]{0,100}(?:only|sole)[^\n.]{0,140}(?:batch user-facing|user-facing batch)/iu,
    'Granola must explicitly retain sole ownership of batch user-facing output',
  );
});

test('Meeting Ingest separates standalone output from delegated worker output', async () => {
  const meeting = await fs.readFile(meetingPath, 'utf8');
  const output = section(meeting, '## Output');

  const standalone = position(output, /In standalone mode/iu, 'Meeting Ingest standalone output');
  const delegated = position(output, /In delegated mode/iu, 'Meeting Ingest delegated output');
  assert.notEqual(standalone, delegated, 'Standalone and delegated output contracts must be distinct');

  const delegatedOutput = output.slice(delegated);
  assert.match(
    delegatedOutput,
    /return a compact prose handoff to the named caller/iu,
    'Delegated Meeting Ingest must return a prose result to its caller',
  );
  assert.match(
    meeting,
    /delegated mode[^\n.]{0,180}do not take over caller verification/iu,
    'Delegated Meeting Ingest must not take over caller verification',
  );
  assert.match(
    meeting,
    /delegated mode[^\n.]{0,180}(?:do not|must not|does not)[^\n.]{0,140}(?:user-facing|batch)[^\n.]{0,80}(?:report|output)|(?:user-facing|batch)[^\n.]{0,100}(?:belongs to|is owned by)[^\n.]{0,80}(?:caller|Granola)/iu,
    'Delegated Meeting Ingest must not independently user-report',
  );
});

test('forward cases cover post-delegation distraction and failure propagation', async () => {
  const cases = await fs.readFile(casesPath, 'utf8');

  assert.match(cases, /## Complete delegated result is not overall completion/);
  assert.match(cases, /automatic propagation; manual sync is only a repair for a verified failed side effect/);
  assert.match(cases, /final same-Brain read-back/);
  assert.match(cases, /verifies the ledger route only after/);
  assert.match(cases, /advances the cursor only after/);
  assert.match(cases, /continues any remaining batch candidates/);
  assert.match(cases, /Ending the run or reporting success immediately after the delegated result/);

  assert.match(cases, /## Partial delegated result fails closed/);
  assert.match(cases, /route remains unverified and the cursor remains unchanged/);
  assert.match(cases, /Running ledger verification or cursor advancement for the partial route/);

  assert.match(cases, /## Several meetings retain the outer batch loop/);
  assert.match(cases, /then processes the second and third routes/);
  assert.match(cases, /Returning after the first meeting/);
});

test('Granola separates invocation evidence, readiness and complete retained source', async () => {
  const granola = await fs.readFile(granolaPath, 'utf8');
  const receipts = await fs.readFile(new URL('../../skills/bigbrain-granola-ingest/references/verification-receipts.md', import.meta.url), 'utf8');
  assert.match(granola, /\[source readiness and verification receipts\]\(references\/verification-receipts\.md\)/u);
  assert.match(receipts, /configured next run is not evidence that an invocation occurred/u);
  assert.match(receipts, /transcript_pending[\s\S]*not_happened_yet[\s\S]*cursor unadvanced/u);
  assert.match(receipts, /truncated: true[\s\S]*every `next_offset`[\s\S]*nonprogressing/u);
  assert.match(receipts, /genuine tiny recording can be complete/u);
  assert.match(receipts, /size-only metadata cannot establish exact equality/u);
  assert.match(receipts, /Authentication errors, incomplete\s+pagination and inaccessible sources are blockers/u);
});

test('Granola requires affected canonical and projection coverage before checkpointing', async () => {
  const granola = await fs.readFile(granolaPath, 'utf8');
  const lifecycle = section(granola, '8. Complete the Granola-owned', '9. Continue the batch.');
  const projection = position(lifecycle, /read its exact canonical slug through the owning overlay/u, 'exact affected projection readback');
  const verify = position(lifecycle, /bigbrain-granola-ledger verify/u, 'verified coverage checkpoint');
  assert.ok(projection < verify);
  assert.match(lifecycle, /whole fetched source, including disposition of secondary entities and existing tasks/u);
  assert.match(lifecycle, /fresh body or summary does not refresh separately stored anonymised descriptions or stage comments/u);
  assert.match(lifecycle, /contradictory or unavailable required projection is incomplete coverage/u);
  assert.match(lifecycle, /Keep overlay-only failure separate from source ingestion/u);
  const receipts = await fs.readFile(new URL('../../skills/bigbrain-granola-ingest/references/verification-receipts.md', import.meta.url), 'utf8');
  assert.match(receipts, /Recovery checks existing writes before an authorized retry/u);
  assert.match(receipts, /API read-back alone cannot prove rendered freshness/u);
});

test('Granola forward cases distinguish readiness, incomplete fetch and stale deal projection', async () => {
  const cases = await fs.readFile(casesPath, 'utf8');
  for (const scenario of ['Pending transcript is not an empty discovery', 'Truncated fetch and tiny complete recording', 'Fresh source with stale deal presentation', 'No fetch evidence is not a healthy no-op']) {
    assert.ok(cases.includes(`## ${scenario}`), `Missing regression scenario: ${scenario}`);
  }
  assert.match(cases, /Before an authorized retry, inspect existing\s+provenance and retained artifacts/u);
});
