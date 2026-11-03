---
name: bigbrain-outreach-run
description: Run one bounded incremental pass of Personal Brain's Outreach workflow across discovery, drafting, authorized sending and due response checks. Use for end-to-end outreach runs or an existing outreach heartbeat. Do not use to configure automations, override approvals or run a single explicitly requested phase instead of its dedicated skill.
---

# BigBrain Outreach: Run

Run one incremental Outreach pass using durable Personal Brain records and the current chat's instructions.

## Contract Checklist

- Verify Personal Brain and the authenticated Outreach owner; never substitute another Brain or use chat history as a replacement for persisted state.
- Use existing MCP selectors, revisions and stable IDs; no new buttons, scheduler, work-claim service or parallel send workers are required by this skill.
- Work only within authorized audience and sending scope. Candidate/page/qualification/text approvals are distinct decisions. Keep exact approval attached to saved message text.
- No automation or send authorization is created merely by invoking this skill. Preserve any established authorization and platform requirements without unnecessary repeated confirmation.

## Workflow

1. Reconcile the incremental scope:
   - Read the current chat's checkpoint and `overlays/outreach/get`, then current audiences and relevant records through the selectors in `references/runtime.md`. Freeze a bounded set of record IDs and a response-check as_of cutoff. Default to a small batch that can finish in this run; disclose remainder instead of claiming full coverage. Repair uncertain prior writes/delivery before starting new sends.
   - Anti-patterns: assuming a previous conversational summary is current state, duplicate initial contacts, resending after a log error, offset pagination across a queue being mutated.

2. Discover organizations and people:
   - Use $bigbrain-outreach-prospect. For audiences without named target organizations, find and stage suitable companies for approval. For target_organization_slugs/direct_people audiences, skip unrelated company discovery but verify the targets' actual identity and qualification. Fetch organizations/ready and choose approved organizations for people research. For an approved candidate with no page, follow the prospect skill to check for duplicates, create or reuse the owning Brain organization page, and link it before looking for people. The first approval covers organization qualification. Stage names, titles, company context, sourced personal contacts and fit evidence; match existing Brain pages and inspect relationship history before filing new entities after approval. Record completed company/audience research with organizations/record_discovery and scope notes so the next run advances incrementally. Do not mark blocked or partial research complete. New staged people can receive a persisted candidate draft via candidates/update_draft before person approval. Canonical person filing still waits for person approval; after linking, transfer the exact proposed text into a canonical draft and obtain separate exact-message approval.
   - Anti-patterns: company targeting treated as company approval, unapproved people becoming canonical pages, weakened location criteria to fill a batch, guessed contacts.

3. Draft and send eligible work:
   - Fetch people/ready for canonical pending or qualified people and use $bigbrain-outreach-draft to sample once and save personalized text with messages/update_draft. Preserve templates, feedback and internal context; re-read exact saved text and pending approval. Fetch messages/ready and use $bigbrain-outreach-send only for qualified people with exact approved drafts inside the user's established send scope. Verify live identity/conversation and delivery, then record_sent and read back. A record_sent MCP call logs delivery and never actually sends.
   - Anti-patterns: self-approving a drafting batch, unsaved personalization, approval surviving text changes, contacting beyond authorized scope, calling the log endpoint as a send action.

4. Check due responses and leave a checkpoint:
   - Fetch messages/due at the fixed cutoff and use $bigbrain-outreach-track. Record replied/no_reply/unavailable with evidence, actual times and notes, then read back person response state and next_check_at. Respect exponential backoff and stop polling confirmed replies. Update substantive canonical context only through owning Brain workflows. Leave a compact checkpoint with processed IDs, holds, errors, remaining work and earliest next check. A recurring caller should stay quiet for unchanged non-actionable state; raise replies, failures and decisions needing the user.
   - Anti-patterns: unavailable access recorded as no reply, polling before next_check_at, replacing qualification with a response status, hidden partial failures, unsolicited follow-up sending.

## Anti-Patterns

- Recreating an approved candidate, canonical page or message because a previous response was uncertain.
- Copying private Brain context, introducers, sourcing routes or instructions into outbound messages.
- Treating recurring invocation as unlimited search or sending authority.
- Building parallel independent send runs without reconciling the exact same records and live conversations.

## Output

A compact incremental checkpoint: audiences and record IDs processed; saved discoveries/drafts; externally verified sends and log read-back; replies and next-check times; held approvals; errors and source gaps; unprocessed remainder. Do not report sends from drafts or approvals. No routine notification is needed for unchanged non-actionable state when the automation caller requests quiet operation.
