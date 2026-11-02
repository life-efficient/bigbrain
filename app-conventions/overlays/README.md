# Overlays

Overlays are optional workflows layered on top of the Big Brain platform. The
platform owns shared page, graph, identity, database, audit, and dashboard
infrastructure. An overlay owns its workflow, overlay records, API contract,
skill, and dashboard experience.

## Boundary

- Keep overlay domain logic and overlay storage under `src/bigbrain/overlays/`.
- Keep overlay dashboard code under `src/dashboard-client/overlays/`.
- Keep each overlay's panel in its own module. The shared overlay shell may
  compose panels, but it must not move their workflow state into the platform
  dashboard.
- Keep overlay records scoped by Brain and keyed by overlay. Never add
  overlay fields to canonical page Markdown merely to make a workflow visible.
- Route overlay API requests through `/api/overlays/<id>/...` and keep the
  overlay implementation responsible for its payload and mutations. The
  dashboard server should only provide the platform routing boundary.

## Navigation

- Graph and Explorer are platform navigation and may appear in the primary
  header.
- Overlays are secondary workflows. Their only primary-shell entry point is
  the `Overlays` button and its menu.
- Do not append enabled overlays to the header `views` array, add overlay
  chips, or expose an overlay shortcut as a platform navigation tab.
- An overlay shortcut may open an enabled overlay panel, but it must be
  registered and handled inside the overlay shell.

## Adding an overlay

1. Add the domain and storage implementation under `src/bigbrain/overlays/`.
2. Add the dashboard panel under `src/dashboard-client/overlays/`.
3. Register only metadata and overlay-owned endpoints in the overlay
   registry.
4. Add the panel and enablement behavior to the shared overlay shell.
5. Add a boundary test proving the platform dashboard does not import the
   panel, own its storage, or add its label to primary navigation.

## Outreach

Outreach lives at `/overlays/outreach`, with Audiences, People, Organizations,
Review queue and Activity views.
Display audiences as a single-column list of full-width cards at every viewport size.
Sort starred audiences first, then by descending prospect count, then alphabetically.
Keep the saved star toggle visible on collapsed cards as a separate icon button
that does not expand the card; expose its pressed state and accessible name.
Cards show name, prospect count and a shared small star icon button on one title
row, with the description below. Clicking a card opens criteria, templates and
management actions in the shared page sidecar. Keep the list height stable; star actions
do not open the panel. Escape or the close button dismisses the panel.
Keep title, tabs, view filters and the add action in one compact header, wrapping
only when the available width requires it. Omit standalone Feedback and Refresh
buttons; text annotations retain their contextual feedback actions.
Keep the header and counts fixed above each list. The
workspace fills the available height; only the audience, prospect or message
list scrolls, including when cards expand beyond the viewport.
Keep its panel, styles, HTTP adapter and domain logic in the overlay directories.
Audience definitions and prospect review decisions use the existing overlay
store, scoped to the current Brain and member (or local owner). Reading the
overlay must never create records. Seed audiences only through an explicit write
for the selected Brain, never through hardcoded personal defaults in the app.

Audiences hold a name, description, inclusion and exclusion criteria, a reason
to connect, channel and active/paused state. LinkedIn is the initial channel.
Pausing stops new prospect additions while retaining existing review history.
Schedules, discovery execution and sending are separate future capabilities;
do not display controls that suggest they already run.

Prospects reference canonical people pages, with audience membership, fit
evidence, source link, discovery date and a pending/qualified/rejected decision.
One person can match several audiences. Deduplicate each audience/person pair
and retain a single canonical person identity. Qualification is a fit decision,
not permission to contact someone and not evidence of a sent message.
Reviewers can reopen a decision and save a review note. Show unavailable people
explicitly rather than removing their queue history or qualifying stale records.

Writes reject stale revisions. Failed forms preserve their drafts; refresh the
record before retrying a conflicting edit. Use shared accessible dropdown and
dialog primitives. Test persistence, member isolation, duplicate additions,
concurrent reviews and rendered keyboard interactions with synthetic people.

### Prospect discovery and canonical records

Treat search results as research leads until identity, current role and audience
fit are supported. Verify the person's own professional location separately from
an employer's headquarters or office address. Record source URLs and observation
dates, distinguish current from former roles, and retain material uncertainty.

Before adding a verified prospect to the pending review queue, search the selected
Brain for the person and employer using names, aliases and exact public profile
URLs. Reuse canonical matches. Create a verified employer under `organizations/`
and a person under `people/` when no matching page exists. Link the person's
current role to the organisation with a relative Markdown link and link back from
the organisation's key-people section. Store verified professional contact
identities in the person's structured `contact_channels`. Do not invent a firm
or merge unrelated confidential family offices under one generic organisation.

Keep durable person and company facts in their canonical pages. Audience fit,
review decisions, drafts and message activity belong in the overlay. A person
receives a page before queue enrollment, not only after being contacted. A role
change updates current affiliation without erasing earlier roles or outreach.

The current enrollment guard requires an existing canonical person, and message
preparation prevents another non-cancelled first contact for the same person
slug and channel across audiences. These checks do not establish global identity
or replace history reconciliation. Before fresh contact, check available legacy
outreach ledgers and the current channel conversation by exact profile identity
and name; unresolved history remains a review gap, not evidence of no contact.
Affiliation evidence and external-history checks remain review responsibilities.
Discovery or qualification never authorizes automatic
sending, and an ambiguous send must be reconciled before any retry.

### People and organizations

Canonical people and organization pages remain the source for entity titles,
summaries and durable facts. Outreach membership is a page-scoped overlay record,
keyed by the canonical page slug and isolated by Brain and owner. Do not duplicate
entity descriptions or add workflow tags to canonical Markdown. A person can be
enrolled independently of an audience; adding a prospect also enrolls that person.
Backfill legacy prospect membership only through an explicit migration write,
never as a side effect of reading the dashboard.

Affiliations explicitly connect an enrolled person to an enrolled organization,
with a source URL and optional role context. Never infer employment from arbitrary
Markdown links. Preserve former affiliations when someone changes roles, and
reject stale updates. Directories hydrate canonical page content on read, show
unavailable pages explicitly, and link to the ordinary Brain page. Organizations
show associated people so prior contact can be reviewed across colleagues.
Membership and affiliation do not qualify a person or authorize outreach.

### Templates and activity

Each audience can have multiple named, channel-specific message templates.
Templates can be edited or paused. Preparing a message samples uniformly from
active templates matching that audience and channel. Persist the selected draft
with an idempotent request ID, canonical person link and immutable template ID,
revision, name and body snapshot. Retrying preparation must not sample again.
Never modify an old draft or sent-message attribution when a template is edited.

The Activity view keeps drafts, cancelled drafts, confirmed sent messages and
response reviews. Prevent duplicate initial-contact drafts across audiences for
the same person and channel. Cancelling an unsent draft preserves its history
and permits a replacement. A confirmed send cannot be cancelled or rewritten.

Record sent captures an outreach message already sent elsewhere; it does not
send anything. Record the channel, recipient address/profile, exact final text,
sent timestamp, conversation link when available and confirmation evidence.
Keep the original template snapshot distinct from the actual personalized text.
Require confirmation before counting a draft as sent. Repeated identical logs
must not create duplicate sends or inflate effectiveness metrics.

Response review uses the recorded person, channel, message and conversation to
check for a reply. Append dated, evidence-backed reviews. Distinguish unchecked,
no reply observed and replied; an unavailable check is not proof of no reply.
Preserve a confirmed reply through later failed checks. Manual reviews are
supported here; there is no automatic inbox polling in this increment.

Show descriptive template statistics by revision: confirmed sends, replies,
reviewed messages and unchecked messages. Reply rate is replies divided by
reviewed sent messages, with no rate when that denominator is zero. Do not label
one variant a winner or count unchecked contacts as nonresponses. These are
observational counts, not a controlled experiment or a fixed-window comparison.

### Reuse and writing feedback

New templates can copy a template from another audience into editable fields.
Copies have independent identities and revisions. Show the source template's
active feedback while adapting the copy, alongside the destination audience's
feedback, without permanently transferring that feedback to the new template.

Text selection on audience criteria, prospect profiles, template bodies and
messages opens a feedback side panel. Provide a keyboard-accessible whole-text
alternative. Persist the exact quote, offsets, complete text snapshot, target
revision and private feedback. Reject stale text rather than attaching notes to
the wrong passage. Preserve unfinished notes when closing the panel or selecting
another passage. Feedback can be resolved and reopened.

Relevant active feedback appears when editing templates and preparing messages.
Each sampled draft also retains its writing-feedback snapshot. Keep annotations
separate from outbound text and canonical person content; never append private
guidance to a message. Profile feedback follows the person, template feedback
follows its template, and audience or message feedback applies to that audience.

## Deals

The Deals overlay is available at `/overlays/deals` and has two views:

- **Deals** shows the enrolled canonical deal pages, their progress, next actions,
  and editable anonymised information.
- **Deal introductions** shows a flat list of canonical `deal_introductions/`
  pages, with parent deal, participating parties, commercial purpose, stage,
  evidence date, and linked follow-up tasks. Include introductions even when their
  parent is not enrolled in the Deals view. Each row opens the ordinary Brain page.

The Deals view includes `deal_involvement` values `active`, `network_actionable`,
and `network_observed`. Exclude public transactions, unclassified research,
and source attachments. Follow pagination to retrieve the complete collection.
Search and filters apply to the active view; introduction-stage filtering uses
its own stage rather than its parent's stage.

### Status and stage

`deal_status` and `introduction_status` each distinguish `active` from `archived`.
Both views default to Active and offer Archived and All status filters. Archive
and Restore are explicit independent actions. Neither cascades to related pages
or tasks, and neither changes the last commercial stage or its evidence date.

Qualifying is a deal stage. Arrangement is an independent three-option
pill on deal introductions: No arrangement (`none`), Establishing arrangement
(`establishing`), and Arrangement agreed (`agreed`). It records facilitation
scope, fees, authority or permissions for that route without replacing its stage.
Unset defaults to No arrangement, meaning no arrangement is recorded.
Counterparty-specific investment or supply terms remain discussion/negotiation.
Paused and Dropped are not deal stages; use Archived status. Declined remains a
valid introduction outcome. Archived cards retain their stage but cannot be
dragged until restored. Stage saves check status as well as stage and evidence
date to prevent edits racing an archive action.

### Deal layouts

Deals and Deal introductions default to kanban and each have an icon toggle
for list and kanban layouts, with accessible names, keyboard navigation and a
visible selected state. Retain each view's layout independently within the session.
Both layouts use the same search and filters. Kanban boards use the full available
overlay width; keep the toolbar, filters and list view centred at their existing
readable width.

Introduction kanban groups by introduction stage, independent of the parent deal
and arrangement option. Cards show parties, parent deal, purpose, arrangement
pill and next-action context; Archive / Restore stays in the card menu. Dragging
an active introduction updates only its stage and evidence date with concurrency
checks. Preserve its arrangement option and parent deal.

A shared Regular / Anonymised toggle switches deal titles and descriptions in
both layouts, including drag previews and action labels. Retain the selection
within the session. Missing anonymised text gets an explicit empty state, never
an internal-title or summary fallback. The PDF and copy actions remain anonymised.

Kanban groups deals by their recorded deal stage in lifecycle order, with counts
and compact cards that open the ordinary deal page. Missing or unrecognised
stages appear under Stage not established. Keep valid stage columns stable, including
empty destinations; show Stage not established only when it contains records, and horizontal scrolling inside the board. Changing layouts does not change deal
stages or the complete anonymised PDF export.

Drag a deal by its dedicated handle to change its stage. Use an accessible
drag-and-drop primitive with pointer, touch, and keyboard support, a lifted card
preview, clear drop targets, cancellation, and horizontal autoscroll. Empty
stages must be reachable destinations. Keep page links independently clickable.

Stage moves write the canonical deal page and record the explicit manual change
with an evidence timestamp. Check the previously read stage and timestamp to
prevent overwriting newer edits. Show immediate movement and saving feedback;
restore the previous position on failure and refresh stale data. A cancelled or
same-stage drop does not write. Verify real persistence using synthetic fixtures
rather than changing actual deal facts during UI testing.

### Anonymised information

Canonical deal fields are `anonymised_title`, `anonymised_description`, `anonymised_asks`, and `anonymised_stage_comment`. Each ask is a complete, evidence-backed contribution sought
from a potential new participant. Documents, approvals, or replies owed by an
existing party belong in linked tasks. An empty ask list is valid.

The stage comment explains current progress, the next dependency and the party role that needs to act, using shareable wording rather than internal task text. A real stage move clears the previous comment; edit it for the new stage. Comment writes include the current stage and evidence-date snapshot so a stale editor cannot restore old progress.

Copy and export actions use only the anonymised fields and an allowlisted stage label. Never substitute internal
titles, summaries, page paths, parties, tasks, relationship history, or private
commercial details. Authors prepare the anonymised wording; export does not
attempt automatic anonymisation of internal text.

Anonymisation removes company, project and person names, not the deal's substance.
Keep evidenced technology, capacity, scale, geography, traction, economics and
commercial requirements. Preserve authorised differentiators, including family
pedigree and government relationships, without naming the parties. Do not erase
useful facts merely because they are distinctive or potentially recognisable.
Use direct, professional commercial prose throughout anonymised titles,
descriptions, asks and progress comments. Avoid routine attribution such as
"reported", "reportedly", "the materials describe" or "the company claims".
State supported deal details directly. Preserve distinctions that change the
meaning, including planned versus operating capacity, historical versus current
figures, and indicative versus agreed terms. Never convert disputed, missing or
unsupported information into an established fact. Every anonymised field is external-facing, including the stage comment. Exclude
source attribution, source-quality qualifications, evidence-age or retrieval
commentary, internal verification and private adviser preparation. Keep those
notes in the private canonical body or linked tasks. Put recipient-relevant
commercial milestones and counterparty dependencies in the stage comment as
concrete next steps with the responsible party role. Use dates for commercial
milestones and deadlines, not source freshness. Avoid blanket diligence disclaimers. Private
sourcing routes, contact details and strategy remain excluded unless explicitly
authorised for the audience. Zod is the description authority for both ordinary
page schemas and the Deals MCP editing fields.

### PDF overview

**Download PDF** exports all active enrolled deals, regardless of the current search,
filters, or pagination. Archived deals and records explicitly marked `shareable: false` are excluded. Explicit selections containing either are rejected. It downloads an actual PDF containing each anonymised
title, description, stage, stage comment and ask list. Legacy blank comments are permitted; do not invent a fallback from internal notes. Do not use the browser print dialog or export
the internal screen. Keep typography black, with readable wrapping, pagination,
and page numbers. Missing required anonymised information must produce a useful
error rather than silently omit a deal or fall back to internal fields.

The export remains behind the existing authenticated Brain read boundary and
must not publish pages, change visibility, or upload the document elsewhere.

### Editing

Add/edit actions use dialogs with explicit Save and Cancel. Failed saves retain
the draft. Writes update canonical frontmatter and refresh the record. Optimistic
concurrency checks reject stale edits instead of overwriting newer values. Kanban editing includes internal title and description plus anonymised title, description and asks for deals; introductions expose title, purpose and arrangement. Preserve page content and unrelated stage/status fields.

Per-deal copy, edit, add, delete, archive and restore controls use compact icon
buttons with specific accessible labels and tooltips. Keep explicit labels on
dialog confirmations and the primary PDF export. Kanban Archive / Restore lives
in a Radix action menu in the card footer, alongside deal selection. The menu also opens the editing dialog. Keep the drag handle in the header.

## Deals toolbar

- Use the Deals and Deal introductions tabs as the visible page heading. Keep the semantic heading visually hidden.
- Keep view tabs and the list/kanban toggle in the top toolbar. Put the fixed-width numeric result count and all view-specific controls, including text mode, PDF export, search, and filters, in the row below. Animate search expansion, respecting reduced motion. Keep PDF export pinned at the right on the same row; allow the filter controls to scroll horizontally when space is limited. Counts use tabular numerals and reserved width so updates never shift controls.
- Use accessible labels for filters and a descriptive tooltip for anonymised PDF export. Avoid repeated subtitles, export captions, and persistent drag instructions above the board.

- PDF export is a key action: keep a visible Download PDF label and primary emphasis in the second row. Search defaults to a compact magnifying-glass trigger and expands on demand.

- Deals support active-deal selection across list and kanban, select-all-visible and clear-selection controls. PDF export uses exactly the selection when present, otherwise all active deals. Selection survives filtering and layout changes; archived or removed deals are pruned. Selected exports use the same strict anonymised-field projection and reject missing or ineligible requested deals.


## Deals MCP tools

The same canonical operations are available through MCP. Every slash name also
has an underscore alias (for example `overlays_deals_update_details`).

| Tool | Purpose |
| --- | --- |
| `overlays/deals` | Paginated enrolled deals, regular and anonymised fields, progress, introductions, tasks and `edit_values`. |
| `overlays/deals/introductions` | Paginated introductions, including those whose parent is not enrolled. |
| `overlays/deals/update_details` | Edit a deal's title, description and anonymised fields, or an introduction's title, purpose and arrangement. |
| `overlays/deals/update_asks` | Edit anonymised asks, optionally title and description. Asks seek contributions from new participants; existing-party follow-ups belong in tasks. |
| `overlays/deals/update_stage` | Move an active deal to a supported stage. |
| `overlays/deals/introductions/update_stage` | Move an active introduction independently of its parent. |
| `overlays/deals/update_status` | Archive or restore a deal or introduction without changing its commercial stage. |
| `overlays/deals/introductions/update_arrangement` | Set `none`, `establishing` or `agreed`, independently of stage. |
| `overlays/deals/export` | Export anonymised JSON or an embedded PDF resource, for all active deals or exactly `page_slugs`. |

Read both collections through `next_cursor` until null. Read the record before
mutating it and pass the corresponding `expected_*` fields. For detail edits,
copy `edit_values` to `expected_values` and send the desired full field set in
`values`. Stale writes fail; re-read and reconcile rather than retrying an old
snapshot. Mutations require `commit_message` and source `provenance`, write
scope and page-edit permission for the target path. Returned maintenance warnings
mean the canonical write succeeded but indexing or backup needs attention.

Export defaults to `format: "json"`; `format: "pdf"` returns an MCP embedded
resource with MIME type `application/pdf`. Omit `page_slugs` for all active deals;
a supplied selection must be nonempty and every requested deal must be eligible.
No private field fallback, raw attachment creation, publishing or external upload
occurs. List/kanban layout and selection remain client state; callers express an
export selection explicitly. Use ordinary canonical page creation tools to create
new deals or introductions, then read the overlay for their current snapshots.

Audience cards show a Priority, Active or Paused status beside the title. Each card, the shared sidecar and the audience editor offer the shared status selector. Priority audiences are eligible for prospecting and message preparation, like Active audiences. Starring remains an independent list preference.

Outreach navigation uses Audiences, Organizations, People and Messages, in that order. Review organization qualification on organization cards and audience-specific person qualification on people cards. Messages shows delivery and response status separately with response-review actions and filters.

People and organization directories use compact cards with names, role and company context where available, review status and right-aligned review icons. Clicking a card opens complete outreach details in the shared sidecar, including affiliations, fit evidence, notes and message preparation.

Message cards keep person, channel, delivery and response status with the full text visible. A compact shared accept icon approves draft text without recording a send. Approval preserves the exact text and timestamp. Extra template, send and response evidence opens in the shared sidecar.

Prospect research must seek and record an attributable personal contact route: LinkedIn profile, personal X account or published email. Check identity against current role/company, save sourced channels on the canonical person through people/contact_channels/upsert, and retain uncertainty. Never guess email patterns or handles or treat a company profile/general inbox as a personal route. If research cannot establish a route, leave contact research outstanding. People cards and sidecar show saved channel links and explicitly flag missing contact routes.

## Outreach Agent Skills

Outreach ships four repo-owned skills, installed through the same skills mechanism as the other BigBrain workflows:

- `bigbrain-outreach-prospect`: audience discovery, canonical identity and relationship reconciliation, sourced contact routes and review handoff.
- `bigbrain-outreach-draft`: qualified-prospect templates, contextual writing, persisted feedback and exact-text approval handoff.
- `bigbrain-outreach-send`: explicitly authorized transmission, live duplicate/context checks and verified send logging.
- `bigbrain-outreach-track`: conversation-based response review and template results with honest coverage and denominators.

The entry points are listed in `skills/RESOLVER.md`, and each carries runtime contracts and forward cases. Existing Dealmaking skills remain installed for their old workflows; these adaptations do not depend on old Sheets state or send quotas. Installing skills does not enable a scheduler or personalized draft editing service. Candidate staging and match resolution are supported by the Outreach backend.

## Candidate staging and canonical context

Schema version 5 adds owner-scoped `candidate` records and `candidate_schema`. Candidate identity and research include kind, name, audience, location, role/company hints, contact routes, source and fit evidence. `page_slug` stays empty until explicit identity linking. Status is pending, approved, rejected or linked; decision history records revision, evidence note and considered match pages. This is the page-linked overlay schema; it does not duplicate membership into canonical page frontmatter.

The People/Organizations discoveries section stages candidates before canonical page creation and shows live canonical name, alias and contact match suggestions. Approve-new blocks exact contact collisions and requires recorded reasons to dismiss other match suggestions. Approval authorizes a filing handoff through the owning Brain page skill; it never creates files or page-index rows directly. Link enrolls the canonical page; people become pending audience prospects when the audience is active. Sourced canonical affiliations remain separate from unverified company hints. Read back after partial link/enrollment failures before retrying.

The context endpoint returns the canonical page plus explicitly linked pages, timelines and owner-scoped prior outreach, with source excerpts, bounds, warnings and a stable snapshot. Same-name prose and page existence do not establish identity or familiarity. Review context from entity/candidate sidecars and message preparation. Drafts store `brain_context`; approval stores `approved_brain_context` separately from exact outbound text. Reconcile newer context and live conversations before sending. Internal connections and snapshots are never automatically inserted in message bodies.
