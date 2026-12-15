# BigBrain Runtime Notes

This directory holds the runtime implementation for `bigbrain`.

## Search And Harness Answers

The current retrieval stack in [search.js](./search.js) is deliberately small
and inspectable. It combines lexical retrieval, optional semantic retrieval,
and lightweight fusion rather than trying to hide ranking behind a larger
engine.

### Current flow

1. `searchBrain()` runs retrieval. The default `balanced` mode enables neither
   query expansion nor reranking; `tokenmax` retains both.
2. When expansion is enabled, `searchBrain()` applies the expansion heuristic.
   - direct entity/title lookups stay unexpanded
   - broader question-style queries can expand into up to 2 alternate
     phrasings through `expandQueryVariants()`
3. Keyword and semantic branches start concurrently after query expansion:
   - lexical retrieval from SQLite FTS5 via `lexicalSearch()` in [db.js](./db.js)
   - semantic retrieval from current page and passage vectors
   - one winning match per parent page before applying the result limit
   - query-embedding I/O can overlap synchronous SQLite keyword work; SQLite
     CPU work still runs on the same JavaScript thread
   - both branches settle before returning, including on failure, so callers
     can safely close the database
4. The ranked lists are merged with reciprocal-rank fusion:
   - multiple ranked lists
   - weighted RRF
   - light intent-based weighting
   - exact-match boost for direct entity lookups
   - lexical tie-break preference when fused scores are equal
5. `searchBrain()` hydrates ranked pages from indexed Markdown and builds
   `retrieval_context` for the calling agent harness.
6. The context contains:
   - the top-ranked source slugs first
   - full page content or clearly labeled passages, in rank order
   - evidence from as many ranked pages as fit within the shared
     `search_context_max_bytes` budget
7. The calling harness generates the answer from that evidence, cites source
   slugs, and identifies gaps. BigBrain performs no internal answer synthesis.

`retrieval_context` has the shape
`{context, max_bytes, used_bytes, included_pages, passages, omitted_pages, stop_reason}`.
The default `search_context_max_bytes` is `65536`, configurable with
`BIGBRAIN_SEARCH_CONTEXT_MAX_BYTES`. Legacy `answer_context_max_bytes` and
`BIGBRAIN_ANSWER_CONTEXT_MAX_BYTES` are supported as fallbacks. The budget counts
the exact UTF-8 bytes of the rendered context, including labels and separators;
it is not a token budget or a cap on the entire response. It applies in all
modes, including `tokenmax`.

When full pages exceed the budget, search first packs one matching passage
per source, skipping missing or oversized entries and continuing down the list.
Remaining space goes to expanding sources to full pages in rank order.
`included_pages` covers both full pages and passages. Each passage in
`passages` identifies its slug, page ID, revision, passage key and kind.
Use `read` with the slug as `path`, `passage_key` and the revision as
`expected_revision` to verify it. Read the full page before drawing conclusions
that depend on omitted context. `stop_reason` describes the first skipped
source. `omitted_pages` gives the reason for each skipped source.

Full page content is emitted only in `retrieval_context.context`,
without duplicate full bodies or embedding payloads in `lexical`, `semantic`,
`fused`, or explanation diagnostics. Ranked metadata and snippets remain useful
for inspection, with summary and snippet previews capped at 240 characters
each even when `explain` is enabled. These previews are not complete evidence.

`queryBrain()` is a deprecated compatibility wrapper around `searchBrain()`.
It returns `{answer: null, preferred_sources, search, warnings}`, with context
at `search.retrieval_context`. The MCP `query` tool remains callable but is
omitted from `tools/list`. New CLI and MCP callers should use `search`, for example:

```bash
bigbrain search "What changed in this deal?" --mode balanced --json
```

### People contact channels

People pages can store multiple validated contact methods in the
`contact_channels` frontmatter array. Each entry has a stable `id`, an open
lowercase `type` such as `email`, `phone`, `whatsapp`, `linkedin`, or `signal`,
a `value`, and optional `label`, `primary`, and `verified_at` fields.

MCP clients should use `people/contact_channels/list`,
`people/contact_channels/read`, `people/contact_channels/upsert`, and
`people/contact_channels/remove` instead of editing this frontmatter directly. These tools validate
addresses and numbers, keep retries idempotent, preserve page history and
provenance, and honor page edit scopes. Existing top-level contact fields remain
readable as `legacy_channels` until they are deliberately migrated.

### Current heuristics

#### Whole-page reranking

When enabled, reranking hydrates the first 30 candidates from indexed Markdown
and rebuilds the same title, aliases, body, and timeline payload used for
embeddings. Operational frontmatter and hidden timeline provenance are excluded.
The reranker gets a complete ranked prefix within `search_context_max_bytes`;
it never gets preview snippets as evidence or partially truncated pages.
This limit applies separately to the reranker context and the final harness
context, which is assembled after reranking.

Only candidates actually included in that context are reranked. Candidates
outside the budget or candidate limit retain their original order after that
group. Fewer than two fitting pages skips the call. The model must return one
valid score for every included page, or BigBrain keeps the original order.
The `reranking` report exposes status and, when context was built successfully,
coverage and byte usage without returning a duplicate context body.

#### Expansion default

Expansion is off in `balanced` and `conservative`. When enabled by `tokenmax`
or an explicit expansion option, the current heuristic is:

- no expansion for short/direct lookups such as `Jordan Lee` or `Who is Jordan Lee?`
- yes expansion for broader question-style queries such as:
  - `What's next on my TODO list?`
  - `what did i mention recently about example ai?`
  - `What seed-stage companies have I advised?`

The current implementation lives in `shouldAutoExpandQuery()` in
[search.js](./search.js).

#### Lexical query normalization

Before a query hits SQLite FTS5, `safeFtsQuery()`:

- lowercases tokens
- strips punctuation safely
- removes a small set of conversational filler words such as `what`, `did`,
  `my`, and `about`
- splits hyphenated terms like `seed-stage` into plain FTS terms

This is intentionally light normalization, not a full stemming or lemmatization
layer.

#### Intent weighting

The current intent classifier is deliberately small:

- `entity`: favors keyword retrieval and exact-match boosting
- `event`: slightly favors keyword retrieval over semantic retrieval
- `general`: neutral weights

This is intentionally narrow and easy to test.

### Current Retrieval Behaviors

- optional expansion before semantic retrieval
- multiple ranked lists instead of one lexical list plus one semantic list
- weighted reciprocal-rank fusion
- intent-aware keyword vs semantic weighting
- exact-match boost for direct lookups
- robust punctuation handling for natural-language queries

### Current regression coverage

The live regression file is [test/bigbrain/search-regression.test.mjs](../../test/bigbrain/search-regression.test.mjs).

It currently covers:

- direct entity lookup with safe real-entity names
- current-state/process retrieval
- canonical project lookup beating adjacent notes
- todo-list style retrieval
- recent-mention recall
- advisory-history retrieval

The fixtures are intentionally minimal and non-sensitive, but the query shapes
are meant to resemble real usage rather than placeholder nonsense.

### Retrieval eval harness

The CLI also exposes a GBrain-style retrieval eval harness through
`bigbrain eval`.

The built-in `bigbrain eval retrieval` suite uses synthetic fixtures and covers:

- `title-substring`
- `generic-to-named`
- `alias-synonym`
- `multi-chunk-dilution`
- `short-vs-rich`
- `graph-relationship`
- `hard-negative`

The report includes Hit@1, Hit@3, Hit@5, MRR, recall@k, hard-negative cleanliness,
per-family summaries, gates, warnings, and a single metric glossary block in
JSON output.

Private real-brain cases must stay outside the repo. By default,
`bigbrain eval retrieval --private` reads:

```text
~/.config/bigbrain/evals/retrieval-cases.jsonl
```

An explicit file can be passed with `--cases`. Case files can be JSON or JSONL
and support both the older `expected_slug`/`acceptable_slugs` shape and the
newer `family`, `relevant_slugs`, and `forbidden_slugs` fields. Private cases
warn by default; `--fail-on-private-regression` promotes private gate failures
to command failures. `--redact` removes query text and replaces slugs with
opaque stable IDs in reports.

Private real-brain evals use the configured `OPENAI_API_KEY` for semantic
retrieval, reranking, and query expansion where the selected mode enables them.
Pass `--no-ai` only when an intentionally lexical, deterministic baseline is
required. The built-in synthetic fixture remains key-free by default.

### Evaluation protocol

Use synthetic cases for CI and development cases for ranking decisions. Once
a set has been inspected or scored it becomes regression data. Do not reuse
the same questions to justify subsequent ranking changes. Hold out entire
entities and source groups, including paraphrases. Keep private cases and
reports outside the repository. The public tests use synthetic content.

For a blind comparison, independently prepare a fresh JSONL file alongside
the earlier `retrieval-*.jsonl` files. Use one question per independent
`group_id`, an `expected_slug`, a `family`, and a `query`. Add short
`required_evidence` and `forbidden_evidence` arrays where exact phrases
are appropriate. Use `required_source_groups` for multi-source questions.
Human review is still needed to identify paraphrases and related entities
that have different identifiers. Freeze the file hash, code, score criteria,
and general versus targeted populations before inspecting results.

```sh
node scripts/eval-ranking.mjs "$PRIVATE_CASES" "$FROZEN_SHA256" --check
node scripts/eval-ranking.mjs "$PRIVATE_CASES" "$FROZEN_SHA256" --run
```

The check requires a clean checkout and the configured local SQLite Brain.
It rejects missing targets, repeated group IDs, overlapping target or
supporting sources, and repeated normalized questions. The run embeds each
question once using the configured provider and alternates policy order on
one read-only snapshot. It claims a private receipt by file hash before
scoring. Keep the receipt with the original file. The guard is local to this
directory and runner. A changed file or a different runner can bypass it.

Report paired first-place wins and losses, top-five and top-ten coverage,
delivered sources, literal evidence, empty responses and local median time
separately. The paired timing excludes provider latency and the first case.
Standard retrieval reports include provider time and p50/p95. A missing
evidence measurement is unknown. A literal hit in the returned context
does not establish that a generated answer is accurate or properly qualified.
Keep targeted results separate from general estimates.

Run `npm test` for the synthetic MCP workflow. It covers budgeted passages,
full reads, revision changes, retries, offline fallback, reindex recovery,
and Brain isolation. Set `TEST_DATABASE_URL` to a disposable pgvector
database and `BIGBRAIN_REQUIRE_POSTGRES=1` to require PostgreSQL coverage.

Baseline replay and mode comparison are available through:

```bash
bigbrain eval export --private > baseline.ndjson
bigbrain eval replay --against baseline.ndjson
bigbrain eval compare --private --modes conservative,balanced,tokenmax
```

Replay reports mean Jaccard@k, top-1 stability, moved queries, and latency
deltas where available. Compare reports summarize the same retrieval metrics
across modes and can render Markdown with `--markdown`.

Retrieval-channel ablations are separate from search modes. Run all four arms
against one fixed mode and one identical case set:

```bash
bigbrain eval compare --private \
  --mode balanced \
  --arms lexical-only,semantic-only,hybrid-fusion,hybrid-reranked \
  --markdown
```

The arms are:

- `lexical-only`: FTS retrieval plus alias and deterministic lexical boosts;
  no embedding or reranking calls
- `semantic-only`: embedding retrieval only; no lexical search, alias
  injection, deterministic lexical boosts, or reranking
- `hybrid-fusion`: lexical and semantic retrieval, reciprocal-rank fusion,
  aliases, and deterministic boosts; no reranking
- `hybrid-reranked`: the hybrid-fusion pipeline followed by OpenAI reranking

The default `balanced` production mode uses hybrid fusion without expansion or
reranking and defaults to 10 results. `conservative` also defaults to 10 results
with both stages disabled; `tokenmax` defaults to 25 with both enabled.
This keeps the broad candidate coverage and avoids paying the reranker latency
on every normal search. `tokenmax` and the explicit `hybrid-reranked`
evaluation arm retain reranking for deliberate high-cost or experimental use.
Normal search uses the `contextual` policy. It adds a soft preference for an
explicitly requested page type and discounts weak semantic matches that also
have a keyword hit. Explicit raw evidence requests bypass those adjustments.
The previous `combined` policy handles full-title matches for entity queries,
canonical-page preference over
attachments unless raw evidence is requested, and active-task preference for
current-state queries. Retrieval evaluations can select `baseline` or any
individual policy with `--ranking-policy`, or compare policies with
`eval compare --policies ...`.

Graph traversal remains opt-in. The `combined-graph-relational` policy performs
a bounded bidirectional one-hop expansion from the top fused seeds only for
queries with explicit relationship language. Candidates retain graph-path
provenance, hop count, direction, and score contribution. Broader one-hop and
two-hop policies remain available for controlled evaluation, but are not
production defaults because they can displace strong direct matches.

```bash
bigbrain eval compare \
  --cases ~/.config/bigbrain/evals/retrieval-dev-v2.jsonl \
  --mode balanced \
  --arm hybrid-fusion \
  --policies combined,combined-graph-relational \
  --reference-policy combined \
  --markdown
```

Query expansion is disabled for all four arms so it does not become an
uncontrolled fifth variable. Semantic arms fail closed when API access,
embeddings, or the provider are unavailable instead of silently degrading to
lexical retrieval. `--no-ai` can therefore only be combined with
`lexical-only`.

### Hierarchical indexing

Each page is the parent of a set of independently reusable inputs. A page up
to 8,000 UTF-8 bytes of normalized embedding text gets a full-document vector.
Longer pages use a bounded overview with the title, aliases, summary, outline
and available opening text. Authored summaries get separate vectors.
Pages with multiple heading blocks, at least three timeline entries or over
1,500 bytes also get passages. Section vectors include heading ancestry.
Timeline entries retain visible date and text. Hidden timeline metadata stays
out of the payload. Long passages split at UTF-8 character boundaries, preferring
whitespace. Identical passages on one page share an input.

The page slug links child rows to their parent. Child keys include the input
digest. Sync compares model, payload version, key and input hash, then associates
unchanged vectors with the current revision. The provider receives batches of
up to 32 inputs from one page. A late completion checks the indexed revision
inside the transaction before storing vectors. Search excludes unverified legacy
rows and outdated representations, even when a refresh is blocked or fails.

On upgrade, run `bigbrain sync --no-ai --json` to reconcile existing vectors
and review the input budget. This updates local indexes without generating
vectors. Subsequent AI-enabled syncs use the configured provider and limits.

A normal sync makes no provider requests when the pending work exceeds either
limit. Use `bigbrain sync --batch --json` to authorize one billable batch within
both limits. A page larger than the input limit can span several batches. Each
run skips inputs already saved for that revision. Check `outstanding_work` and
`pending_reason` before requesting another batch. Resolve provider errors
before retrying. The MCP `maintenance/sync` tool offers equivalent
`embedding_mode` choices of `auto`, `offline` and `batch`.

Use `bigbrain sync --status --json` or MCP `about.last_full_sync` to read the
last full scan without running one. A partial scan has pending embeddings.
A failed scan preserves the previous recent-files cursor. The checkpoint
describes that scan only. Check the individual write receipt for newer edits.

Page and task writes index changed paths and inbound link resolution together.
Full sync still discovers external file changes and repairs derived indexes.

Semantic retrieval selects the strongest passage or root per parent. SQLite
streams vectors ordered by source, scoring every query variant with one decode.
PostgreSQL selects the closest match per page before applying the global limit.
Whole-page reranking and context packing retain their original byte budgets.
For a narrower read, use the fused result's embedding key and revision with
the MCP read tool. The runtime rebuilds the requested text from current Markdown.

### Relevant files

- [embedding-payload.js](./embedding-payload.js) builds page and passage inputs.
- [embedding-index.js](./embedding-index.js) plans, generates and verifies revisions.
- [search.js](./search.js): retrieval orchestration, expansion, weighted RRF, and bounded whole-page context
- [openai.js](./openai.js): embeddings, optional query expansion, and reranking
- [db.js](./db.js): FTS5 lookup and page metadata access for ranking
- [sync.js](./sync.js): keeps the search index and embeddings aligned with markdown

### Outreach MCP workflow

The `overlays/outreach/*` tool family uses owner-scoped overlay records and canonical Brain context, with equivalent `overlays_outreach_*` aliases. Reads require `brain:read`; mutations require create/write scope and page-edit role permission. Tools do not transmit external messages.

- `get`, `audiences/list` and `audiences/update` establish the audience. `target_organization_slugs` switches to direct people discovery at supplied companies; otherwise stage organization discoveries first.
- `candidates/create`, `candidates/resolve`, `organizations/list`, `organizations/ready` and `organizations/record_discovery` support approved-company research. Completion markers preserve the researched scope and evidence notes without introducing a background job system.
- `people/list` and `people/ready` hydrate person identity, title/company context, personal contact routes and pending/qualified audience fits. Draft preparation can happen while person review is pending. `context` returns attributed Brain history, not permission to disclose it.
- `candidates/update_draft` holds exact personalized proposed text before a canonical person page exists. After approved filing/linking, `messages/sample` and `messages/update_draft` save a template-attributed canonical draft. Updating text invalidates exact-text approval.
- `messages/ready` selects only unsent exact-approved drafts for qualified people in non-paused audiences with a found contact route. The send skill still verifies live conversation and user authorization. `messages/record_sent` records a verified send; it never performs transmission.
- `messages/due` returns sent, unreplied messages at a fixed returned `as_of`, ordered by due timestamp. Follow `next_cursor` without changing the cutoff. Do not mutate a paginated selection while relying on offsets; freeze the bounded batch first or re-fetch the first actionable page after processing it.
- `messages/review_response` appends response evidence and updates `next_check_at`. The first check is 24 hours after send. Confirmed no-reply checks double 24h to 48h, 96h and a 168h cap. Unavailable checks retry after one hour without counting as no-reply. Confirmed replies stop the no-reply schedule. Person response summaries are derived from message records; qualification is not overwritten by reply state.

Every mutation must use the latest revision and verify exact read-back. Legacy sent records missing scheduling fields remain eligible via the due reader. No automation is installed or started by tool registration.
