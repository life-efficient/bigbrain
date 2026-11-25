# Granola readiness and verification receipts

Keep these receipts in the existing private run continuation or automation memory,
not in commercial pages or a new competing ledger. Never copy source content,
credentials or lease tokens into operational receipts. Stable IDs and exact paths
remain private; public reports contain counts, the failed stage and recovery step.

## Invocation and source availability

- Record the observed invocation time and existing schedule/run reference when
  available. A configured next run is not evidence that an invocation occurred.
- Record discovery bounds, pagination exhaustion or continuation, fetch outcome,
  stable source identity and source timestamp. Authentication errors, incomplete
  pagination and inaccessible sources are blockers, not zero new meetings.
- `transcript_pending` and `not_happened_yet` are not ready: leave coverage and
  cursor unadvanced, retain a retry reference in existing run state, and let the
  existing schedule revisit them. Do not create another writer or schedule.
- For `truncated: true`, follow every `next_offset` with identical timestamp
  rendering options until the end is confirmed. A repeated or nonprogressing
  offset, missing page, version change or fetch error leaves the source partial.
- For an empty transcript, distinguish final `no_transcript` or
  `transcript_deleted` from pending, inaccessible or unknown readiness. Final
  unrecorded notes may use the notes-only path with the reason recorded; never
  fabricate a raw transcript. A deleted or absent transcript needed to support
  claimed discussion remains incomplete; notes alone cannot verify that claim.
- A genuine tiny recording can be complete. Preserve the exact available bytes
  and explain privately why it supports no substantive entity/task updates;
  do not infer corruption from length or invent discussion from a summary.

## Verified destination coverage

- Record expected artifacts and affected canonical entity/task slugs from the
  delegated coverage result, with each item read back through the same Brain.
  Account for secondary entities and existing task/status changes or justified
  no-ops. Missing canonical updates cannot be replaced by retaining source text.
- Record full source parity separately from upload success. Compare the exact
  fetched transcript with the retained raw content or bytes when supported;
  size-only metadata cannot establish exact equality. Preserve a capability gap
  rather than claiming parity without evidence.
- For affected existing deals, read the exact Deals record and linked tasks.
  Compare the relevant persisted internal and anonymised fields, status/stage,
  stage comment and next actor. A newly dated summary alongside contradictory
  old stage copy is a presentation gap, not verified publication. If a rendered
  view is the user's entry point and is available, reload that existing view
  and verify its record too; API read-back alone cannot prove rendered freshness.
- Record canonical verification and projection verification separately. If a
  required projection is unavailable or contradicts source-supported saved
  state, retain the source and verified writes, fail the claimed route with a
  non-sensitive code, and leave its cursor unchanged. Report the narrow gap;
  do not repeat writes blindly, change ownership or overwrite commercial fields
  without evidence. Recovery checks existing writes before an authorized retry.
- Record ledger verification and cursor advancement only after the required
  coverage passes. Keep post-ingestion contact-overlay correction receipts
  separate, following the skill's existing nonblocking contact-retry rule.

## Privacy-safe outcome examples

- Completed discovery found nothing eligible: `0 meetings ingested`.
- Source still being processed: `0 meetings ingested`, one transcript pending;
  the existing ingestion schedule will revisit it.
- Source retained but required deal projection failed: `0 meetings ingested`,
  one partial item, saved evidence preserved, destination verification pending.
- Fully verified source/canonical/projection chain: count the meeting ingested,
  then report any independent pending contact correction separately.
