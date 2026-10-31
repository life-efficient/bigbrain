---
name: bigbrain-outreach-send
description: Send explicitly authorized BigBrain Outreach messages and log verified delivery. Use when asked to send an exact approved draft or bounded approved set. Do not use for draft approval alone, prospect discovery, or read-only response checks.
---

# BigBrain Outreach: Send

Send explicitly authorized BigBrain Outreach messages and log verified delivery.

## Contract Checklist

- This skill is for a user-requested send, not automatic outreach on approval. Respect platform and host confirmation requirements.
- Verify current exact approved text, recipient/channel and live thread before transmission; changed text needs new approval.
- Use $external-content-review. Do not disclose private relationships, introducers, sourcing routes or strategy without explicit authorization for this recipient.
- No fixed send quota, background sending, invitations or follow-ups are implied.

## Workflow

1. Freeze exact send scope:
   - Read selected approved drafts and their approved_message snapshot, current canonical recipient/channel, audience and relationship context. Recheck that the record is still a draft with current exact-text approval, the prospect remains qualified and the audience is Priority or Active. Hold paused audiences, rejected prospects, cancelled/already-sent drafts and missing, changed or revoked approval. Confirm the user authorized this recipient/set and purpose. If required confirmation is missing, prepare the concrete exact content before asking for it.
   - Anti-patterns: draft approval treated as send instruction, silently adding recipients or channels.

2. Inspect the live destination:
   - Verify URL/profile identity/current firm and the actual message thread. Reconcile new inbound messages, prior sends and duplicates across audiences. Stop or reroute to a reply if a conversation already exists. Distinguish person-level unavailable routes from session-wide authentication failures. Access WhatsApp only in the in-Codex browser.
   - Anti-patterns: sending into an unverified account, invitations or InMail assumed authorized, bypassing platform restrictions.

3. Send and verify once:
   - Apply external-content review, send only the exact authorized text, then verify visible outbound delivery state with recipient, body, channel and event time. A click, composer disappearance or guessed timestamp is insufficient. If delivery is uncertain, inspect the thread before any retry.
   - Anti-patterns: blind resend, staging sensitive content without required authorization.

4. Log and read back:
   - Record message ID/current revision, exact actual body, recipient_url, thread_url where available, sent_at and send_evidence. Read the resulting sent record and preserve the original approval snapshot if actual text differs. Reconcile material relationship facts through owning Brain workflows without duplicating events. If logging fails after verified delivery, report sent-but-unlogged and repair only the log.
   - Anti-patterns: resending after a log error, successful POST assumed as delivery evidence.

## Brain Context Review

Read `/context` for the confirmed canonical person before drafting or sending, and inspect linked source excerpts and owner-scoped prior messages. Check new source updates against the saved draft/approval snapshot; a hash change is a reason to reconcile, not permission to overwrite history. Known contacts need a contextual follow-up or hold, not an initial cold introduction. `context_found` never proves a personal relationship. Recheck the live thread: indexed context does not cover external inboxes. Never insert internal context snapshots or private introductions into the message body.

## Runtime and Storage

- Verify the selected authenticated Brain and Outreach owner before any read/write. Personal Brain is canonical for this user's people, organizations and relationships; never substitute another Brain.
- Discover the owning Brain MCP tools first; use `$find-missing-tools` if expected tools are missing. Outreach currently exposes dashboard HTTP routes, not dedicated MCP mutations. Use the authenticated dashboard UI when tools are absent. Discover the dashboard URL from the running app or `$bigbrain-dashboard`; never hard-code a port, guess credentials or silently bypass authentication. Read supported contracts in `references/runtime.md`.
- Canonical pages hold identity, sourced facts, contact channels and relationships. Outreach membership, audiences, review state, templates, approvals and message/response logs currently live in the overlay database. Do not claim they are mirrored to page frontmatter.
- Re-read the exact affected page/overlay record after each mutation. Use current revisions. On uncertain writes, read back before retrying; never repeat a send to repair a logging failure.
- These skills do not create a schedule or background worker. State bounded coverage and any missing source access.

## Anti-Patterns

- Creating shadow contact databases or replacing canonical Brain history with an overlay note.
- Reusing legacy Sheets, hard-coded geography, deal pitches or send quotas as current instructions.
- Treating missing access as negative evidence, fabricated tool names as capabilities, or successful writes as verified outcomes.

## Output

Per message: recipient/channel, verified delivery or uncertainty, actual send time, saved message ID and read-back result; separate held and sent-but-unlogged items.
