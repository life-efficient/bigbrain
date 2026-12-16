# Maintenance repair rules

## Links and orphan connections

Use the current runtime link index after sync. Distinguish zero incoming links, zero outgoing links, and fully disconnected pages; source metadata links can be real connections. A missing backlink alone does not justify a new relationship.

Repair an existing broken URL when source context and destination content establish one target. Examples: the same dated article and exact unique basename moved into `articles/.raw`, a renamed artifact sidecar with the same `raw_file`, an exact full source-meeting ID, or an incorrect relative directory. Validate with the runtime parser and file existence. Preserve timeline evidence while repairing its link destinations.

Distinguish restoration from evidence-backed reconstruction of a missing target. Restore an old page only from a verified retained original or history. Absence from Git history is not by itself a blocker to reconstructing a target under the collection's approved filing rules. Before reconstruction, read those rules, search for an existing equivalent, and retain the exact source evidence and its provenance. Do not treat a broken filename as evidence that the missing page's facts once existed.

For a proposed introduction, reconstruction requires named parties, a defined parent deal or project purpose, and an explicit retained proposal connecting those parties for that purpose. Only proceed when approved collection rules permit proposed introductions. Preserve any conditional language; record only candidate/proposed state with no arrangement unless separately evidenced. Do not infer that an introduction occurred, recipient interest, consent, mandate, or commercial authority. Do not assign an event or stage date from an undated reaction or a quoted message's timestamp. Read back the new page and repaired references, then verify links in the normal bounded batch. Defer a mere potential match, thematic overlap, or undocumented suggestion with the precise missing evidence.

For a genuinely disconnected page, search its title, aliases, source IDs, named entities, and substantive references. Add a concise link at the point of relevance only when existing evidence establishes the relationship, preferably from an already relevant canonical page. Record ambiguous candidates rather than inventing facts or attaching every page to a catch-all hub. Do not add reciprocal links automatically.

Treat correctly encoded spaces, angle-wrapped destinations such as `[source](<https://example.com/report_(2026)>)`, and external URI schemes rejected by the parser as runtime defects. When a new finding cluster shares syntax, reproduce extraction from unchanged source bytes, repair the parser with regression coverage that preserves genuine internal links, and coordinate reload of the owning service before the final sync. A fresh CLI parser alone does not update an already running MCP service; its next write can restore false findings. Verify live health and unchanged affected source bytes after reload. Defer reload while active writers or pending calls prevent coordination. Do not distort valid Markdown just to reduce health counts. Keep original missing source IDs available when no canonical source exists.

## Required collection validators

Filing rules may require collection-specific checks beyond runtime health. Inspect the current rules each pass, verify the declared command is a read-only validator, and run it in the required directory using the verified Brain home. Do not run an unfamiliar script that mutates records as a check. Preserve full stdout, stderr and exit code outside the Brain; a missing script, failed invocation or nonzero exit is a failed check, not a pass or an empty result. Deduplicate a validator already run by the coordinating agent only when its full output and exit code belong to this pass and the same content checkpoint.

Classify exact affected paths and findings in the unresolved-work ledger, linking the full report. A large historical backlog does not justify suppressing a failed check. Repair only individually evidenced candidates within the normal batch bound, then rerun the affected validator and retain both results. For meeting findings, establish that the meeting occurred from retained evidence; use its actual source start time or a supported date with missing precision explicitly retained. Never fill an event date from page creation or a maintenance timestamp. Do not fabricate attendance, follow-ups, delivery, or commitments, bulk-generate boilerplate sections or tasks, or reopen completed work merely to clear validation. Unresolved ownership, date or source evidence remains a specific deferred finding.

### Explicit route exceptions

Honor a collection validator exception only when the current active filing/protocol section explicitly authorizes that route and primary source evidence establishes that the exact record belongs to it. Historical timeline statements, titles, filenames, or missing participant metadata alone are insufficient. Match the source identity, linked indexed evidence and raw artifact where required, and retain independent date, task-ownership and backlink checks; an exception to one obligation is not a blanket pass.

For example, when the active personal protocol routes a verified Chinese lesson exclusively to Polyglot and prohibits standard Brain meeting/task/follow-up writes, do not fabricate lesson follow-up tasks or rewrite historical lesson pages to satisfy the standard-meeting contract. Report exact policy-backed exclusions separately from repaired pages and unresolved findings, with the policy and source proof. If policy is absent, historical-only, or conflicts with the source, defer the precise route finding instead of extending the exclusion to all language-related meetings.

## Filing and page shape

For missing collection `FILING.md`, inspect existing pages, parent rules, and the installed collection template. Restore the matching template only when it reflects the established collection. For a legitimate custom collection, write narrowly scoped guidance from actual page usage and existing approved taxonomy; do not invent a new collection or migrate pages solely to silence health.

For a missing separator or required timeline, insert the smallest valid shape. Preserve the current body. Add a dated milestone only where an actual event date is evidenced; otherwise leave a new timeline empty if valid. Remove an invalid extra meeting-prep heading only while preserving its content in the allowed structure.

Move only unambiguous raw metadata sidecars, alongside their same-basename raw artifact under the owning collection `.raw/`, and update all affected links. Never fabricate a missing raw artifact. Restore from a verified retained original when available. If a sidecar lacks `raw_file`, verify the exact retained artifact against the sidecar’s existing source reference and available integrity metadata. Add the Brain-relative path and read it back before sync. A standalone notes sidecar needs no raw binding.

## Collection coverage

Before interpreting a clean health category, compare the selected Brain's configured `schema_dirs` with current canonical defaults, registered collection schemas, live filing rules and actual page kinds. An older explicit list can omit later collections and hide missing-summary findings even after sync. Distinguish verified exclusions from stale configuration; do not automatically replace custom configuration with defaults.

When evidence establishes omitted canonical roots, union only those roots into the existing list, preserving every other value and file mode. Retain selected-field before/after evidence and hashes without exposing secrets. Run explicit-home CLI sync and health, report newly surfaced findings as corrected audit coverage rather than new content damage, and coordinate any long-lived owning MCP config reload with active writers. Verify owning identity and live coverage after reload; CLI success alone does not prove MCP adoption.

## Missing summaries

A missing first-class summary is a real finding even if an inline Summary heading exists. Read the whole current briefing and reconcile it with the latest substantive timeline evidence before writing a summary. Compare event dates and provenance, not just entry order or maintenance timestamps: a newer supported completion can supersede an older held/pending briefing. Preserve exclusions and unfinished follow-up; submission is not delivery, acceptance, or tracking completion. If the conflict cannot be resolved from retained evidence, defer the summary and record the conflicting claims rather than choosing one. Write one substantive, source-grounded sentence only when that reconciliation establishes a clear takeaway; reuse an inline summary only if it remains current. Do not truncate the first paragraph, derive facts from a filename, or mass-generate boilerplate. Process these as individually reviewed editorial repairs within the same bounded batches; defer pages whose subject or current truth cannot be established.

## Schema repairs

Use owning MCP `schemas/bootstrap` only for a missing registry, never to replace an existing registry. Read back the registry before subsequent repairs. Use `tasks/update` for task pages and `update_page` with narrowly scoped frontmatter changes for other pages.

Apply a declared `schema_default_missing` value exactly. Normalize an exact empty string to `[]` only when the registered field type is array. For a non-empty mismatch or missing required field, inspect the registered schema, canonical page, and primary retained source: correct only a deterministic representation or an explicitly established value. Do not infer missing source URLs, publication dates, people, or commercial state. If no evidence establishes the value, defer it with the field, observed value, and missing evidence.

For `schema_field_unknown`, determine whether the field is a real typo or a legitimate existing convention omitted from the registry. Correct a typo only when the intended field and value are unambiguous. Register an omitted field only when multiple existing pages or owning workflow code establish its precise semantics and type and the owning schema API supports the change. Preserve valid data; never delete it just to pass validation, widen types indiscriminately, or replace the whole registry. Read the schema back and re-evaluate affected pages.

Use batches of at most 25 pages with a verified checkpoint between them. A per-batch bound is not a reason to leave the next safe batch undone.

## Inbound events

Inspect every reported failed or quarantined delivery through `events/inbox`; retain ID, listener, exact error, source status, and classification (`retryable`, `needs_review`, or `legacy`). When results are capped, paginate or inspect the full supported inbox, and do not call an incomplete list exhaustive.

Compare disappeared delivery IDs individually against supported terminal event records and the exact source ledger. Lower counts or an absent delivery do not prove recovery: retention pruning can remove failed or quarantined transport records while source capture remains incomplete. Check configured retention, original completion timestamps and available audit evidence; distinguish a proven terminal disposition from a retention-consistent disappearance whose exact prune invocation is unavailable.

Preserve unresolved off-queue sources in a separate durable source-work inventory across subsequent passes, including the original delivery ID, exact source URL, last known error, current source outcome, completeness boundary and one next action. Carry this bucket forward until exact terminal source proof establishes its disposition, independently of current inbox membership. Never recreate expired deliveries or promote partial captures merely to clear the bucket.

A stale executable path may be repaired only after verifying the owning launcher, the currently installed executable, and a successful `--version` check. Preserve arguments and environment. Coordinate service reload with other active writers. A successful launcher check is not proof that ingestion completed.

Before retry or drain, inspect the current listener state as well as source evidence, worker ownership and eligible queue. Never automatically enable a paused or inactive listener. If the exact source already has a supported verified ignored outcome, no active owner, and no content work remains, reconcile that exact delivery through supported `events/discard` with the evidence and reason; record its transport-payload retention behavior. Do not discard incomplete, ambiguous or merely old sources.

Retry only after removing the cause and establishing idempotency or reading back the original write. Discard only a demonstrably duplicate, obsolete, or intentionally ignored delivery. Never bulk-release quarantines or bypass source eligibility and approval requirements. After an authorized retry, drain only the independently verified isolated eligible delivery through the supported command and recheck health. After a discard, recheck the exact delivery and health without draining unrelated work. Record each unresolved delivery with one specific next action.

### Retained source verification after artifact relocation

For a failed delivery whose source ledger is already retained, verify the exact source URL, owning Brain, terminal outcome, all referenced artifacts and original worker completion before considering metadata-only reconciliation. A missing verification path is not permission to repeat ingestion. If one raw artifact and its same-basename sidecar were moved, use the owning MCP ledger's `repair-verification-paths` operation only when live tool discovery exposes it. Supply the exact current `expectedUpdatedAt` and complete ordered `expectedPaths`, old/new raw paths, and a pinned historical Git commit. The server must prove identical raw bytes and both sidecars' source identity/binding, reject symlink escapes or missing history, and preserve terminal outcome, original verification time/evidence and leases. No direct database edits, generic CLI bypass, claim/reopen, status promotion or invented missing artifacts.

Read the source ledger back after repair and verify only the two paths changed. A partial source must remain partial. For an otherwise complete eligible source, confirm the runtime's pre-dispatch terminal-ledger guard will avoid launching an executor; check no active owner or competing eligible received/failed RSS delivery, retry only that delivery, recheck that it is the sole eligible RSS delivery, then drain with limit one. Verify the selected ID, terminal ledger execution mode, no new worker/content writes and unchanged source hashes. Retain the before/after proof and remaining inventory canonically. Defer any failed proof, unsupported operation, stale CAS, source conflict or incomplete capture rather than replaying it.

## Templates and persistence

Restore an intended skill symlink when the verified template exists. Compare automation templates with active installs, preserving machine-local Brain paths and deliberate cadence/model/status/notification settings. Use the automation tool for active configuration changes; do not blindly copy a template over a user-customized schedule.

Sync after content remediation. Inspect exact diffs, commit only owned changes, then re-run health. Push only when the repository is otherwise clean. Leave unrelated dirty files untouched and report why push was skipped.


Recurring checkpoints must survive removal of a daily workspace. Retain exact unresolved delivery IDs, listener names, errors, source status, dispositions and next actions canonically in the existing maintenance ledger or a linked private artifact under the owning collection `.raw/`. For an artifact, create its same-basename Markdown sidecar, set `raw_file` to the retained Brain-relative artifact path, and verify both the binding and readable contents before checkpointing. Apply the same durable retention to validator paths and evidence required to resume unresolved repairs. Scratch output can hold working detail but must not be the only copy of next-pass evidence. Preserve existing privacy and source provenance; do not publish maintenance evidence.

When prior comparison evidence is unavailable, state that limitation and establish a fresh current inventory. Matching aggregate counts do not establish unchanged IDs, errors or dispositions. Do not label the backlog unchanged or reconstruct missing historical details from totals; compare exact records only when the previous inventory is accessible. Record the new baseline and the unavailable comparison distinctly.
