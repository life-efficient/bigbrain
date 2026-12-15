# BigBrain engineering audit

15 December 2026 | Local main at `efb5940` | Package 1.0.1

## Decision

Keep ordinary Markdown as the authoritative record for authored knowledge. Give each Brain one service responsible for coordinating edits, indexing, ingestion and backup. Keep the local and hosted options. A local service can run on demand. The most important improvement is that a human and two agents can update the same Brain, recover from a crash and tell which changes actually took effect.

Fix the visibility race and Demo mode before relying on privacy during concurrent work or screen sharing. Next, make retries safe and keep outdated content out of search. Start with narrow fixes in the existing code. A wholesale rewrite would make it difficult to compare the two systems on real workflows.

## Evidence and limits

- Reviewed the runtime, CLI, MCP, dashboard, Electron integration, storage, event collection, overlays, packaging, skill contracts and tests. Reviewed selected paths in depth. This was an engineering audit of the checkout, which was 16 commits ahead of its local origin/main reference. Deployed versions and live Brain contents were outside scope.
- Ran `npm test` under Node 26.3.0 with an isolated home. The initial run had 890 passes, 10 failures and seven skips. Local PostgreSQL 17 without vector still skipped seven. With an isolated pgvector/pgvector:pg16 container and TEST_DATABASE_URL, **897 passed, 10 failed, zero skipped** across 146 test files. All seven database tests passed. Release workflows use Node 22, which was not exercised.
- Built `npm run mcp:bundle` from a clean Git archive using installed dependencies and verified its SHA-256 file. No signed desktop build, hosted rollout, production-scale benchmark, live provider call or interactive accessibility test was performed.
- Reproductions below used synthetic files, SQLite fixtures, in-memory builds or test doubles. Other findings follow from source inspection. No evidence here establishes that a real page was disclosed or lost. All file references use the audited revision.

## Findings in priority order

### 1. Protect private content

**P0 · A body edit can restore public visibility.** Reproduced in SQLite-backed fixtures. In `src/bigbrain/page-ops.js:402-459`, pause a body edit in validateExisting after it reads a public page. Complete the change to internal through updatePageVisibility at lines 609-648, then release the edit. The resulting Markdown is public again and the visibility timeline entry is gone. Only the body writer takes the lock at line 1256.

Route all writers through a common operation that reads the latest revision under lock, validates the change, writes a temporary sibling and atomically renames it. Preserve permissions. Recheck revisions for external edits, acquire both paths in stable order on moves and recover abandoned locks safely. Audit direct writes at lines 216, 498, 593 and 993. A host-local temporary lock cannot coordinate independent machines. Start with one writer per Brain. Test both orderings, two processes, a killed writer, and a concurrent rename. A stale edit must either conflict or preserve the newer visibility and both timeline entries.

**P0 · Demo mode can display real identifiers.** A synthetic node retained its original slug after its title changed in `src/dashboard-client/demo-mode.js:151-157`. Search matches and renders that slug in `src/dashboard-client/main.jsx:654-655,900,947,1268-1289`. Also, a late visibility response at lines 806-820 replaces the preview without checking which page or mode is active. Entering Demo clears the old preview but cannot stop this assignment.

Immediately hide real search metadata and guard asynchronous results by view generation, slug and mode. Then serve an entirely synthetic dataset in an isolated demo session with writes disabled. This also avoids disclosing real relationships through the topology. Test distinctive sentinel values across search, previews, graph labels, paths, clipboard and history. Delay a save until after navigation, close and entry into Demo. No real content should reappear.

**P1 · Semantic results can quote removed text.** Reproduced by embedding a page with a stub, editing it, syncing offline and using a mock query vector. An obsolete snippet survived. See `src/bigbrain/sync.js:75-108`, `search.js:498-538` and `db.js:1529-1578`. The refresh decision does not enforce eligibility at read time. Store the current embedding input digest with the indexed page. Reject mismatched or unverified vectors, including legacy fallbacks, and build snippets from current authorized text. Check offline, cap exceeded, provider failure, out-of-order completion and successful refresh on both backends. Keep lexical results available throughout.

### 2. Make writes and recovery trustworthy

| Priority and evidence | Consequence | Change and acceptance test |
| --- | --- | --- |
| P1 · MCP task writes, source review. `src/bigbrain/mcp-server.js:440-455,569-579,1069-1093,1331-1336` | Sync or backup can fail after the task was saved and before separate provenance is recorded. A generic failure invites a duplicate retry. | Persist an operation ID and provenance intent before applying the change. Return the saved revision and individual maintenance states. Fail each step and retry the same ID. Expect one edit, one timeline entry and recoverable provenance. |
| P1 · Git backup, reproduced with a fake Git runner. `mcp-server.js:1707-1732` | A successful commit followed by a failed push leaves a clean tree. The next attempt exits after status. The backup can remain local indefinitely. | Track the specific unpushed backup and retry even with no file changes. Isolate the backup index from unrelated staged files. Verify an offline push, restart, clean retry and no unrelated commits. |
| P1 · Shared groups, reproduced by failing a member insert in SQLite. `db.js:1312-1347` | A replacement left the new title and zero members. Both adapters run a sequence of independent statements. | Replace header and members in a single transaction. Use a checked-out PostgreSQL client. Fail midway and compare all fields and ordered members with the original. |
| P1 · Event registry, reproduced. `inbound-events.js:488-508,1609-1628` | Two stores loaded revision 1 and each added a distinct Brain via update. Revision 3 retained only one. The lock covers save, while mutation uses a prior snapshot. A crashed process can also strand the empty lock file. | Lock before reloading and running the mutator, or use revision comparison and retry. Reject stale full replacements. Verify two concurrent adds, a process death and recovery without stealing a live lock. |
| P1 · Timeline migration, source review. `cli.js:585-595,1051`, `timeline-migrate.js:77-78` | Passing both dry-run and apply selects apply. | Reject conflicting flags before opening a Brain. Test both orders and compare file digests. |
| P1 · Database migration, source review. `postgres-migrate.js:6-34,145-193`, `db.js:293,1939-1955` | BEGIN and subsequent queries use the pool without pinning the session. The page insert omits page_kind so attachment rows default to canonical until repaired. Destination audit rows are cleared and replaced. | Require an empty target by default and show an explicit preflight inventory for replacement. Pin one client, take a consistent source snapshot, preserve kinds, and roll back on failure. Test a sidecar, existing audit rows and concurrent pool traffic. |

The SQLite migration is a partial transfer. It does not copy overlay records, group membership, roles or automation state. The current guide describes an index copy in `docs/postgres-migration.md:63`. Make the distinction explicit in the command. A Markdown restore alone cannot reconstruct the user's workflow state. Add a separate versioned export with a manifest, per-table counts, checksums, identity checks and an isolated restore rehearsal. Exclude credentials from portable exports and document reconnection.

### 3. Reduce cost and simplify interfaces

| Area | Evidence | Recommended change and verification |
| --- | --- | --- |
| Sync | `src/bigbrain/mcp-server.js:1331`, `sync.js:28-82` scan and parse the corpus and revisit links after writes. | Index changed paths and affected inbound links, coalesce bursts and retain full reconciliation for manual edits. Compare incremental and rebuilt indexes after creates, edits, moves, deletions and sidecar changes. Measure files read per edit. |
| SQLite search | `search.js:498-542`, `db.js:1200-1205,1631-1635` materialize vectors and page metadata, then parse vectors per query. A synthetic 130,000-argument call hit a stack limit. This is a stress case, not a measured production threshold. | Filter compatible rows first, stream and decode once, keep bounded top results and hydrate winners in batches. Preserve permission filtering before ranking. Compare ordering, recall, memory and p95 latency at 1k, 10k and 100k pages using the retrieval harness. |
| SQLite lifetime | `db.js:24-33`, `sync.js:181`. A writable handle remained open after optional close in a fixture. | Give both SQLite modes an explicit close method. Distinguish borrowed handles from owned ones. Repeat sync and verify handles close on success and exception. |
| Outreach | `overlays/outreach.js:24-50,455-462` reads seven record sets and filters prospects and messages for every person. Both outreach.jsx and outreach-styles.js changed in 22 of the last 100 commits. | Group by slug once. Split summary counts, paged audience members and on-demand contact history. Compare output and query count under a large synthetic audience and preserve owner scoping. |
| MCP contracts | `mcp-server.js:1455-1473,1951-1953,3823-3841`, `task-ops.js:174-235` advertise a task update title that is ignored. | Generate validation and argument mapping from one command definition. Support a title edit with stable path or reject explicitly. Round-trip every declared mutable field through each adapter. |
| Bridge | `mcp-http-stdio-bridge.js:48-75`. A deferred fetch held cancellation and ping behind tools/call. | Keep initialization ordered, dispatch bounded concurrent requests by ID and abort locally. Test ping, cancellation and shutdown during a stalled call. |
| Dashboard loading | `src/dashboard-client/main.jsx:393-447` ties six to eight requests to the assignee. Initial default selection can repeat them. One optional failure can replace the entire view. | Load identity once, fetch by active view, isolate errors and cancel stale requests. Verify assignee changes request only tasks and explorer failure leaves tasks usable. |
| Dashboard bundle | Clean build emitted 26,393,773 bytes. An in-memory fallback build dropped from 26.30 MB to 2.90 MB with minification and no inline map. Direct server reads and serves JS with no-store. See `scripts/build-dashboard-client.mjs:13-45`, `scripts/watch-dashboard-client.mjs:11-21`, `src/bigbrain/dashboard.js:545-592`. | Share build options including the particle teardown fix, currently limited to the packaged path. Keep maps in development, split graph engines by demand and cache content-hashed public assets. Start with a 3.5 MB total JS budget for the minified build. Check graph teardown in all paths. |
| Keyboard access | `main.jsx:597-626,1179-1189,1635-1669,1784-1793`, `dashboard.js:796,2211-2216`. Modal focus can escape, global shortcuts remain registered and populated source pills lack a specific visible focus treatment. | Use a shared dialog primitive and scope shortcuts. Verify Tab, Shift+Tab, slash, Escape and restored focus. Use subtle color changes for keyboard focus. |
| Installation | `README.md:19` pins agent setup to v0.17.0 while package and changelog identify 1.0.1. | Generate the installation link from the intended published release, with a release check for drift. Verify the installation path from an empty home. |

## A different way to use BigBrain

The organizing idea is that a user should be able to answer three questions without reading logs. What changed? What needs my judgment? What can I trust? The following are product proposals, not descriptions of shipped features.

1. **Open on decisions and changes.** Default to a short view of commitments due, conflicting updates, unresolved captures and important changes since the last visit. Give each item a reason, evidence link and action. Keep the graph as an exploration tool. Let the user pin a different start view. Measure time to resolve a failed capture and clicks to find the source of an edit.
2. **Make ingestion reviewable from source to outcome.** A captured meeting should show one record that links the original evidence, meeting page, changed people or projects, proposed tasks and exceptions. A duplicate delivery should reopen the same record. Separate “received”, “filed”, “indexed” and “backed up”. Retry only the failed step. Offer a diff before ambiguous merges, broad edits or publication. Let routine authorized updates continue automatically.
3. **Give agents a way to resolve conflicts.** Return a revision with every read. Accept scoped patches such as adding evidence or completing a task. If the page changed, show the changed fields and allow independent edits to merge. Require review for conflicting facts, visibility changes and identity merges. Keep a reversible history. Undo creates a new revision with the same permission checks.
4. **Make evidence useful at the point of reading.** Keep each subject page a short briefing. Link important claims to dated evidence and surface newer contradictions alongside them. Preserve same-basename indexed sidecars for raw artifacts. Show the latest verified revision beside search results and explain omitted context. If the top page exceeds the context budget, offer an explicit section retrieval tool with source anchors. Keep the existing whole-page contract intact.
5. **Make workflows replaceable.** Treat deals, outreach and relationship reviews as views and actions over shared people, organizations and tasks. Give each module a small contract for commands, read models, permissions, UI routes and migrations. Start with outreach because it changes frequently. Avoid a general third-party plugin platform until two internal modules use the same contract successfully.

### Worked example

Two agents process the same meeting while a person edits a project summary. The collector saves the source once, using the provider identity and source ID. The second delivery returns the existing operation. Each proposed edit names a Brain, target, base revision and evidence. A new timeline entry can be appended safely. A conflicting summary goes to review. The person sees “Meeting filed · 2 tasks added · 1 conflict · backup pending”. Opening the conflict shows the current text, proposed change and source passage. A later Git retry changes only the backup status.

## Target architecture

Keep one deployable runtime per Brain and use modules inside it. Preserve both run-on-device and connect-to-server setup paths. Keep CLI, MCP, HTTP and Electron as clients of the same commands. The local CLI can run the same command code directly when it holds exclusive ownership. A running service remains the writer while active.

| Boundary | Owns | Recovery contract |
| --- | --- | --- |
| Content | Markdown, attachments, stable page IDs, aliases, revisions and visibility | Reopen files independently. Import manual edits as new revisions. Detect ambiguous moves. |
| Operations | Durable command receipts, provenance, source delivery IDs, pending jobs and retries | Recover interrupted changes by operation ID and expected file digest. Never replay a completed edit blindly. |
| Workflow state | Membership, sharing, overlays, review decisions and cursors | Back up and restore with the matching Brain. Treat these records as durable. |
| Derived data | Full-text index, embeddings, link graph, counts and caches | Rebuild from authorized current content and workflow records. Report revision lag. |
| Interfaces | Capability discovery, transport, authentication, rendering and local UI state | Shared command tests prove identical validation and results. Permissions are enforced in the runtime on every path. |

**Commit protocol.** Validate identity and access, bind the request ID to actor, Brain and payload digest, then persist a pending operation with the expected before and after digests. Under the common writer lock, recheck the base revision and replace the file. Complete the receipt, provenance and queued work in one database transaction. If the process dies between file replacement and database commit, inspect the file on recovery. A matching after digest completes the receipt, a matching before digest permits a guarded retry, and any other value requires reconciliation. Multi-file operations need a manifest and per-file progress. A database transaction alone cannot roll back a filesystem rename.

**Read consistency.** Return the saved page directly. Refresh essential lexical and link data for changed paths promptly. Defer embeddings and remote Git work. Expose indexed revision and pending work. Never use stale visibility information to authorize public reads. Fail closed when a sharing decision is ambiguous. Workers must check the intended revision before publishing derived results.

**Trade-off.** This adds a journal, recovery paths and backup obligations. In return it preserves offline editing, ordinary Git diffs and existing Brain homes. Making the database authoritative for all content would simplify multi-record transactions but would also change external editing, portability and restore behavior. Revisit that option if simultaneous multi-host writing becomes a firm requirement. Keep federated writes out of this migration.

## Test baseline and release policy

The ten failures fall into the following groups. Paths are relative to `test/bigbrain/`. Treat these as test triage, separate from the newly reproduced issues.

| Failing tests | Interpretation and next check |
| --- | --- |
| `frontmatter-query.test.mjs:13`, `mcp-server.test.mjs:698` | Numeric YAML fields arrive as numbers while both tests expect strings. Define a typed result contract for raw and quoted scalars, verify existing consumers, then align the adapters and tests. |
| `deal-drag.test.mjs:6` | Expects nine columns. The schema and UI both define eight stages. Assert stage identity against the schema plus an unknown-record fixture. |
| `graph-visualizers.test.mjs:92` | Test expects upstream-only edges. The focused network traverses both directions in `graph/focused-network-data.js:53-85`. Label the bidirectional network clearly and keep upstream evidence separately testable. |
| `dashboard-preload.test.mjs:103`, `graph-visualizers.test.mjs:633`, `stream-pagination-ui.test.mjs:99` | Source patterns assume inline navigation, a particular prop spelling and singular pageType. Test selection, visible label settings and pagination reset through rendered behavior before changing expectations. |
| `stream-source-filter-ui.test.mjs:65` | Missing direct focus selector has a plausible user impact because global outlines are suppressed. Check populated and empty pills with keyboard input and computed styles. |
| `keep-in-touch-skill.test.mjs:5`, `page-skills.test.mjs:8` | Five steps versus four and a 74-line file versus a 50-line ceiling. Preserve substantive workflow assertions. Review whether to shorten the skills or retire size-only constraints. |

Only the macOS and MCP release workflows are checked in. Both are tag oriented. Add pull-request checks for the supported Node baseline and current development version, PostgreSQL with pgvector, fixture-based CLI/MCP parity, a clean dashboard build and a small rendered interaction suite. Make an unavailable database fail the dedicated database job. Track the ten known failures individually until resolved. Do not silently exclude them or normalize the failed run as a passing baseline.

## Delivery sequence

| Order | Reviewable change | Exit condition |
| --- | --- | --- |
| 1 | Add failing race and stale-result fixtures. Patch page writers, isolate Demo, reject ambiguous migration flags and guard visibility responses. | No stale writer restores publication, no real sentinel appears in Demo, no conflicting flags write files. |
| 2 | Fix group transactions, event updates, database handle lifetime, pending Git pushes and migration preflight. Add PR checks and resolve the ten existing failures by demonstrated behavior. | Full SQLite and PostgreSQL suite green with zero unexpected skips. Crash and rollback fixtures preserve prior state. |
| 3 | Pilot shared commands and durable receipts on task updates. Keep public tool names and response fields compatible. | Same request across transports yields one revision. Simulated failure at each boundary recovers with provenance and an accurate status. |
| 4 | Introduce incremental indexing in shadow mode, compare against full rebuilds and switch reads only after parity. | Exact page, link and permission parity. No stale snippets. Publish ingestion throughput and search latency measurements on fixed fixtures. |
| 5 | Separate dashboard loading and build configuration. Split outreach reads and add the decision view, starting with unresolved ingestion. | Smaller bundle, no unrelated requests on assignee changes, usable keyboard navigation and one-step recovery for a failed backup. |
| 6 | Add portable state bundles, stable page IDs and rename aliases incrementally. | Restore into an empty isolated Brain and verify record counts, source links, memberships, visibility and old paths before enabling by default. |

For migration, start with fixture Brains and an opt-in local copy. Use additive schema changes, preserve old paths and compare shadow reads. Never dual-write two independent canonical copies. Before switching back, drain or reconcile pending operations, verify the last durable revision, and preserve new records for replay. Keep the current full sync as a repair path. Roll back the new reader on any access mismatch or unexplained missing result.

**First implementation cut.** Ship the body/visibility concurrency fixture and fix together. Independently isolate Demo mode. Both reduce immediate risk and can be reviewed without committing to the larger architecture.
