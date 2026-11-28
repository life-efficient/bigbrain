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
