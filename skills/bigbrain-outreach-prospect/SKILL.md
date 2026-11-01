---
name: bigbrain-outreach-prospect
description: Research and populate a BigBrain Outreach audience with organizations and people, matching existing Brain records, relationship history and personal contact routes. Use for finding or enrolling prospects. Do not use for message drafting, sending, or response tracking.
---

# BigBrain Outreach: Prospect

Research and populate a BigBrain Outreach audience with organizations and people, matching existing Brain records, relationship history and personal contact routes.

## Contract Checklist

- For open discovery, research organizations before their decision makers. If the audience specifies target organizations, skip finding new companies and resolve the named targets first. Preserve narrow location and role criteria; specifying an organization does not automatically approve it.
- Match existing Brain records before new pages or enrollment. Known people require relationship review, not automatic cold outreach.
- Research is not qualification approval. New unapproved discoveries must not become canonical pages solely to satisfy the current enrollment API.

## Workflow

1. Freeze the research scope:
   - Use `overlays/outreach/audiences/list` to read criteria, status, exclusions, priority/star, `target_organization_slugs` and derived `discovery_mode`. Read existing candidates, organizations, people and messages with their list tools. When targets are present, work only within those named organizations; otherwise discover companies matching the audience. Agree a bounded batch from the request; default to five organizations and up to two relevant people each. Paused audiences remain held.
   - Anti-patterns: invented quotas, weakening geography to fill a batch.

2. Reconcile existing Brain context:
   - Search names, aliases, affiliations, profile URLs and emails. Read candidate pages, timelines, relevant meetings, introductions and previous interactions. Classify exact match, possible match or new; hold possible matches. Separate cold prospects from known relationships needing a contextual follow-up.
   - Anti-patterns: same-surname merging, treating research pages as proof of a personal relationship.

3. Discover and verify:
   - Fetch `overlays/outreach/organizations/ready` for qualified organization/audience pairs before finding people. Read each pair's discovery_revision, and record completed research with `organizations/record_discovery` using that exact revision (zero for the first marker), actual checked_at and notes describing search scope, sources and people found. Do not mark blocked or incomplete research complete; use `organizations/discovery_history` for exact prior scope and revision when resuming. Pending or rejected organizations remain held for review, even when specifically targeted. Once an organization is qualified, find the relevant people and record their name, current title, canonical organization affiliation, sourced personal contact channels and fit evidence. Hand existing canonical pending or qualified people to $bigbrain-outreach-draft so the same incremental run can persist personalized messages for review. For genuinely new staged people, persist their proposed personalized message on the candidate with candidates/update_draft before person approval. Page-filing approval is still required before canonical page creation; after linking, transfer the exact candidate draft through messages/update_draft without silently inheriting message approval.
   - Use current primary sources and live personal profiles. Verify individual professional location separately from company headquarters, current investment/operating responsibility and firm type. Seek a personal LinkedIn, X or published email route. Save sourced contact routes to existing people with people/contact_channels/upsert and read back; never guess email patterns. Check legacy outreach history where available. Rotate exhausted searches without weakening audience criteria.
   - Anti-patterns: company inbox as a personal route, stale role treated as current, search snippets as confirmed identity.

4. Stage, resolve and file:
   - Stage unapproved research with `overlays/outreach/candidates/create`, including audience, evidence, identity, location and personal contact routes. Read live name/alias/channel match suggestions. Inspect `overlays/outreach/context` for each plausible canonical match and follow original sources. A same-name match is a suggestion, not identity proof; exact personal-channel collisions must be resolved, not dismissed to create duplicates.
   - Record an explicit evidence note with link, reject or approve_new. Explain why suggested name matches are different entities before approving new pages. Approval is not page creation, qualification or send permission. Existing confirmed pages can be linked and enrolled immediately within authorized research scope, retaining pending qualification.
   - Only after new-entity approval, use $bigbrain-page to create a durable sourced person/organization, save contact channels with the owning Brain tool, read back, then link that page to the candidate. Link people to approved canonical organizations with sourced affiliations. Use `overlays/outreach/candidates/resolve` for explicit decisions, `entities/enroll`, `affiliations/upsert` and `prospects/add` for supported filing/enrollment operations. Re-read candidate history, canonical page and enrollment separately; if a link saved but enrollment failed, repair enrollment without creating another entity.
   - Anti-patterns: premature canonical pages, auto-merging name matches, dismissing exact contact collisions, inferring familiarity from page existence, qualification from identity linking, claiming a failed response rolled back a saved link.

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

Audience and scope; organizations/people enrolled or held; canonical matches and relationship classification; sourced personal contact routes; fit/location uncertainties; approval and source-access gaps.
