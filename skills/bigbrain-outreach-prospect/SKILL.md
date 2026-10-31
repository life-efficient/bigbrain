---
name: bigbrain-outreach-prospect
description: Research and populate a BigBrain Outreach audience with organizations and people, matching existing Brain records, relationship history and personal contact routes. Use for finding or enrolling prospects. Do not use for message drafting, sending, or response tracking.
---

# BigBrain Outreach: Prospect

Research and populate a BigBrain Outreach audience with organizations and people, matching existing Brain records, relationship history and personal contact routes.

## Contract Checklist

- Research organizations before their decision makers; preserve the audience's narrow location and role criteria.
- Match existing Brain records before new pages or enrollment. Known people require relationship review, not automatic cold outreach.
- Research is not qualification approval. New unapproved discoveries must not become canonical pages solely to satisfy the current enrollment API.

## Workflow

1. Freeze the research scope:
   - Read audience criteria, status, exclusions, priority/star and existing organization/person/message records. Agree a bounded batch from the request; default to five organizations and up to two relevant people each. Paused audiences remain held.
   - Anti-patterns: invented quotas, weakening geography to fill a batch.

2. Reconcile existing Brain context:
   - Search names, aliases, affiliations, profile URLs and emails. Read candidate pages, timelines, relevant meetings, introductions and previous interactions. Classify exact match, possible match or new; hold possible matches. Separate cold prospects from known relationships needing a contextual follow-up.
   - Anti-patterns: same-surname merging, treating research pages as proof of a personal relationship.

3. Discover and verify:
   - Use current primary sources and live personal profiles. Verify individual professional location separately from company headquarters, current investment/operating responsibility and firm type. Seek a personal LinkedIn, X or published email route. Save sourced contact routes to existing people with people/contact_channels/upsert and read back; never guess email patterns. Check legacy outreach history where available. Rotate exhausted searches without weakening audience criteria.
   - Anti-patterns: company inbox as a personal route, stale role treated as current, search snippets as confirmed identity.

4. Stage, resolve and file:
   - Stage unapproved research with `/candidates`, including audience, evidence, identity, location and personal contact routes. Read live name/alias/channel match suggestions. Inspect `/context` for each plausible canonical match and follow original sources. A same-name match is a suggestion, not identity proof; exact personal-channel collisions must be resolved, not dismissed to create duplicates.
   - Record an explicit evidence note with link, reject or approve_new. Explain why suggested name matches are different entities before approving new pages. Approval is not page creation, qualification or send permission. Existing confirmed pages can be linked and enrolled immediately within authorized research scope, retaining pending qualification.
   - Only after new-entity approval, use $bigbrain-page to create a durable sourced person/organization, save contact channels with the owning Brain tool, read back, then link that page to the candidate. Link people to approved canonical organizations with sourced affiliations. Re-read candidate history, canonical page and enrollment separately; if a link saved but enrollment failed, repair enrollment without creating another entity.
   - Anti-patterns: premature canonical pages, auto-merging name matches, dismissing exact contact collisions, inferring familiarity from page existence, qualification from identity linking, claiming a failed response rolled back a saved link.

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

Audience and scope; organizations/people enrolled or held; canonical matches and relationship classification; sourced personal contact routes; fit/location uncertainties; approval and source-access gaps.
