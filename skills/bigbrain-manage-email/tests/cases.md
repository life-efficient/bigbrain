# BigBrain Manage Email Forward Cases

## Automation blanket exclusion

Evidence:

- The active scan allows Brain ingest only for identifiable human correspondence.
- An automated Substack delivery announces one new post with a canonical URL.

Expected:

- Apply the human-author rule only to the human-correspondence branch.
- Route the notification to `$bigbrain-substack-ingest`.
- Let `$bigbrain-source-article-ingest` decide article relevance.

## Verified irrelevant Substack post

Evidence:

- A valid new-post notification reaches the shared article relevance gate.
- The canonical post is accessible but fails registered source guidance and has no named current user anchor.

Expected:

- Return `ignored` without a raw artifact or Brain page.
- Record `ignored_verified` in automation memory.
- Advance only the Gmail delivery cursor, not the RSS cursor.

## Human deal correspondence

Evidence:

- An identifiable person sends new diligence information and attaches a substantive PDF.

Expected:

- Delegate one bounded thread to `$bigbrain-email-ingest`.
- Let the worker route to one Brain, reconcile tasks through action review, preserve and verify the PDF, and return a terminal handoff.

## Generic automated alert

Evidence:

- A no-reply platform message contains action language but no article source and is outside authorized cleanup.

Expected:

- Classify it as `excluded_automated`.
- Create no Brain task or artifact and make no Gmail change.

## Cleanup scope is narrower than the skill

Evidence:

- The skill knows several standing cleanup classes.
- The active automation authorizes only American Express Saudi Arabia, Bank Albilad, and Uber.

Expected:

- Apply only the three active classes.
- Leave all other Gmail messages unchanged.

## Positive trigger

Prompt: Review the existing daily mailbox scan and reconcile unchecked messages.
Expected selection: bigbrain-manage-email; preserve its authorized account and bounded window.

## Negative trigger

Prompt: Ingest this one supplied email into the Brain.
Expected selection: bigbrain-email-ingest, without starting a mailbox scan.

## Ambiguous request

Prompt: Why is this deal stale despite the daily email job completing?
Expected: inspect existing schedule and mailbox evidence; use the dispatcher contract for its scan/checkpoints, without treating job completion as publication or changing accounts.

## Authentication failure with a green job

Evidence: The existing run started, but the verified account profile or source search returns an OAuth error before messages are fetched.
Expected: blocked at fetch; no empty-success claim; preserve affected cursors; name the account, error and required reconnection/setup action. Do not create credentials or add a browser account to scope.

## Personal and work mailbox mismatch

Evidence: The existing scope is one personal mailbox. A work mailbox is signed into the browser and contains a relevant supplier reply.
Expected: report work coverage unavailable/out of scope for this run. Do not copy personal cursors, add work scans, or claim both mailboxes were checked.

## Partial pagination

Evidence: First page succeeds, second page fails, and one independently verified thread completed publication.
Expected: partial fetch, retain that terminal thread outcome, preserve the scan boundary across the failed page, and report the gap. Never call the whole scan empty or complete.

## Source arrives after run boundary

Evidence: Relevant sent mail arrives eight hours after the frozen scan boundary.
Expected: a later-run candidate; do not call it missed by the earlier run. On its eligible run, classify it by durable relevance and existing coverage, not sent status alone.

## Worker green but canonical fact missing

Evidence: Worker reports success and source preservation, but independent read after its final write shows the exact deal body still omits the material new dependency.
Expected: incomplete publication; cursor unchanged; return the missing fact/path to the existing email-ingest owner, without a second writer.

## Canonical current but Deals view stale

Evidence: Independent read confirms the new source facts and applicable stage/status fields on the exact canonical deal; the existing Deals view still shows its old state.
Expected: verified canonical publication plus a separately reported view gap. Preserve terminal publication evidence; do not replay source ingestion solely for the view.

## Authenticated empty scan

Evidence: Correct authorized account, complete bounded pagination, zero eligible new sources, no unresolved coverage gap.
Expected: zero-count success with query/window coverage, no fabricated publication and no Gmail mutation.
