# Forward cases: bigbrain-outreach-prospect

- Positive trigger: "Find five Riyadh family offices and relevant people for our Outreach audience". Select this skill, verify scope and use current Brain/overlay evidence.
- Negative trigger: "Open the Brain dashboard". Select dashboard, not this workflow.
- Ambiguous: "Do outreach". Reconcile current audience/state, ask only for missing phase/scope, never infer send authorization.
- Existing personal relationship: prior Granola meeting and matching LinkedIn URL. Read source, route to contextual follow-up, never cold introduction by default.
- Same name, different firms: hold identity; do not merge or contact.
- Existing send, uncertain logging result: inspect thread and exact saved record, repair log only, never resend.
- Missing/inaccessible conversation: classify unavailable, never no_reply.
- New unapproved person: stage candidate without a canonical page; review suggestions and linked context; approve new entity only with evidence, create through owning Brain after approval, then link/enroll and read back.
- Personalized proposed text differs from sampled draft: update_draft saves exact text and invalidates prior approval; never approve stale text or record sent to persist draft.
- Private introducer appears in Brain: useful internal context, not authorized recipient-facing disclosure.

- Exact LinkedIn match conflicts with chosen canonical page: reject the conflicting link/new duplicate; resolve identity first.
- Matching name but different identity: require recorded match-dismissal evidence before approving a new page.
- Context changed after draft approval: reconcile cited source changes and live thread before sending; never disclose private context automatically.

- Specific target organizations in audience: skip unrelated company discovery; verify target identity and qualification, then research people only at approved targets.
- Pending organization: no decision-maker expansion merely because it has a canonical page or is an audience target.
- Existing exact approved draft for qualified person: messages/ready can return it; externally send only within the user's actual authorized scope, then record_sent logs evidence.
- Repeated heartbeat before next_check_at: messages/due excludes it; no forced inbox polling.
- Unavailable conversation: one-hour retry, no increment of confirmed no-reply count; a replied record never returns to no_reply.
- Exact message text changes after approval: update_draft resets approval before messages/ready may return it again.

- Existing pending canonical person: may receive a personalized unsent draft; messages/ready still excludes it until person qualification and exact-text approval are both present. New staged person: save proposed text with candidates/update_draft before approval, hold canonical filing until person/page approval, then transfer exact text to a canonical draft with separate message approval; never create an untracked provisional page.
- Completed organization/audience research: record_discovery persists exact covered scope and the ready queue excludes that pair. Partial or authentication-blocked research is not marked complete.

- Staged candidate draft accepted as person: link approved canonical identity, copy exact draft_message into messages/update_draft, and leave canonical message approval pending until explicitly accepted. Person approval never silently approves text.

- Approve a discovered organization with no match: it stays in Organizations and enters organizations/ready without a page. A later run that selects it checks for duplicates, creates and reads back the canonical organization, links it as qualified, then researches people.
- A possible duplicate appears after approval: hold for match review, then reuse a confirmed page or file a distinct organization after resolving the match.


## Audience attachment regression cases

- Positive repair trigger: "These prospects seem unattached to an audience; fix them." Select prospecting for reconciliation, not drafting or sending. Read saved audience IDs and scoped lists before deciding what is broken.
- Correct attachment, misleading overview: 25 pending organization candidates have audience A, all appear under the Organizations audience-A filter, but the audience card shows zero person prospects. Identify a display/count issue; retain all pending states and do not recreate or approve records.
- Actual wrong audience: one of 25 intended audience-A candidates is returned only under audience B. Reconcile exact IDs, discover a supported assignment operation, preserve review state and identity holds, then read back under A. If no operation exists, report the capability gap rather than claiming repair.
- Paginated mixed batch: A has 125 rows across two pages, including 25 newly created IDs; B has another 25. Follow both cursors and verify every expected ID under the correct filter. Do not infer success from an unfiltered total of 150 or the first page.
- Canonical identity without membership: an organization page exists and is globally enrolled, but its intended audience membership is absent. Page existence is not audience attachment; inspect the canonical organization membership separately from staged candidates and person prospects.
- Browser unavailable: API records confirm audience A, but the displayed badge cannot be checked. Report verified saved membership and the unverified visual surface separately, without claiming the UI is fixed.
- Duplicate false repair: a user reports no audience while candidate A is correctly attached but hidden by a review-status filter. Inspect and clear the relevant filter; do not create another candidate or change its review state.
