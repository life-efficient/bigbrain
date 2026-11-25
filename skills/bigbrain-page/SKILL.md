---
name: bigbrain-page
description: Create or update one ordinary BigBrain page from durable evidence.
---

Create or update one ordinary BigBrain page from durable evidence.

## Contract Checklist

- Standard ordinary pages use YAML frontmatter, a title, current content, one writer-managed `---` followed by `## Timeline`, and an append-only evidence timeline.
- Keep one canonical page for one primary subject. Use the filing rules and canonical folder for placement, frontmatter for mutable state and provenance, and inline links for relevant related subjects.
- Create an entity page only when the entity has durable standalone value: it is a key organization, person, product, framework, deal, or location in the user's active work; needs its own evolving context; or connects multiple material pages. A passing mention alone is not enough.
- Create a top-level `deals/` page only for one independently evolving actual transaction, raise, investment, mandate, acquisition, or commercial opportunity. Keep meeting prep on the canonical meeting page, and keep VDR inventories, diligence packs, teasers, models, and other deal evidence as `deals/.raw/` sidecars linked from that deal.
- Keep incidental places, countries, planets, broad everyday concepts, and one-off named references in the owning page or article unless they meet that standalone-value test. Do not create sparse pages for obvious topics such as Earth or Mars merely because they were named.
- Make the page the best standalone 80/20 rundown of its subject: if the reader could read only this page about the subject, they should understand what the subject is, why it matters, its current state, important context, boundaries, material relationships, and meaningful uncertainty.
- Write the first-class summary as the one sentence a reader should read if they read nothing else: the subject and its core opportunity, significance, argument, or concrete current development. For deals, lead with the asset or business, transaction or partnership opportunity, and our role or material progress when established. Do not spend that sentence on routine diligence, unverified-claims, or authorization disclaimers.
- Preserve uncertainty, diligence gaps, source attribution, and action permissions accurately in the detailed body or appropriate source and task records. Include a specific uncertainty in the summary only when omitting it would materially misrepresent the opportunity or state; use a precise qualifier, not boilerplate, and never strengthen the evidence.
- The compiled-truth paragraph is the core understanding of the page: if the reader had only one paragraph, this is what they should read. It may be longer than a one-liner when needed. Additional current-context sections may follow it before the separator.
- The current body is a synthesized subject briefing, not an accumulation of dated updates. Integrate new evidence by topic, reconcile contradictions, replace or qualify superseded claims, and preserve useful current technical and commercial details. Put change chronology in the writer-managed timeline and meeting-specific detail in the linked source meeting. Dates belong in current prose only when they define a material fact, deadline, freshness, or uncertainty.
- Existing owner -> update; no owner with sufficient evidence -> create; ambiguity or weak evidence -> stop; no material change -> no-op.
- Use the selected Brain's relevant MCP endpoint with the endpoint schema as the authority for inputs, required provenance, and significance. The writer manages Markdown framing and `## Timeline`.
- Write each timeline entry as a concise, subject-first summary of the durable page change. Page updates are already authored and attributable through the page operation and provenance, so do not lead with the current user's name or repeat an implicit approval such as `Harry approved ...`.
- Keep source wording and approval context in `provenance.source_message`; retain a person's name in the visible timeline only when the actor's identity materially changes the meaning.
- Preserve specialized task, meeting, and source-sidecar shapes in their own workflows.
- For material deal progress recorded on a task or communication, apply the bounded [Deal and Task Consistency](#deal-and-task-consistency) check before declaring reconciliation complete.

## Workflow

1. Find which Brain owns the page and where the page belongs. Resolve the subject, filing rules, canonical folder and path, and any existing canonical owner. Read the existing page before updating it.
   - For a candidate deal, decide whether the evidence establishes an actual deal or only meeting prep, discussion context, or a source artifact. Search deal names, counterparties, and aliases before creating a page. Set `deal_involvement` from recorded evidence on every new actual deal page.
   - Anti-patterns: memory-only routing, fuzzy-first ownership, duplicate pages.

2. Use the selected Brain's relevant MCP to create or update the page.
   - Use the `create_page` or `update_page` endpoint that matches the ownership decision, and follow its input schema.
   - Check the first-class summary separately from the body: does the single sentence deliver the most useful substantive takeaway without routine caveats? A good deal summary is: `Bahía Blanca free-zone data-centre site being positioned for a sale or development partnership through PDG, with Harry sourcing capital and delivery partners.` Keep the detailed constraints and evidence in the body.
   - Update the compiled-truth paragraph if necessary. Keep it as the one-paragraph core understanding of the subject, then update any current-context content that the evidence requires.
   - Keep the page subject-focused, explain important context and relationships in natural prose, use inline links where relevant, and separate current understanding from timeline evidence. Treat evidence and scope boundaries as contextual prose and links by default; do not add generic `## Evidence` or `## Boundaries` headings unless the subject genuinely requires one.
   - Reconcile the entire current body before writing: consolidate dated update sections into the appropriate subject sections and retire superseded statements. Do not preserve an obsolete assertion as current merely because it appeared in an earlier body. Keep materially relevant history as brief context with attribution.
   - For a deal or linked task affected by material progress, apply [Deal and Task Consistency](#deal-and-task-consistency) within the authorized scope. A task update or a new timeline entry alone does not reconcile the deal's current briefing.
   - Before consolidating dated body sections, migrating, or repairing history, inventory substantial source events and compare them with the existing timeline. Append each missing milestone through structured `timeline` entries with its evidenced `occurred_at`, actual-write `recorded_at`, and per-event provenance. Keep administrative filing corrections separate from deal or subject progress. Preserve existing entries; avoid duplicate events, guessed dates, and invented completion. A single present-day cleanup entry does not preserve past milestones.
   - Record the evidence-backed timeline entry using the endpoint's required provenance and significance fields. Prefer `Added X after approval` or `Updated Y with Z` over `Harry approved adding X` or `Harry updated Y`.
   - Anti-patterns: source dumps, incidental entity stubs, invented links, taxonomy commentary, direct filesystem writes, sending `---` or `## Timeline`, copying a linked subject's full account.

3. Read the page back and verify the result.
   - Confirm the Brain and path, frontmatter, title, compiled truth, current content, single separator, timeline entry, provenance, links, and page health.
   - Reconcile the source-event inventory against the read-back timeline: verify every supported milestone selected for preservation is present at its evidenced date, with provenance, and report unresolved source or date gaps.
   - Read the body without its timeline: the reader must understand the current subject without reconstructing a sequence of updates. Verify useful technical detail, attribution, and unresolved uncertainty survived consolidation.
   - For material deal progress, read back the affected task and canonical deal together and compare their current bodies using the consistency check below.
   - Do not trust the write response alone. If the read-back shows no material change was needed, leave the page untouched.
   - Anti-patterns: skipping read-back, accepting the wrong owner or path, duplicate separators or timelines, missing evidence, declaring success from the write response alone.

## Deal and Task Consistency

When verified evidence changes a deal-related task's progress, delivery, decision, scope, or next actor:

- Read the canonical deal and affected task, including relevant current evidence. Bound the check to this deal and the directly affected tasks; do not fan out into unrelated records.
- Compare the current summary/body, completed actions, next action and actor, dependencies, unresolved technical/commercial terms, and scope. Remove instructions to repeat completed preparation or delivery, while retaining genuinely outstanding work. Delivery does not establish customer acceptance, supplier confirmation, completed qualification, or agreed commission.
- Keep the deal's concise commercial synthesis on the canonical deal and execution detail on its task. One event owner avoids duplicate narratives, but does not excuse contradictory current bodies on linked records. Preserve source attribution, uncertainty, and existing history; append missing material milestones at evidenced occurrence dates with actual recording dates, deduplicating by source event.
- Keep customer requirements, authorized quotation assumptions, quoted configuration, and derived estimates distinct. Do not infer a GPU count from one VGPU line or silently replace an uncertain verbal scale account with a power estimate.
- Judge substantive freshness from the underlying commercial evidence and chronology. Metadata, anonymisation, linkage, or stage edits, including a recent modification timestamp, do not establish that the body is current. Evidence hidden in timeline provenance must be reconciled into the current briefing when material.
- For an affected enrolled deal, compare the actual Deals overlay record with the canonical summary/body and directly affected tasks after the final write. Inspect `anonymised_description`, `anonymised_stage_comment`, asks, status, stage and `stage_as_of` separately: they are saved fields, not automatically regenerated from a transcript or newer timeline. Reconcile only fields contradicted or superseded by the verified source within existing authority; preserve unrelated wording, uncertainty and evidence dates. A supplier lead or delivery must not become acceptance or a stage change merely to make the view look fresh.
- Distinguish canonical publish failure from a projection/view mismatch. First independently read the final page/task, then the live overlay; if only the open panel differs, remount or refresh and check the actual read path before proposing a repair. If overlay access fails, record presentation verification as unavailable rather than empty or fully reconciled; preserve verified writes and deduplicate before retry. In a read-only review, report the exact gap without writing commercial fields.
- Update only authorized records and read back each affected record through the owning Brain. If access, authorization, or either write/read-back fails, identify the unreconciled record and report partial reconciliation. Preserve verified delivery completion and never resend a deliverable to repair logging. In a read-only review, propose the exact reconciliation instead of writing.

## Anti-Patterns

- Do not create duplicates, weak stubs, incidental entity pages, or a page-system explanation. A confidently identified entity with sparse, attributable source context is sufficient only when it passes the standalone-value test; unsupported identity or invented details are weak evidence. Do not pad a page to fill the briefing topics.
- Do not append date-stamped Update or Meeting update sections to an ordinary canonical body, retain contradictory old states as current, or replace a substantive briefing with a vague summary.
- Do not use the canonical page as a source transcript or as the full account of a linked subject.
- Do not create top-level deal pages for meeting prep, meeting records, VDR inventories, diligence checklists, teasers, or models.

## Output

Report the destination Brain, page path, create/update/no-op result, evidence, links, read-back, and uncertainty.
