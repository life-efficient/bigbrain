# Email run evidence

Keep this compact record in the existing automation memory, without bodies or MIME payloads. It records evidence, not a second ingestion ledger.

| Stage | Required evidence | Insufficient evidence |
| --- | --- | --- |
| Trigger | Existing schedule ID/runtime, run ID and actual start; expected slot if available | ACTIVE flag, green job result, current clock alone |
| Fetch | Verified mailbox identity, frozen boundary/query, pagination completed, source IDs and arrival times | Tool listed, browser signed into a different account, first page only |
| Processing | Mailbox/thread/message key, classification, delegated outcome and unresolved reason | Worker launched, sent label alone, generic summary |
| Publish | Exact owning Brain and canonical path; independent read after final write confirms source facts in current body and applicable structured fields | Worker success, mutation acknowledgement, old timeline alone |
| View | Existing Deals view/overlay inspected when relevant; compare its fields with canonical state | Assuming canonical write proves a particular view refreshed |

Keep a mailbox/thread/message-qualified checkpoint. Legacy cursors without mailbox identity must be reconciled to their verified account; never copy them to another account or reset them for a broad backfill. A run-level boundary must not skip failed pages. Verified terminal per-thread outcomes can remain committed independently.

A worker that preserves a source but omits its material canonical update has a publication gap. Leave that item incomplete and pass the exact missing fact/path back through the existing email-ingest owner. Do not create a second canonical writer. If canonical publication is verified and only the Deals view is stale, record the view gap separately and do not replay ingestion solely to refresh the view. No-op evidence must identify already represented source facts, not just a matching title.

An empty successful scan requires authenticated scope and complete bounded pagination. Authentication/capability failure, wrong account, truncated coverage, failed source retrieval and failed canonical verification must be reported as blocked or partial, with stage/error, verified work, preserved cursor scope and a concrete next action. An available signed-in account is not authorization to add it to the scan. Do not provision credentials, change schedules, add writers or broaden backfills during routine reconciliation.

When diagnosing freshness, trace at least one relevant actual source through these stages and compare the exact page the user sees. Preserve unknown evidence explicitly, including last-good-run uncertainty. A source arriving after the frozen boundary is a later-run candidate, not a demonstrated miss. None of this changes existing human/article relevance or Gmail mutation authorization.
