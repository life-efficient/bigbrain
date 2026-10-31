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

Current gaps: no pre-page candidate staging, automatic identity resolution/history reconciliation, personalized draft edit endpoint, background prospecting/sending/response scheduler. Skills perform bounded human-reviewable workflows, report holds, and do not pretend these services exist.

Legacy process adapted from dealmaking-find-companies, find-executives, find-investor-profiles, build-target-list, draft-linkedin-outreach, linkedin-investor-outreach, check-messages and reply-to-linkedin-messages. Preserve identity/history/evidence checks, discard old Sheets ownership, 25-send defaults, arbitrary geographies, fixed deal offers and automatic sends.
