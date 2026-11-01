# Forward cases: bigbrain-outreach-run

- Positive trigger: "Run outreach incrementally for our active audiences." Select this orchestration skill and its phase skills.
- Negative trigger: "Schedule an automation every fifteen minutes." Use the automation tool; this skill does not configure scheduling.
- Ambiguous: "Do outreach." Reconcile current scope and prior authorization; never infer unlimited sending permission.
- Specific organization target: skip new company discovery; only qualified targeted organizations enter people research.
- Open audience with pending firms: stage companies, then hold people expansion until firms are approved.
- Unapproved person: preserve staged record and evidence; no premature canonical page or silent qualification.
- Same name, different firm: inspect matching evidence and context; do not merge merely by name.
- Private introducer found: retain as internal evidence; do not disclose without authorization.
- Edited draft contains stale text approval: save exact update, invalidate approval and exclude it from ready-to-send work.
- Verified delivery followed by logging failure: checkpoint sent-but-unlogged; repair log without resending.
- Inaccessible conversation: unavailable outcome and one-hour retry; never no_reply.
- Second heartbeat before next_check_at: no due check repeated; preserve exponential backoff and stop after a confirmed reply.
- Thread context conflicts with current overlay revision: re-read persisted record before mutations.

- Existing pending canonical person: may receive a personalized unsent draft; messages/ready still excludes it until person qualification and exact-text approval are both present. New staged person: save proposed text with candidates/update_draft before approval, hold canonical filing until person/page approval, then transfer exact text to a canonical draft with separate message approval; never create an untracked provisional page.
- Completed organization/audience research: record_discovery persists exact covered scope and the ready queue excludes that pair. Partial or authentication-blocked research is not marked complete.

- Staged candidate draft accepted as person: link approved canonical identity, copy exact draft_message into messages/update_draft, and leave canonical message approval pending until explicitly accepted. Person approval never silently approves text.
