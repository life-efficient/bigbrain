# Current Outreach runtime

Use the selected authenticated dashboard's Outreach UI or advertised owning tools. The app implements these relative routes under `/api/overlays/outreach`; this is a contract reference, not permission to bypass the app's authentication. Never call guessed MCP methods.

- GET root: audiences, organizations, people, prospects, templates, messages, annotations, revisions and stats.
- POST `/entities/enroll`: `{page_slug}` existing canonical entity only.
- POST `/affiliations`: `{person_slug, organization_slug, role, source_url, status, expected_revision?}`; preserve current revisions for updates.
- POST `/prospects`: `{audience_id, page_slug, fit_reason, source_url}` existing canonical person only.
- POST `/entities/review`: `{page_slug, expected_revision, status, review_note?}` organizations only; status pending/qualified/rejected.
- POST `/prospects/review`: `{id, expected_revision, status, review_note}`; status pending/qualified/rejected.
- POST `/messages/sample`: `{id, prospect_id, channel}` stable client-generated UUID; samples an active template once, stores exact template body, no personalized text input.
- POST `/messages/approve`: `{id, expected_revision}` preserves approved_message/approved_at; never sends.
- POST `/messages/sent`: `{id, expected_revision, message, recipient_url, thread_url?, sent_at, send_evidence}` records a verified external send, does not perform transmission.
- POST `/messages/review`: `{id, expected_revision, outcome, checked_at, evidence_url, notes?, response_at?, response_text?}` outcome replied/no_reply/unavailable.
- POST `/messages/cancel`: inspect current UI contract; never cancel a verified send to replace history.
- Read current annotations and applicable_feedback through the payload and use the feedback UI for persisted guidance.

Candidate staging and explicit match resolution are supported. Relationship context is bounded indexed evidence with source links and snapshots, not automatic identity or familiarity judgment. Current gaps: personalized draft edit endpoint and background prospecting/sending/response scheduler. Skills perform bounded human-reviewable workflows, report holds, and do not pretend these services exist.

Legacy process adapted from dealmaking-find-companies, find-executives, find-investor-profiles, build-target-list, draft-linkedin-outreach, linkedin-investor-outreach, check-messages and reply-to-linkedin-messages. Preserve identity/history/evidence checks, discard old Sheets ownership, 25-send defaults, arbitrary geographies, fixed deal offers and automatic sends.

## Candidate and context schema

- GET root includes `candidates` and `candidate_schema`: owner-scoped research records without canonical pages, live match suggestions with reasons, approval/link history and revisions.
- POST `/candidates`: `{id?,kind:'people'|'organizations',name,audience_id,source_url,fit_reason,role?,organization_name?,location?,contact_channels?:[{channel,value}]}`. Stable IDs make identical retries safe; new evidence is not a reason to duplicate a candidate.
- POST `/candidates/resolve`: `{id,expected_revision,decision:'link'|'approve_new'|'reject',resolution_note,page_slug?,match_dismissal_note?}`. Link requires the correct canonical kind and evidence; a personal contact collision blocks a different identity. New-page approval requires explicit dismissal evidence for suggested matches and refuses an exact existing personal channel.
- Approval remains `approved` with no page. After approval, use the owning Brain page workflow, save sourced contact channels there, re-read, then link that canonical path. The dashboard link action enrolls the canonical page and adds people as pending audience prospects when the audience is not paused. Identity linking never silently qualifies a prospect. Canonical affiliations require their own sourced action.
- GET `/context?page_slug=...`: cited page and linked-history excerpts, owner-scoped prior outreach, coverage warnings, `snapshot_id` and `as_of`. Absence is not proof of no relationship or contact. Review exact source evidence; context_found is not a direct-relationship claim. Sampled drafts store brain_context and approval stores approved_brain_context; these are internal provenance, never outbound content.
- No canonical page is created by staging, match discovery, approval or the context read. A candidate's page_slug is the explicit canonical foreign key once linked; overlay records are not mirrored page frontmatter.

Retry boundary: link persistence can succeed before enrollment finishes. Read candidate and target enrollment before repair; retry supported enrollment/add-prospect operations instead of creating another page/candidate or assuming a failed response rolled back identity resolution.
