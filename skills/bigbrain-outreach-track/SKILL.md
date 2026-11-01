---
name: bigbrain-outreach-track
description: Review responses and template effectiveness for messages already logged in BigBrain Outreach. Use for checking replies, reconciling sent-message history or assessing outreach results. Do not use to send replies, discover prospects or approve drafts.
---

# BigBrain Outreach: Track

Review responses and template effectiveness for messages already logged in BigBrain Outreach.

## Contract Checklist

- Start from logged sent messages, recipient/channel/thread and exact text. Drafts and approvals are not sends.
- No reply requires a successful check of the correct conversation; unavailable or ambiguous history remains unresolved.
- Log evidence and actual timestamps; never infer a response from a meeting mention or page update.

## Workflow

1. Freeze the review batch:
   - Fetch `overlays/outreach/messages/due` with a fixed `as_of` cutoff, audience if requested, and bounded limit (default ten). Freeze the returned message IDs before recording checks. Read current sent logs, previous checks and response history. Use server `next_check_at` eligibility, not the newest inbox tail. Already-sent messages from paused audiences can still be due. Report the cutoff and uncovered remainder.
   - Anti-patterns: entire inbox claimed covered from a recent tail, drafts counted as sent.

2. Inspect each exact conversation:
   - Match canonical person and channel URL, then review the actual thread against the logged send. Search full relevant history for a conversation outside the recent inbox tail. Classify replied, no_reply or unavailable. Preserve response text/event time and source URL; do not call an unreadable or missing conversation no_reply.
   - Anti-patterns: name-only attribution, inaccessible thread recorded as no response.

3. Record and reconcile:
   - Call `overlays/outreach/messages/review_response` with current revision, outcome, checked_at, evidence_url, notes and response_at/response_text only for replies. Read back response_status, response_check_count and next_check_at; the server owns scheduling. First checks are due 24 hours after sending; no_reply increases the count and doubles the next interval (capped at seven days); unavailable retries after one hour without counting as a confirmed no-reply; replied clears next_check_at. Never repeatedly poll a not-yet-due conversation or overwrite timestamps to force it due. Read back appended history and person response_status, last_response_checked_at, next_check_at and response_notes; never downgrade a confirmed reply. Keep qualification separate from response status: a reply is not a qualification decision. Preserve useful response notes and source evidence rather than changing a person to a nonexistent qualification status. Ingest substantive new relationship/deal information with the owning Brain skill. Prepare a reply only if requested; the current sampler blocks another initial-contact draft on an already-contacted person/channel and provides no reply-draft persistence endpoint. Present a contextual reply as explicitly unsaved text with that limitation; never cancel or replace the original sent record to bypass deduplication. Sending it requires explicit scope and a verified logging path through the send workflow.
   - Anti-patterns: replying during read-only review, contact timestamp based on ingestion time, overwriting response evidence.

4. Evaluate observed results:
   - Report sent counts, confirmed replies, checked no-replies and unchecked/unavailable separately by template ID and sampled revision/channel. Rate denominators use reviewed sends, not all drafts or unavailable checks. Avoid causal winner claims from small or uneven samples; propose testable changes and save writing guidance as audience/template feedback when authorized.
   - Anti-patterns: declaring a winning template from tiny samples, pooling different template revisions.

## Runtime and Storage

- Verify the selected authenticated Brain and Outreach owner before any read/write. Personal Brain is canonical for this user's people, organizations and relationships; never substitute another Brain.
- Use the advertised owning Brain Outreach MCP tools for overlay reads and writes, with slash names or advertised flat aliases. Use `$find-missing-tools` if expected tools are missing; never guess a tool name, hard-code a dashboard port or bypass authentication. Read the current contracts in `references/runtime.md`.
- Canonical pages hold identity, sourced facts, contact channels and relationships. Outreach membership, audiences, review state, templates, approvals and message/response logs currently live in the overlay database. Do not claim they are mirrored to page frontmatter.
- Re-read the exact affected page/overlay record after each mutation. Use current revisions. On uncertain writes, read back before retrying; never repeat a send to repair a logging failure.
- These skills do not create a schedule or background worker. State bounded coverage and any missing source access.

## Anti-Patterns

- Creating shadow contact databases or replacing canonical Brain history with an overlay note.
- Reusing legacy Sheets, hard-coded geography, deal pitches or send quotas as current instructions.
- Treating missing access as negative evidence, fabricated tool names as capabilities, or successful writes as verified outcomes.

## Output

Batch coverage; per-person response evidence/check time and saved state; unavailable threads; template counts/rates with denominators; unsent follow-up suggestions only when requested.
