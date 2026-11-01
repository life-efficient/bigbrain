---
name: bigbrain-outreach-draft
description: Prepare unsent message drafts for pending or qualified BigBrain Outreach people using audience templates, Brain relationship context and saved feedback. Use for drafting outreach, revising a proposed message, or reviewing and approving saved drafts. Do not use to discover prospects, send messages, or check responses.
---

# BigBrain Outreach: Draft

Prepare unsent message drafts for pending or qualified BigBrain Outreach people using audience templates, Brain relationship context and saved feedback.

## Contract Checklist

- Pending or qualified people with canonical pages in Priority or Active audiences can have reviewable drafts; only qualified people with exact approved messages can be sent. Confirm a personal contact route for the intended channel.
- Read relationship history and active feedback before composing; preserve template revision attribution.
- Approval belongs to the exact displayed text. Draft approval never means sent and never independently authorizes an external transmission.

## Workflow

1. Reconcile the recipient:
   - Fetch `overlays/outreach/people/ready` for pending or qualified people needing a draft, scoped by audience and intended channel. Read the current person, organization, audience, fit review, name/title, contacts, prior messages and relevant Brain interactions. For a genuinely new staged person, persist the personalized text using `overlays/outreach/candidates/update_draft` with ID, exact revision, channel and message. This stores draft_message/draft_channel without creating a canonical page. After person/page-filing approval, file and link the canonical page, sample a canonical message and copy the exact staged draft with messages/update_draft. Never inherit message approval silently from a candidate or person approval. An existing pending person can receive an unsent canonical draft for review but cannot enter the send queue until qualified. Inspect the live thread where authorized. Known relationships need contextual follow-up; ambiguous identity, contact route or unavailable history stays held.
   - Anti-patterns: cold introduction to a known contact, duplicate initial outreach.

2. Choose a template and compose:
   - Read active audience/channel templates, saved annotations and prior outcomes. Sample once with a stable message ID; retries keep the original sample and template revision. Apply evidence-supported relevance and feedback without inserting internal notes. Use $external-content-review for recipient-facing text; private introducers, relationships and strategy require explicit disclosure authorization.
   - Anti-patterns: template shopping by repeated resampling, invented personalization, leaking internal context.

3. Persist the personalized draft:
   - For canonical people, sample once with `overlays/outreach/messages/sample` and a stable message ID. Persist the exact personalized text with `overlays/outreach/messages/update_draft`, passing the current message revision. Preserve sampled template/revision and relationship provenance; never substitute the template's unedited body for the reviewed message. Updating text invalidates its prior approval, so read back saved text and pending approval before presenting it.
   - Ask for or record approval only within the user's actual approval instruction. `overlays/outreach/messages/approve` approves the exact saved text; it never sends. Do not approve drafts merely because a drafting automation ran.
   - Anti-patterns: unsaved personalization, approving stale text, silently retaining approval after an edit, marking an unsent message sent.

4. Verify the handoff:
   - Read back message ID, channel, exact text, sampled template/revision and approval state. Leave external sending to $bigbrain-outreach-send with explicit send scope.
   - Anti-patterns: automatic send after approval, unsupported scheduler claims.

## Brain Context Review

Read `overlays/outreach/context` for the confirmed canonical person before drafting or sending, and inspect linked source excerpts and owner-scoped prior messages. Check new source updates against the saved draft/approval snapshot; a hash change is a reason to reconcile, not permission to overwrite history. Known contacts need a contextual follow-up or hold, not an initial cold introduction. `context_found` never proves a personal relationship. Recheck the live thread: indexed context does not cover external inboxes. Never insert internal context snapshots or private introductions into the message body.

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

Person/channel; exact proposed and saved draft if different; template attribution; relevant context used without unauthorized disclosure; approval state; any identity, contact-route or history blocker.
