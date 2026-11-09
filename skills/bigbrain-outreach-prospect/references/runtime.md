# Outreach MCP runtime

Use the selected authenticated Personal Brain MCP server. Discover the actual advertised slash names or their flat aliases; never invent method names. `overlays/outreach/get` returns configuration, schemas and queue counts, not complete record arrays; use list and work-selector tools for records. List tools support `{limit,cursor,audience_id?,status?}` with a maximum limit of 100; follow returned pagination and re-read after writes. Confirm the exact tool schema before passing optional fields.

## Work selectors

- `overlays/outreach/audiences/list`: criteria, status, templates/context references and target organizations. Nonempty target_organization_slugs selects direct_people discovery; absent targets selects organization discovery. Canonical target existence is not approval.
- `overlays/outreach/candidates/list`: staged discoveries and explicit match decisions.
- `overlays/outreach/organizations/list` and `organizations/ready`: enrolled organizations and qualified organization/audience pairs eligible for people research. An approved candidate without a page returns candidate_id, candidate_revision, name, source_url, fit_reason, location, matches and segment_values with page_slug:null. When selected for research, check identity, file or reuse the canonical organization and link it before looking for people.
- `overlays/outreach/organizations/record_discovery`: `{page_slug,audience_id,expected_revision,checked_at,notes}` records completed people-research scope per organization/audience. Use discovery_revision from organizations/ready, zero for the first marker; ready excludes completed pairs. Never mark blocked/incomplete research complete. `organizations/discovery_history` reads these markers and revisions.
- `overlays/outreach/people/list` and `people/ready`: canonical people, title/company/contact context and audience-specific qualification; ready selects pending or qualified canonical people needing a draft, optionally scoped by channel. Pending people can receive drafts for review but cannot enter messages/ready until qualified.
- `overlays/outreach/messages/list`: drafts/sent/cancelled messages with exact text, delivery/approval/response state, notes, history and next_check_at.
- `overlays/outreach/messages/ready`: exact approved draft messages for qualified people and active/Priority audiences. Returned eligibility does not authorize additional recipients, channels or unapproved text.
- `overlays/outreach/messages/due`: `{as_of?,limit,cursor,audience_id?}` returns sent, unreplied messages whose next_check_at is due, including messages from paused audiences. Legacy sends use the tool's fallback due time. Freeze selected IDs before mutations so offset pagination does not skip work when rows leave the queue.
- `overlays/outreach/context`: `{page_slug}` returns cited canonical and explicitly linked excerpts, owner-scoped outreach history, coverage warnings, snapshot_id and as_of. Page existence or context_found never proves prior personal contact. External conversations still need checking.

## Writes

- `overlays/outreach/audiences/create` and `audiences/update`: audience criteria and supported target_organization_slugs; updates require current revision.
- `overlays/outreach/candidates/create`: `{id?,kind:'people'|'organizations',name,audience_id,source_url,fit_reason,role?,organization_name?,location?,contact_channels?:[{channel,value}]}`. Stable IDs make identical retries safe.
- `overlays/outreach/candidates/update_draft`: `{id,expected_revision,message,channel}` saves a staged person's draft_message/draft_channel before canonical page approval. After person approval and canonical filing/linking, sample a canonical message then use messages/update_draft to copy exact staged text; separate message approval is required. Never create a provisional canonical page just to save a draft.
- `overlays/outreach/candidates/resolve`: `{id,expected_revision,decision:'link'|'approve'|'approve_new'|'reject',resolution_note?,page_slug?,match_dismissal_note?}`. Use the correct canonical kind when linking. A resolution note is required for people. For organization candidates, approve is accepted and qualifies the candidate without creating a page. Supply match_dismissal_note if approving despite a possible match, or link to the verified existing page. Link an already approved candidate using its current revision and the verified canonical slug; qualification carries through. Exact personal-contact collisions block new duplicate identity; other suggested matches need recorded dismissal evidence.
- `overlays/outreach/entities/enroll`, `entities/review`, `affiliations/upsert`, `prospects/add`, `prospects/review`: enroll known canonical entities, record sourced affiliations and qualify organizations/people using the advertised schemas. Identity linking is not qualification.
- `overlays/outreach/templates/create` and `templates/update`: audience/channel templates; preserve sampled revisions when later edited.
- `overlays/outreach/messages/sample`: `{id,prospect_id,channel}` samples an active template once for a pending or qualified canonical person; the initial body is the unchanged template body.
- `overlays/outreach/messages/update_draft`: `{id,expected_revision,message}` saves exact personalized text for an unsent draft, preserves template attribution and invalidates approval when text changes.
- `overlays/outreach/messages/approve`: `{id,expected_revision}` saves approved_message and approval context; never transmits a message.
- `overlays/outreach/messages/record_sent`: `{id,expected_revision,message,recipient_url,thread_url?,sent_at,send_evidence}` records externally verified delivery, not an instruction to send. Read exact saved state after mutation.
- `overlays/outreach/messages/review_response`: `{id,expected_revision,outcome,checked_at,evidence_url,notes?,response_at?,response_text?}`. Outcome replied/no_reply/unavailable. Preserve exact evidence and actual event times.
- `overlays/outreach/messages/cancel`, `annotations/create`, `annotations/update_status`: use advertised schemas. Never cancel a sent record to bypass deduplication or use a send log as draft storage.

## Response backoff

A verified send sets next_check_at to sent_at +24 hours and response_check_count to zero. Each confirmed no_reply increments the count and schedules checked_at + min(24 hours * 2^count, seven days). Unavailable access schedules a one-hour retry without adding a no-reply count. Confirmed reply stops polling by clearing next_check_at; later unavailable/no-reply checks cannot downgrade it. Read the returned values rather than independently recalculating them in chat. Qualification state and response state are separate. Person rows expose response_status, last_response_checked_at, next_check_at and response_notes aggregated from their saved message history; verify those fields after recording response evidence.

## Canonical handoff and evidence

Candidate staging and explicit match resolution are supported. Approval for a new entity creates no canonical page by itself. Use the owning Brain page workflow only after approval, save sourced personal contact channels there, re-read, then explicitly link its canonical slug and verify enrollment/affiliations. Candidate page_slug is the canonical foreign key; overlay records are not mirrored into page frontmatter.

Drafts preserve brain_context and approvals preserve approved_brain_context separately from outbound text. Reconcile changed evidence and live threads before sending; never include internal connections or snapshots in recipient-facing text without explicit authorization. On uncertain writes, inspect candidate/page/enrollment/message state before retrying. Never resend because logging failed.

No automation is created by these skills or MCP calls. A recurring caller can invoke the run skill in the same chat, using these durable records to perform incremental work. Follow-up draft creation beyond initial-contact deduplication still needs an advertised supported path; never mutate an old sent message into a new draft.

Legacy process adapted from Dealmaking discovery, profile enrichment, outreach and response skills. Preserve identity/history/evidence checks; discard old Sheets ownership, fixed send quotas, arbitrary geographies, static pitches and implicit sending.


## Audience attachment verification

Freeze each batch's exact audience ID, display name and pre-existing candidate IDs. After each mutation, find the affected ID in the relevant audience-filtered list and verify its persisted audience and review state. At completion, follow all `next_cursor` pages and reconcile all batch IDs, not just totals or a sample. Report staged organizations separately from canonical people/prospects: these are different records and may feed different UI counts.

For a visible overlay handoff or an attachment complaint, verify both the Organizations/People audience filter and the Audiences overview. Correct row labels plus correct filtered membership establish attachment; an overview that counts only person prospects can still be misleading. Never approve candidates, create canonical pages, or duplicate existing rows to compensate for a display/count defect. Diagnose the owning layer and keep any UI repair separate from data repair. A genuine wrong or missing audience requires a discovered supported assignment operation, preserved review/identity state, and exact audience-scoped read-back after repair. If no such operation is advertised, surface that limitation rather than guessing one.
