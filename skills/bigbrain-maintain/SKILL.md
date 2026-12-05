---
name: bigbrain-maintain
description: Audit and maintain a BigBrain, repair evidence-backed broken links and orphan connections, reconcile filing and schema drift, and sample reader-facing page quality. Use for health checks, recurring maintenance, or a Brain audit with fixes. Do not use for a one-off substantive page rewrite, new-source ingestion, or changing task priorities and status.
---

# BigBrain: Maintain

Audit the selected Brain and keep repairing verified maintenance issues in bounded batches until no safe progress remains.

## Contract Checklist

- Verify the owning Brain identity and explicit home before any command or mutation.
- Start with live health, preserve a baseline, and synchronize stale indexes before judging links.
- Repair deterministic findings and evidence-supported connections proactively, rather than stopping after reporting them.
- Process at most 25 pages per batch, read back each change, then sync and compare health before continuing.
- Preserve substantive facts, source history, confidentiality, and unrelated work.
- Assess up to ten randomly sampled canonical pages and record individual judgments separately from health.
- Commit only verified maintenance changes; push only when the repository is otherwise clean.
- Retain a precise unresolved-work ledger for the next recurring pass; never claim an exhaustive clean result from capped output.

## Workflow

1. Establish scope and a baseline:
   - Read applicable project instructions. Use the owning MCP `about` and filing rules to establish the Brain ID and directory; reconcile with `BRAIN.md`. Never trust a stale default or `~` working directory.
   - Run `node <runtime>/bin/bigbrain.js health --brain-home <verified-brain-home> --json`. Save full output outside the Brain and summarize counts by type. Inspect git status before writes.
   - If the index is stale, run sync with the same explicit home and repeat health. Use live indexed pages and links for the graph audit. Check whether findings are capped, and query the remaining categories rather than interpreting the cap as the total.
   - Inspect current collection filing rules for required maintenance validators. Run each declared read-only check in its specified working directory after verifying the selected Brain route; preserve the full output and exit code outside the Brain. Follow [repair rules](references/repair-rules.md) for failures and evidence boundaries.
   - Anti-patterns: running against an unverified default, dumping enormous reports into chat, sampling before health, treating stale index state as missing content.
2. Classify and repair a bounded batch:
   - Read [repair rules](references/repair-rules.md) for links, orphan pages, filing, schemas, attachments, templates, and events.
   - Prioritize broken existing connections and deterministic filing/schema repairs. Read source and destination evidence before changing a relationship. Use owning MCP operations where supported; retain original substantive text and append precise provenance.
   - Limit each batch to 25 pages. For every finding record repaired, verified-noop, deferred with evidence, or attempted with exact failure. Do not discard a finding merely because it belongs to a large backlog.
   - Anti-patterns: guessed relationships, filler summaries, invented schema values, deleting useful fields to silence validation, adding a giant index to disguise orphan pages.
3. Verify, persist, and continue:
   - Read back every changed page through the owning MCP or the actual stored file for local repairs. Verify repaired links using the runtime's parser and target existence. Stop the affected repair class on any failed verification.
   - Run sync after content edits, then health using the explicit home. Compare the changed finding classes and graph measures with the baseline; unrelated new findings do not invalidate a verified local repair.
   - Inspect diffs and stage only the exact intentional files. Commit each verified batch. Re-run health after the commit; push when the worktree is otherwise clean and only ahead of its remote.
   - Continue with the next independently safe batch while verified progress is possible. Do not stop simply because one batch completed. End when no safe candidates remain, a blocking verification fails, or the run's actual resource limit requires a checkpoint. Record remaining candidates and evidence so the next scheduled pass resumes rather than repeats discovery.
   - Anti-patterns: pushing before sync and health, committing unrelated edits, endless retries without progress, treating a checkpoint as completion.
4. Sample page quality and improve proven rules:
   - Use `maintenance/sample_page_quality` for up to ten canonical pages, excluding raw sidecars and system taxonomy. Exclude collection `FILING.md` and `README.md` from results returned by older runtimes. Avoid the previous sample when history is available.
   - Assess each summary's substantive takeaway, standalone body, useful structure, and unnecessary storage/process narration. Reconcile the entire briefing with the latest substantive timeline evidence before summarizing; defer unresolved conflicts using the repair rules. Record path, pass/follow-up, and reason.
   - Apply narrow evidence-backed corrections; defer substantive editorial rewrites. If multiple pages demonstrate the same preventable issue, improve the owning filing/template guidance with a concrete rule and verification, using `$skillify` for skill changes. Do not generalize from one weak page.
   - Anti-patterns: treating editorial judgments as deterministic failures, mass boilerplate, claiming a sample is exhaustive, creating recurring duplicate tasks.
5. Finish or checkpoint the recurring pass:
   - Report initial and final findings, actual repairs, graph changes, sample judgments, sync/commit/push outcomes, required collection-validator outcomes, and remaining work by cause.
   - For recurring runs, leave a compact durable maintenance ledger in the selected Brain's appropriate internal operations page, using its filing rules. Include exact unresolved IDs, errors, dispositions and next actions in the ledger or a linked private Brain artifact with a verified same-basename sidecar and `raw_file` binding; temporary workspace reports must not be the sole evidence needed by the next pass. Update the existing ledger instead of proliferating pages. Keep future passes scoped to current evidence.
   - Preserve automation cadence, status, execution settings, and notification policy unless explicitly authorized to change them. When updating an automation, use the automation tool, retain an explicit verified Brain route, and read back the installed configuration.
   - Anti-patterns: stopping with only aggregate failure counts, changing schedules through template copying, exposing private evidence externally, claiming live behavior from mock-only validation.

## Anti-Patterns

- Creating missing people, deals, meeting facts, or relationships from a filename or keyword alone.
- Rewriting source material or historical claims while repairing links.
- Treating no incoming links as proof of isolation; distinguish incoming, outgoing, and fully disconnected pages.
- Silencing valid links because a parser mishandles URL escaping or external URI schemes.
- Retrying quarantined work, replaying writes, or deleting evidence without establishing the exact cause and idempotency.
- Letting maintenance change task status, priority, assignees, or external communications without separate authorization.

## Output

Give a concise outcome with counts and concrete examples. Link the detailed internal ledger or audit artifact containing changed paths, remaining findings with reasons, event IDs and proposed actions, and the ten-page sample. State verification limits and whether the pass completed or checkpointed. Report installation and tests for any upstream guidance change.
