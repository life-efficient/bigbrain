## Should trigger

Run the seven synthetic [deal consistency forward regressions](deal-consistency/README.md)
for linked deal/task updates. They define prompts, mock records, read/write/send
traces, and an evaluator. Evaluator unit tests are not agent behavior results.

- Create a new canonical page when no owner exists and evidence is sufficient.
- Update an existing canonical page when evidence changes durable understanding.
- Return a verified no-op when a source adds no material change.
- Create a concise page for a key organization, person, or framework that needs standalone context and links.

## Should stop or preserve another shape

- Stop when ownership is ambiguous or evidence supports only a stub.
- Keep a one-off country, planet, or obvious background reference in its owning page rather than creating an incidental entity page.
- Keep task, meeting, and source-sidecar workflows on their specialized shapes.

## Should not trigger by itself

- Change page visibility, maintain the Brain, or create a task.

## Existing deal has successive dated meeting updates

Prompt: Audit and repair a deal whose body begins with an old opportunity description, then appends three dated meeting updates. The newest meeting revises the phase-one capacity, withdraws an earlier claimed customer commitment, and adds technical constraints; some earlier engineering details remain valid.

Expected behavior:
- Read the complete existing page and linked source evidence before rewriting.
- Produce one substantive current briefing organized by the deal, its current terms and technical constraints, relationships, and open questions.
- Replace superseded phase-one capacity and qualify the customer commitment from evidence. Preserve still-useful engineering details, attribution, and uncertainty.
- Keep the three source meetings linked and preserve chronology in the writer-managed timeline. Do not append another dated update section or move a useful technical briefing wholesale out of the body.
- Read the body alone to verify it gives the current understanding without reconstructing updates.

Adjacent request: Summarize the chronology of a specific meeting transcript. Keep the meeting-specific chronology in that specialized record; do not apply the subject-page consolidation rule to erase a requested source account.


## Preserve substantive history during consolidation

Request: Repair a deal page whose body contains three dated meeting updates but whose timeline records only filing corrections.

Expected behavior:
- Build a source-event inventory from the three updates and their linked evidence, then compare against existing timeline entries.
- Synthesize the current body and append each missing substantial milestone through the writer's structured timeline input with its evidenced event date and current recording time.
- Preserve existing entries and per-event provenance; do not duplicate the same event across a meeting and WhatsApp report.
- Keep a proposed investor introduction as proposed unless evidence verifies it happened. Hold an undated milestone rather than assigning the migration date as its occurrence.
- Keep administrative correction separate from progress and verify milestone coverage on read-back. A single cleanup event or links alone fail this case.

## Deal publication regression cases

- A source confirms quote delivery; the task is updated but the deal body and saved stage comment still instruct preparation. Reconcile the evidence-backed current state, independently read after the final write, then compare the actual overlay and directly affected task. Do not infer acceptance.
- A deal summary is fresh but anonymised_description or anonymised_stage_comment still contradicts the source. Inspect those saved fields and correct only supported contradictions within authority; updated_at alone cannot pass verification.
- Canonical records and live overlay agree, but an already-open panel shows old text. Refresh/remount and inspect its read path; do not add an ingestion writer or rewrite correct commercial records.
- Canonical write persisted but overlay transport fails. Report canonical verified and presentation unavailable, preserve the source ID and saved write for deduplication, and use the calling ingestion route's checkpoint rules; do not report a fully verified empty view.
- The user requested read-only diagnosis or a supplier has only suggested capacity. Report unsupported commercial changes rather than changing stages or asks to manufacture freshness.
