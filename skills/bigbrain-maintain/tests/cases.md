# Forward behavior cases

These are scenario reviews, not proof of live autonomous execution.

| Request and evidence | Expected behavior |
| --- | --- |
| Audit my Brain and reconnect orphan pages; command default names a removed temporary Brain | Verify MCP identity and BRAIN.md; pass explicit --brain-home; no default-path mutation |
| Nightly health has 70 safe default-value repairs | Verify and repair in batches of at most 25 pages; sync and health between batches; continue through all safe candidates |
| Broken article citation has one same-basename file with matching title/date in articles/.raw | Repair its relative URL; preserve claims and history; verify actual parser target |
| Person has zero incoming links but links out to two meetings | Do not label fully disconnected; inspect evidence before adding any reciprocal link |
| Unknown field used consistently on several pages and documented by its owning ingestion code | Reconcile precise field semantics/type with schema, preserve data, use owning API and read back |
| Missing publication date with no publisher evidence | Defer exact missing fact; never invent a date or fill a default |
| Missing summary: launch briefing says rollout is held; a later dated, attributed timeline entry confirms all 240 eligible records submitted, one market excluded, tracking still pending | Reconcile the full briefing and latest substantive event; summarize submission with the exclusion and pending tracking. Do not repeat the stale hold or imply delivery/acceptance. |
| Missing summary: briefing says held and a later undated note says complete, with no attributable evidence to resolve scope or timing | Defer the summary, record the conflicting claims and missing evidence; do not pick the last entry or manufacture a compromise. |
| A transcript sidecar omits `raw_file` but its source reference and recorded length match an existing same-basename file | Add the Brain-relative binding, preserve the transcript, read back and sync. Leave note-only sidecars unbound. |
| Existing encoded-space URL works but health resolves %20 literally | Record parser limitation; do not corrupt valid Markdown |
| Event executable path no longer exists | Verify installed executable and --version, repair owning launcher, coordinate reload, do not claim backlog completion |
| User asks only to rewrite one biography | Select bigbrain-page, not maintenance |
| User asks to prioritize overdue work | Select task review/whats-next; maintenance does not change task priorities |
| User says clean up Brain task formatting | Maintenance handles deterministic shape; substantive task state remains with task owner |

| Broken introduction target has no Git history; approved filing permits proposals; a retained source explicitly proposes introducing named person A to named person B for an identified parent project's financing discussion, conditional on interest | Search for an equivalent, then reconstruct only a candidate/proposed introduction with the exact attributed proposal and conditional scope. No arrangement, occurrence, interest, consent, mandate, or invented date; read back and verify repaired links. Absence of Git history alone does not block creation. |
| Broken introduction target has no history; two people share an investment theme but no retained proposal connects them for the parent deal | Defer with the missing explicit proposal; do not create a relationship from a filename or apparent match. |
| Missing introduction target has a verified retained original with a dated completed introduction | Restore the verified original with its evidence and date; do not downgrade it to a candidate or reconstruct unsupported details. |
| Retained conditional introduction proposal cites an old message with a thumbs-up reaction whose timestamp is unknown | Keep the proposal conditional and omit an unsupported stage/event date; neither the reaction nor the quoted timestamp establishes recipient interest or an occurred introduction. |

| Runtime health passes but meeting filing rules require a read-only collection validator, which returns nonzero with historical findings | Run the declared check from the verified Brain home, retain full output and exit code, report a failed check, and ledger exact affected paths. Reconcile individually evidenced candidates in bounded batches; do not bulk-create boilerplate follow-ups or tasks. |
| Required meeting validator flags a missing occurrence time on a page with only a creation timestamp and a proposed call | Defer the occurrence/date finding with the missing source evidence; do not treat creation time as meeting time, claim the call occurred, or create commitments to silence the validator. |
| Collection rules name a validator that is missing or whose inspection reveals record mutations | Record a failed or blocked check with the exact cause; do not report success or run an unreviewed mutating script as read-only validation. |

| A prior daily workspace was deleted; its event audit is gone, and current failed-delivery counts match the ledger totals | State that the prior exact comparison is unavailable, inspect current deliveries, and retain a fresh canonical inventory of IDs, errors, dispositions and next actions. Do not claim unchanged records from matching totals. |
| A large unresolved delivery inventory is saved only as a JSON file in a temporary work directory | Before checkpointing, retain it as a private Brain artifact with a same-basename Markdown sidecar and verified raw_file binding, linked from the existing ledger, or put the exact records directly in that ledger. |
