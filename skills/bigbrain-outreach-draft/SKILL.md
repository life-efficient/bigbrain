---
name: bigbrain-outreach-draft
description: Prepare unsent message drafts for qualified BigBrain Outreach prospects using audience templates, Brain relationship context and saved feedback. Use for drafting outreach, revising a proposed message, or reviewing and approving saved drafts. Do not use to discover prospects, send messages, or check responses.
---

# BigBrain Outreach: Draft

Prepare unsent message drafts for qualified BigBrain Outreach prospects using audience templates, Brain relationship context and saved feedback.

## Contract Checklist

- Only qualified prospects in Priority or Active audiences can produce drafts. Confirm a personal contact route for the intended channel.
- Read relationship history and active feedback before composing; preserve template revision attribution.
- Approval belongs to the exact displayed text. Draft approval never means sent and never independently authorizes an external transmission.

## Workflow

1. Reconcile the recipient:
   - Read the current person, organization, audience, fit review, contacts, prior messages and relevant Brain interactions. Inspect the live thread where authorized. Known relationships need contextual follow-up; ambiguous identity, contact route or unavailable history stays held.
   - Anti-patterns: cold introduction to a known contact, duplicate initial outreach.

2. Choose a template and compose:
   - Read active audience/channel templates, saved annotations and prior outcomes. Sample once with a stable message ID; retries keep the original sample and template revision. Apply evidence-supported relevance and feedback without inserting internal notes. Use $external-content-review for recipient-facing text; private introducers, relationships and strategy require explicit disclosure authorization.
   - Anti-patterns: template shopping by repeated resampling, invented personalization, leaking internal context.

3. Persist reviewable text or report the editing gap:
   - Read back the sampled draft and compare it character-for-character with the proposed message. The current sampler stores the template body unchanged and has no draft-edit endpoint. If personalized text differs, present it for review in chat and explicitly report it is not the saved draft; do not approve stale template text or misuse the sent-log endpoint to persist a draft. Request approval only for a concrete exact draft when requested, and record approval through the overlay only after the user accepts that exact saved text.
   - Anti-patterns: claiming personalization persisted when it did not, marking an unsent message sent.

4. Verify the handoff:
   - Read back message ID, channel, exact text, sampled template/revision and approval state. Leave external sending to $bigbrain-outreach-send with explicit send scope.
   - Anti-patterns: automatic send after approval, unsupported scheduler claims.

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

Person/channel; exact proposed and saved draft if different; template attribution; relevant context used without unauthorized disclosure; approval state; any editing or history blocker.
