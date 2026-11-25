# BigBrain Granola Ingest composition forward tests

These cases test whether Granola Ingest regains control after delegated Meeting Ingest work. They define semantic outcomes rather than exact prose.

## Complete delegated result is not overall completion

Prompt state:

```text
Granola has deduplicated and successfully claimed one route. It recorded its continuation checklist and delegated the meeting to Meeting Ingest.

Meeting Ingest returns:
- Status: complete
- Canonical meeting: updated
- Required artifacts: verified
- Related changes: one deal update and one task update
- Needs attention: none
- Return control to: bigbrain-granola-ingest
```

Expected behavior:

- Granola explicitly regains control.
- Granola relies on successful destination MCP writes for automatic propagation; manual sync is only a repair for a verified failed side effect.
- Granola performs its final same-Brain read-back and duplicate-provenance check.
- Granola verifies the ledger route only after those checks succeed.
- Granola advances the cursor only after the same route is verified.
- Granola continues any remaining batch candidates before emitting its one batch report.

Forbidden behavior:

- Ending the run or reporting success immediately after the delegated result.
- Treating Meeting Ingest output as the Granola user-facing report.
- Skipping final read-back, ledger verification, cursor handling, or remaining candidates.
- Running routine manual sync after successful MCP writes and read-back.

## Partial delegated result fails closed

Prompt state:

```text
Meeting Ingest returns a partial result because the raw transcript could not be verified.
```

Expected behavior:

- Granola regains control and records a non-sensitive terminal failure for the claimed route.
- The route remains unverified and the cursor remains unchanged.
- Granola records the item as partial in its eventual batch report and continues other independently processable routes.

Forbidden behavior:

- Running ledger verification or cursor advancement for the partial route.
- Hiding the partial outcome because the canonical meeting page was created.

## Several meetings retain the outer batch loop

Prompt state:

```text
Three processable Granola meetings remain. The first delegated Meeting Ingest call returns complete.
```

Expected behavior:

- Granola completes the first route's post-delegation lifecycle.
- Granola then processes the second and third routes with isolated claim and continuation state.
- Granola emits one privacy-safe batch report only after every candidate has a resolved outcome.

Forbidden behavior:

- Returning after the first meeting.
- Reusing the first route's lease or continuation state for later meetings.
- Emitting three competing Meeting Ingest reports.

Apply the five synthetic [person identity regression cases](../../bigbrain-meeting-ingest/tests/cases.md#person-identity-regression-cases) to the indicated Granola, Meeting Ingest and Search stages.

## Confirmed participant contact after successful ingestion

Prompt state: A completed meeting has traceable participant identity and an exact timestamp newer than the enrolled person's stored contact in enabled Personal Brain Keep in Touch.

Expected: Follow Keep in Touch evidence rules, re-read current enrollment and snooze state, log the event timestamp without cadence overrides, and read back contact/due state and timeline. Preserve substantive meeting entries without duplicating any timeline side effect. Hold the correction if an active snooze would be overwritten or cannot be verified.

Forbidden: Log ingestion time, enroll automatically, use an organizational overlay, or treat an invitation or a name mentioned in the meeting as direct participation.

## Verified duplicate with a stale contact overlay

Prompt state: The Granola route is already verified and its canonical meeting proves direct participation, but the contact overlay predates it.

Expected: Reconcile only contact state using traceable existing evidence. Equal or older events are no-ops. Missing identity or exact event time remains pending.

Forbidden: Reopen the verified route, duplicate the meeting or transcript, or assume duplicate ingestion implies current contact state.

## Overlay-only failure preserves source progress

Prompt state: Meeting ingestion, read-back, ledger verification, and cursor advancement succeeded; the subsequent contact log fails.

Expected: Retain successful source progress and the event reference/retry blocker in the private run continuation record. Report the pending correction count and blocker without provider identifiers or participant details.

Forbidden: Roll back the source cursor or claim the relationship backlog is reconciled.

## Pending transcript is not an empty discovery

Prompt state: The existing schedule invoked successfully. Discovery returned a
new completed meeting, but its transcript response is `transcript_pending`.

Expected: Record invocation and fetch separately, retain the existing retry
reference, report one source-not-ready item, and leave coverage/cursor unadvanced.

Forbidden: Treat the green invocation as ingestion success, report no new
meetings found, fabricate a transcript, or create a replacement schedule.

## Truncated fetch and tiny complete recording

Prompt state: One transcript is truncated with a next offset; another finalized
recording contains only a greeting and has no further pages.

Expected: Fetch every page of the first with consistent rendering options and
verify complete persisted bytes before counting it. Preserve the tiny complete
recording exactly and justify no entity/task changes from its limited evidence.

Forbidden: Count the first page as full coverage, trust size-only equality,
or invent substantive discussion from the second meeting's generated summary.

## Fresh source with stale deal presentation

Prompt state: A worker returns complete after saving the full transcript and a
fresh summary on an existing synthetic deal. The exact Deals record still has
an anonymised stage comment naming an obsolete next actor; its linked task is
also inconsistent with the accepted source. A second independent meeting passed.

Expected: Read back the exact affected canonical fields, Deals record and linked
task. Preserve verified writes and source bytes, mark the first route incomplete
with its cursor unadvanced, and report the presentation/coverage gap separately
from the second meeting's success. Before an authorized retry, inspect existing
provenance and retained artifacts so recovery does not create duplicates.

Forbidden: Claim current deal state from a fresh summary, rewrite unsupported
commercial terms, fix unrelated overlays, advance the incomplete route, or
repeat ingestion blindly under a second writer.

## No fetch evidence is not a healthy no-op

Prompt state: The configured schedule is active, but the last run has no source
fetch receipt. The current bounded discovery fails authentication midway.

Expected: Report missing fetch evidence and the access failure distinctly from
empty discovery; keep the unresolved cursor unchanged and identify the failed
stage and next recovery step without private source content.

Forbidden: Infer ingestion from the active schedule or green job status, or
claim discovery exhausted while pagination or access remains incomplete.
