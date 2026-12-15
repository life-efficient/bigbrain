import {
  getBacklinks,
  getPageContentRecordsBySlugs,
  hasSearchablePageEmbeddings,
  getOutgoingLinks,
  getPagesBySlugs,
  lexicalSearch,
  iterateSqliteEmbeddings,
  loadSqliteMatchText,
  listPageAliasRecords,
  semanticSearch,
} from './db.js';
import { applyRankingSignals } from './ranking-signals.js';
import { embeddingRows } from './embedding-index.js';
import { buildRankedRetrievalContext } from './retrieval-context.js';
export { buildRankedRetrievalContext, formatRetrievalContext } from './retrieval-context.js';
import { buildFullDocumentEmbeddingInput } from './embedding-payload.js';
import { contentRevision } from './content-writer.js';
import { pageIdentity } from './page-identity.js';
import { parseMarkdownPage } from './markdown.js';
import { embedTexts, expandQueryVariants, rerankSearchResults } from './openai.js';

const RRF_K = 60;
const HIGH_MATCH_FLOOR = 0.85;
const SOLID_MATCH_FLOOR = 0.6;
const DIAGNOSTIC_PREVIEW_MAX_CHARACTERS = 240;

export const DEFAULT_SEARCH_MODE = 'balanced';
export const RETRIEVAL_ABLATION_ARMS = Object.freeze({
  'lexical-only': Object.freeze({
    lexical: true,
    semantic: false,
    aliases: true,
    deterministicBoosts: true,
    rerank: false,
  }),
  'semantic-only': Object.freeze({
    lexical: false,
    semantic: true,
    aliases: false,
    deterministicBoosts: false,
    rerank: false,
  }),
  'hybrid-fusion': Object.freeze({
    lexical: true,
    semantic: true,
    aliases: true,
    deterministicBoosts: true,
    rerank: false,
  }),
  'hybrid-reranked': Object.freeze({
    lexical: true,
    semantic: true,
    aliases: true,
    deterministicBoosts: true,
    rerank: true,
  }),
});
export const RANKING_EXPERIMENT_POLICIES = Object.freeze({
  baseline: Object.freeze({
    queryContainsTitle: false,
    canonicalKind: false,
    activeState: false,
    graphDepth: 0,
  }),
  'title-match': Object.freeze({
    queryContainsTitle: true,
    canonicalKind: false,
    activeState: false,
    graphDepth: 0,
  }),
  'canonical-kind': Object.freeze({
    queryContainsTitle: false,
    canonicalKind: true,
    activeState: false,
    graphDepth: 0,
  }),
  'active-state': Object.freeze({
    queryContainsTitle: false,
    canonicalKind: false,
    activeState: true,
    graphDepth: 0,
  }),
  contextual: Object.freeze({
    queryContainsTitle: true,
    canonicalKind: true,
    activeState: true,
    rankingSignals: true,
    graphDepth: 0,
  }),
  combined: Object.freeze({
    queryContainsTitle: true,
    canonicalKind: true,
    activeState: true,
    graphDepth: 0,
  }),
  'graph-one-hop': Object.freeze({
    queryContainsTitle: false,
    canonicalKind: false,
    activeState: false,
    graphDepth: 1,
  }),
  'combined-graph-one-hop': Object.freeze({
    queryContainsTitle: true,
    canonicalKind: true,
    activeState: true,
    graphDepth: 1,
  }),
  'combined-graph-two-hop': Object.freeze({
    queryContainsTitle: true,
    canonicalKind: true,
    activeState: true,
    graphDepth: 2,
  }),
  'combined-graph-relational': Object.freeze({
    queryContainsTitle: true,
    canonicalKind: true,
    activeState: true,
    graphDepth: 1,
    graphRelationalOnly: true,
  }),
});
export const DEFAULT_RANKING_POLICY = 'contextual';
export const SEARCH_MODE_BUNDLES = Object.freeze({
  conservative: Object.freeze({
    expansion: false,
    rerank: false,
    searchLimit: 10,
    innerLimit: 30,
    tokenBudget: 4000,
    titleBoost: 1.25,
  }),
  balanced: Object.freeze({
    expansion: false,
    rerank: false,
    searchLimit: 10,
    innerLimit: 30,
    tokenBudget: 12000,
    titleBoost: 1.25,
  }),
  tokenmax: Object.freeze({
    expansion: true,
    rerank: true,
    searchLimit: 25,
    innerLimit: 50,
    tokenBudget: null,
    titleBoost: 1.25,
  }),
});

export function searchModesReport(activeMode = DEFAULT_SEARCH_MODE) {
  return {
    default_mode: DEFAULT_SEARCH_MODE,
    default_ranking_policy: DEFAULT_RANKING_POLICY,
    active_mode: normalizeSearchMode(activeMode),
    bundles: SEARCH_MODE_BUNDLES,
  };
}

export async function searchBrain({
  db,
  config,
  query,
  limit = null,
  mode = DEFAULT_SEARCH_MODE,
  expand = undefined,
  explain = false,
  apiKey = process.env.OPENAI_API_KEY,
  reranker = rerankSearchResults,
  queryEmbedder = embedTexts,
  ablationArm = null,
  strictRetrieval = false,
  rankingPolicy = DEFAULT_RANKING_POLICY,
} = {}) {
  const warnings = [];
  const resolvedMode = normalizeSearchMode(mode);
  const modeBundle = SEARCH_MODE_BUNDLES[resolvedMode];
  const resolvedAblationArm = normalizeRetrievalAblationArm(ablationArm);
  const ablationProfile = resolvedAblationArm ? RETRIEVAL_ABLATION_ARMS[resolvedAblationArm] : null;
  const resolvedRankingPolicy = normalizeRankingExperimentPolicy(rankingPolicy);
  const rankingProfile = RANKING_EXPERIMENT_POLICIES[resolvedRankingPolicy];
  const resolvedLimit = normalizeLimit(limit, modeBundle.searchLimit);
  const intent = classifyQueryIntent(query);
  const expansionEnabled = resolvedAblationArm
    ? false
    : expand === undefined ? modeBundle.expansion : Boolean(expand);
  const queries = await resolveQueries({ query, config, apiKey, warnings, expansionEnabled });
  const innerLimit = Math.max(resolvedLimit * 3, modeBundle.innerLimit);
  const lexicalEnabled = ablationProfile?.lexical ?? true;
  const semanticEnabled = ablationProfile?.semantic ?? true;
  // Start semantic I/O before scheduling SQLite's synchronous lexical work.
  const semanticPromise = semanticEnabled
    ? semanticSearchLists({ db, config, queries, limit: innerLimit, apiKey, queryEmbedder })
    : Promise.resolve({ lists: [], skippedReason: null });
  const lexicalPromise = Promise.resolve().then(async () => lexicalEnabled
    ? (await Promise.all(queries
      .map((candidate) => lexicalSearch(db, safeFtsQuery(candidate), innerLimit))))
      .filter((rows) => rows.length > 0)
    : []);
  // Drain both branches before returning or throwing so callers can close the DB.
  const [lexicalOutcome, semanticOutcome] = await Promise.allSettled([lexicalPromise, semanticPromise]);
  if (lexicalOutcome.status === 'rejected') throw lexicalOutcome.reason;
  const lexicalLists = lexicalOutcome.value;
  let semanticLists = [];
  if (semanticOutcome.status === 'rejected') {
    if (strictRetrieval) throw semanticOutcome.reason;
    warnings.push(formatWarning('semantic search unavailable; falling back to lexical-only results', semanticOutcome.reason));
  } else {
    semanticLists = semanticOutcome.value.lists;
    if (semanticOutcome.value.skippedReason) {
      if (strictRetrieval) throw new Error(semanticSkipWarning(semanticOutcome.value.skippedReason));
      warnings.push(semanticSkipWarning(semanticOutcome.value.skippedReason));
    }
  }
  // Natural-language questions often contain a word absent from every page.
  // Only broaden an empty search. Keep names and single-word hits strict.
  if (lexicalEnabled && !lexicalLists.length && !semanticLists.some(rows => rows.length)) {
    const partial = partialKeywordQuery(query);
    if (partial) {
      const matches = await lexicalSearch(db, partial, innerLimit);
      if (matches.length) {
        lexicalLists.push(matches);
        warnings.push('No complete keyword match. Partial matches contain at least two query terms. Verify the evidence before answering.');
      }
    }
  }
  const intentWeights = weightsForIntent(intent, modeBundle);
  let fused = fuseRankedLists(
    [
      ...semanticLists.map((rows) => ({ list: rows, k: effectiveRrfK(RRF_K, intentWeights.vectorWeight), source: 'semantic' })),
      ...lexicalLists.map((rows) => ({ list: rows, k: effectiveRrfK(RRF_K, intentWeights.keywordWeight), source: 'lexical' })),
    ],
    Math.max(resolvedLimit, innerLimit),
  );
  if (ablationProfile?.aliases ?? true) {
    await addAliasCandidates({ db, results: fused, query });
    applyAliasHits(fused, query);
  }
  if (ablationProfile?.deterministicBoosts ?? true) {
    boostResultsForQuery(fused, query, intentWeights);
  }
  if (rankingProfile.graphDepth > 0 && (!rankingProfile.graphRelationalOnly || shouldExpandGraphForQuery(query))) {
    fused = await expandGraphCandidates(db, fused, { depth: rankingProfile.graphDepth });
  }
  applyRankingExperimentPolicy(fused, {
    query,
    intent,
    profile: rankingProfile,
  });
  stampEvidence(fused);
  fused.sort((left, right) => right.score - left.score || left.slug.localeCompare(right.slug));
  const rerankEnabled = ablationProfile?.rerank ?? modeBundle.rerank;
  let reranking = { status: 'disabled' };
  if (rerankEnabled) {
    try {
      if (apiKey) {
        const reranked = await rerankResults({ db, config, apiKey, query, results: fused, reranker });
        fused = reranked.results;
        reranking = reranked.report;
        if (reranking.omitted_pages.length > 0) {
          warnings.push(`Whole-page reranking considered ${reranking.included_pages.length} page(s); ${reranking.omitted_pages.length} candidate(s) were outside its context or candidate limit. Unranked candidates retain their original order after that group.`);
        }
      } else {
        reranking = { status: 'skipped', reason: 'missing_api_key' };
        warnings.push('OpenAI reranking skipped because OPENAI_API_KEY is not set.');
      }
    } catch (error) {
      if (strictRetrieval && ablationProfile?.rerank) throw error;
      reranking = { status: 'failed' };
      warnings.push(formatWarning('OpenAI reranking unavailable; using pre-rerank order', error));
    }
  }
  const finalResults = fused.slice(0, resolvedLimit);
  const hydratedResults = await hydrateRankedResults(db, finalResults, config.brainId, query);
  const retrievalContext = buildRankedRetrievalContext(hydratedResults, {
    maxBytes: config.searchContextMaxBytes ?? config.answerContextMaxBytes,
  });
  if (retrievalContext.omitted_pages.length > 0) {
    warnings.push(`Retrieval context omitted ${retrievalContext.omitted_pages.length} page(s) due to missing content or the byte budget. No page content was truncated. Read omitted pages directly when needed.`);
  }
  return {
    mode: resolvedMode,
    intent,
    expanded: queries.length > 1,
    queries,
    lexical: (lexicalLists[0] ?? []).map((result) => compactResult(result, explain)),
    semantic: (semanticLists[0] ?? []).map((result) => compactResult(result, explain)),
    fused: hydratedResults.map(({ retrieval_content, getPassage, ...result }) => compactResult(result, explain)),
    retrieval_context: retrievalContext,
    reranking,
    ablation_arm: resolvedAblationArm,
    ranking_policy: resolvedRankingPolicy,
    ...(explain ? { explain: { mode: resolvedMode, intent, ablation_arm: resolvedAblationArm, ranking_policy: resolvedRankingPolicy, rerank_enabled: rerankEnabled, expansion_enabled: expansionEnabled } } : {}),
    warnings,
  };
}

/** @deprecated Use searchBrain and synthesize the answer in the calling harness. */
export async function queryBrain({
  db,
  config,
  question,
  query = null,
  limit = 6,
  mode = DEFAULT_SEARCH_MODE,
  expand = undefined,
  explain = false,
  apiKey = process.env.OPENAI_API_KEY,
  reranker = rerankSearchResults,
  queryEmbedder = embedTexts,
  rankingPolicy = DEFAULT_RANKING_POLICY,
} = {}) {
  const effectiveQuestion = question || query;
  const search = await searchBrain({
    db,
    config,
    query: effectiveQuestion,
    limit,
    mode,
    expand,
    explain,
    apiKey,
    reranker,
    queryEmbedder,
    rankingPolicy,
  });
  return {
    answer: null,
    preferred_sources: search.retrieval_context.included_pages.slice(0, 3),
    search,
    warnings: [
      'query is deprecated. Use search and answer from retrieval_context in the calling harness. BigBrain no longer generates answers.',
      ...search.warnings,
    ],
  };
}

// Resolve the match against the exact Markdown revision returned to the caller.
// A stored preview may be stale or end mid-sentence and is never used as evidence.
function selectPassage(page, key, terms) {
  const rows = embeddingRows(page);
  const match = rows.get(key);
  if (match && match.kind !== 'overview' && match.kind !== 'full_document') return match;

  // Keyword hits and broad page matches have no specific child. Prefer a
  // passage containing query terms in its body, excluding the common title.
  let best = rows.get('overview');
  let bestScore = 0;
  for (const row of rows.values()) {
    if (row.kind === 'full_document' || row.kind === 'overview') continue;
    const body = row.text.slice(row.text.indexOf('\n\n') + 2);
    const tokens = new Set(comparableTokens(body));
    const score = terms.filter(term => tokens.has(term)).length;
    if (score > bestScore || (!best && row.kind === 'page_summary')) {
      best = row;
      bestScore = score;
    }
  }
  return best;
}

async function hydrateRankedResults(db, results, brainId, query) {
  const terms = [...new Set(comparableTokens(query))];
  const rows = await getPageContentRecordsBySlugs(db, results.map((result) => result.slug));
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  return results.map((result) => {
    const row = bySlug.get(result.slug);
    if (row?.body_markdown === undefined || row?.body_markdown === null) return { ...result, retrieval_content: '' };
    const page = parseMarkdownPage(row.body_markdown, row.slug);
    return {
      ...result, page_id: pageIdentity(brainId, row.slug, page.frontmatter),
      revision: contentRevision(row.body_markdown), retrieval_content: buildFullDocumentEmbeddingInput(page),
      getPassage: () => selectPassage(page, result.embedding_key, terms),
    };
  });
}

async function resolveQueries({ query, config, apiKey, warnings, expansionEnabled }) {
  if (!expansionEnabled || !shouldAutoExpandQuery(query)) return [query];
  try {
    return await expandQueryVariants({ query, model: config.openaiQueryModel, apiKey });
  } catch (error) {
    warnings?.push(formatWarning('query expansion unavailable; using the original query', error));
    return [query];
  }
}

function formatWarning(message, error) {
  if (!(error instanceof Error)) return message;
  const parts = [];
  if (error.message) parts.push(error.message);
  const causeMessage = extractCauseMessage(error.cause);
  if (causeMessage && causeMessage !== error.message) parts.push(`cause: ${causeMessage}`);
  const suffix = parts.length ? ` (${parts.join('; ')})` : '';
  return `${message}${suffix}`;
}

function semanticSkipWarning(reason) {
  switch (reason) {
    case 'missing_api_key':
      return 'semantic search skipped because OPENAI_API_KEY is not set.';
    case 'no_embeddings':
      return 'semantic search skipped because the index has no embeddings. Run sync with OPENAI_API_KEY set.';
    case 'no_queries':
      return 'semantic search skipped because no query text was available.';
    case 'no_query_vectors':
      return 'semantic search skipped because no query embedding vectors were generated.';
    default:
      return 'semantic search skipped.';
  }
}

function extractCauseMessage(cause) {
  if (!cause) return '';
  if (cause instanceof Error && cause.message) return cause.message;
  if (typeof cause === 'object' && typeof cause.message === 'string' && cause.message) return cause.message;
  return '';
}

export function shouldAutoExpandQuery(query) {
  const wordCount = countWords(query);
  if (wordCount < 4) return false;

  const normalized = query.toLowerCase().trim();
  const intent = classifyQueryIntent(query);
  if (intent === 'entity') return false;

  if (/\?/.test(query)) return true;
  if (/\b(recent|recently|current|currently|next|state|status|todo|mentioned?|advised?)\b/i.test(query)) return true;
  if (/\bwhat's\s+next\b/i.test(normalized) || /\bwhat\s+did\s+i\b/i.test(normalized)) return true;

  return wordCount >= 6;
}

async function semanticSearchLists({ db, config, queries, limit, apiKey, queryEmbedder }) {
  if (!apiKey) {
    return {
      lists: [],
      skippedReason: 'missing_api_key',
    };
  }
  if (!await hasSearchablePageEmbeddings(db, config.openaiEmbeddingModel)) {
    return {
      lists: [],
      skippedReason: 'no_embeddings',
    };
  }
  if (queries.length === 0) {
    return {
      lists: [],
      skippedReason: 'no_queries',
    };
  }

  const queryVectors = await queryEmbedder(queries, config.openaiEmbeddingModel, apiKey);
  if (queryVectors.length === 0) {
    return {
      lists: [],
      skippedReason: 'no_query_vectors',
    };
  }

  if (db.backend === 'postgres') {
    return {
      lists: (await Promise.all(queryVectors.map((queryVector) => semanticSearch(
        db,
        queryVector,
        Math.max(limit * 2, limit),
        { model: config.openaiEmbeddingModel },
      ))))
        .map((rows) => poolBestEmbeddingPerPage(rows).slice(0, limit)),
      skippedReason: null,
    };
  }

  // Stream by parent, score each decoded vector against all query variants,
  // and retain only the best passage per page before applying the global limit.
  const lists = queryVectors.map(() => []);
  const winners = queryVectors.map(() => null);
  let slug = null;
  function flush() {
    winners.forEach((winner, i) => {
      if (!winner) return;
      const list = lists[i];
      if (list.length < limit || winner.semantic_score > list.at(-1).semantic_score) {
        list.push(winner);
        list.sort((a, b) => b.semantic_score - a.semantic_score);
        if (list.length > limit) list.pop();
      }
      winners[i] = null;
    });
  }
  for (const row of iterateSqliteEmbeddings(db, config.openaiEmbeddingModel)) {
    if (slug !== row.source_id) flush();
    slug = row.source_id;
    const vector = row.vector;
    queryVectors.forEach((query, i) => {
      if (vector.length !== query.length) return;
      const score = cosineSimilarity(query, vector);
      if (!winners[i] || score > winners[i].semantic_score) {
        winners[i] = { slug, semantic_score: score, embedding_key: row.embedding_key,
          embedding_kind: row.embedding_kind, source: row };
      }
    });
  }
  flush();
  loadSqliteMatchText(db, lists.flat());
  const slugs = [...new Set(lists.flat().map(row => row.slug))];
  const metadata = new Map((await getPagesBySlugs(db, slugs)).map(row => [row.slug, row]));
  for (const row of lists.flat()) {
    const page = metadata.get(row.slug);
    Object.assign(row, { title: page?.title ?? row.slug, type: page?.type ?? null,
      page_kind: page?.page_kind ?? 'canonical', summary: page?.summary ?? '',
      frontmatter_json: page?.frontmatter_json, updated_at: page?.updated_at ?? null });
  }
  return { lists, skippedReason: null };
}

export function fuseResults(lexical, semantic, limit) {
  return fuseRankedLists(
    [
      ...(semantic.length ? [{ list: semantic, k: RRF_K, source: 'semantic' }] : []),
      ...(lexical.length ? [{ list: lexical, k: RRF_K, source: 'lexical' }] : []),
    ],
    limit,
  );
}

export function boostResultsForQuery(results, query, intentWeights = weightsForIntent(classifyQueryIntent(query))) {
  applyExactMatchBoost(results, query, intentWeights.exactMatchBoost);
  applyTitlePhraseBoost(results, query, intentWeights.titlePhraseBoost);
  applyTokenSetBoost(results, query, intentWeights.tokenSetBoost);
  applyLexicalTieBreak(results, query, intentWeights.lexicalTieBreakBoost);
}

function fuseRankedLists(lists, limit) {
  const scores = new Map();

  for (const { list, k, source = 'unknown' } of lists) {
    for (let rank = 0; rank < list.length; rank += 1) {
      const row = list[rank];
      const existing = scores.get(row.slug);
      const contribution = 1 / (k + rank);

      if (existing) {
        existing.score += contribution;
        existing.base_score = existing.score;
        existing.rank_contributions.push({ source, rank: rank + 1, contribution });
        if (!existing.snippet && row.snippet) existing.snippet = row.snippet;
        if (!existing.summary && row.summary) existing.summary = row.summary;
        if (!existing.title && row.title) existing.title = row.title;
        if (!existing.type && row.type) existing.type = row.type;
        if (!existing.page_kind && row.page_kind) existing.page_kind = row.page_kind;
        if (!existing.frontmatter_json && row.frontmatter_json) existing.frontmatter_json = row.frontmatter_json;
        if (!existing.updated_at && row.updated_at) existing.updated_at = row.updated_at;
        if (source === 'semantic' && (!existing.embedding_key || Number(row.semantic_score ?? 0) > Number(existing.semantic_score ?? 0))) {
          existing.embedding_kind = row.embedding_kind;
          existing.embedding_key = row.embedding_key ?? existing.embedding_key ?? null;
          existing.embedding_text = row.embedding_text ?? row.snippet ?? existing.embedding_text ?? '';
          existing.semantic_score = Number(row.semantic_score ?? existing.semantic_score ?? 0);
          if (row.snippet) existing.snippet = row.snippet;
        }
        if (source === 'lexical') existing.lexical_score = row.lexical_score ?? existing.lexical_score ?? null;
        if (source === 'lexical') existing.lexicalHits += 1;
        if (source === 'semantic') existing.semanticHits += 1;
      } else {
        scores.set(row.slug, {
          slug: row.slug,
          title: row.title ?? row.slug,
          type: row.type ?? null,
          page_kind: row.page_kind ?? 'canonical',
          summary: row.summary ?? '',
          frontmatter_json: row.frontmatter_json,
          updated_at: row.updated_at ?? null,
          snippet: row.snippet ?? '',
          embedding_kind: row.embedding_kind ?? null,
          embedding_key: row.embedding_key ?? null,
          embedding_text: row.embedding_text ?? row.snippet ?? '',
          score: contribution,
          base_score: contribution,
          lexical_score: row.lexical_score ?? null,
          semantic_score: row.semantic_score ?? null,
          lexicalHits: source === 'lexical' ? 1 : 0,
          semanticHits: source === 'semantic' ? 1 : 0,
          boosts: [],
          rank_contributions: [{ source, rank: rank + 1, contribution }],
        });
      }
    }
  }

  const entries = [...scores.values()];
  if (entries.length === 0) return [];

  const maxScore = Math.max(...entries.map((entry) => entry.score));
  if (maxScore > 0) {
    for (const entry of entries) {
      entry.score /= maxScore;
      entry.base_score = entry.score;
    }
  }

  return entries
    .sort((left, right) => (
      right.score - left.score
      || right.lexicalHits - left.lexicalHits
      || right.semanticHits - left.semanticHits
      || left.slug.localeCompare(right.slug)
    ))
    .slice(0, limit);
}

function poolBestEmbeddingPerPage(rows) {
  const best = new Map();
  for (const row of rows) {
    const existing = best.get(row.slug);
    if (!existing || Number(row.semantic_score ?? 0) > Number(existing.semantic_score ?? 0)) {
      best.set(row.slug, row);
    }
  }
  return [...best.values()].sort((left, right) => Number(right.semantic_score ?? 0) - Number(left.semantic_score ?? 0));
}

async function rerankResults({ db, config, apiKey, query, results, reranker }) {
  const candidateLimit = 30;
  const hydrated = await hydrateRankedResults(db, results.slice(0, candidateLimit));
  const { context, ...coverage } = buildRankedRetrievalContext(hydrated, {
    wholePagePrefix: true,
    maxBytes: config.searchContextMaxBytes ?? config.answerContextMaxBytes,
  });
  const candidates = hydrated.slice(0, coverage.included_pages.length);
  const report = {
    status: 'skipped',
    ...coverage,
    omitted_pages: [
      ...coverage.omitted_pages,
      ...results.slice(candidateLimit).map((result) => ({ slug: result.slug, reason: 'candidate_limit' })),
    ],
  };
  if (candidates.length < 2) return { results, report: { ...report, reason: 'fewer_than_two_complete_pages' } };
  const scores = await reranker({ model: config.openaiQueryModel, apiKey, query, results: candidates, context });
  if (!Array.isArray(scores) || scores.length !== candidates.length) {
    throw new Error('Reranker did not score every complete page; keeping the original order.');
  }
  const byIndex = new Map(scores.map((entry) => [entry.index, entry.score]));
  if (byIndex.size !== candidates.length || candidates.some((_, index) => (
    !Number.isFinite(byIndex.get(index)) || byIndex.get(index) < 0 || byIndex.get(index) > 1
  ))) {
    throw new Error('Reranker returned invalid page scores; keeping the original order.');
  }
  const ranked = results.slice(0, candidates.length).map((result, index) => {
    const rerankScore = byIndex.get(index);
    return {
      ...result,
      rerank_score: rerankScore,
      score: (result.score * 0.35) + (rerankScore * 0.65),
      boosts: [...result.boosts, { type: 'openai_rerank', score: rerankScore }],
    };
  }).sort((left, right) => (
    right.score - left.score
    || Number(right.rerank_score ?? 0) - Number(left.rerank_score ?? 0)
    || left.slug.localeCompare(right.slug)
  ));
  return {
    results: [...ranked, ...results.slice(candidates.length)],
    report: { ...report, status: 'completed' },
  };
}

function normalizeSearchMode(mode) {
  const value = String(mode || DEFAULT_SEARCH_MODE).trim().toLowerCase();
  if (Object.hasOwn(SEARCH_MODE_BUNDLES, value)) return value;
  throw new Error(`Invalid search mode: ${mode}. Expected one of: ${Object.keys(SEARCH_MODE_BUNDLES).join(', ')}.`);
}

export function normalizeRetrievalAblationArm(arm) {
  if (arm === null || arm === undefined || arm === '') return null;
  const value = String(arm).trim().toLowerCase();
  if (Object.hasOwn(RETRIEVAL_ABLATION_ARMS, value)) return value;
  throw new Error(`Invalid retrieval ablation arm: ${arm}. Expected one of: ${Object.keys(RETRIEVAL_ABLATION_ARMS).join(', ')}.`);
}

export function normalizeRankingExperimentPolicy(policy) {
  const value = String(policy || 'baseline').trim().toLowerCase();
  if (Object.hasOwn(RANKING_EXPERIMENT_POLICIES, value)) return value;
  throw new Error(`Invalid ranking experiment policy: ${policy}. Expected one of: ${Object.keys(RANKING_EXPERIMENT_POLICIES).join(', ')}.`);
}

export function shouldExpandGraphForQuery(query) {
  const text = String(query || '').trim().toLowerCase();
  if (!text) return false;
  return /\b(directly|linked?|links?|connect(?:ed|s)?|through|associated|cited by|leads? to)\b/.test(text)
    || /^which\s+(?:open\s+task\s+records|meeting\s+covered|kickoff\s+selected)\b/.test(text)
    || /^where\s+is\s+.+\s+collected\??$/.test(text);
}

export function applyRankingExperimentPolicy(results, {
  query,
  intent = classifyQueryIntent(query),
  profile = RANKING_EXPERIMENT_POLICIES.baseline,
} = {}) {
  if (profile.rankingSignals && !asksForRawEvidence(query)) applyRankingSignals(results, query);
  if (profile.queryContainsTitle && intent === 'entity') applyQueryContainsTitleBoost(results, query);
  if (profile.canonicalKind && !asksForRawEvidence(query)) applyCanonicalKindPreference(results);
  if (profile.activeState && shouldPreferActiveTasks(query, intent)) applyActiveTaskPreference(results);
}

export async function expandGraphCandidates(db, results, {
  depth = 1,
  seedLimit = 3,
  frontierLimit = 10,
  candidateLimit = 80,
  graphMultiplier = 1.1,
  hopDecay = 0.55,
} = {}) {
  const resolvedDepth = Math.max(0, Math.min(2, Math.trunc(Number(depth) || 0)));
  if (resolvedDepth === 0 || results.length === 0) return results;

  const bySlug = new Map(results.map((result) => [result.slug, result]));
  let frontier = [...results]
    .sort((left, right) => right.score - left.score || left.slug.localeCompare(right.slug))
    .slice(0, seedLimit)
    .map((result) => ({ slug: result.slug, score: result.score, path: [result.slug] }));

  for (let hop = 1; hop <= resolvedDepth && frontier.length > 0; hop += 1) {
    const proposals = new Map();
    for (const origin of frontier) {
      const [outgoing, backlinks] = await Promise.all([
        getOutgoingLinks(db, origin.slug),
        getBacklinks(db, origin.slug),
      ]);
      const neighbors = new Map();
      for (const link of outgoing) {
        if (!link.is_resolved || !link.to_slug || link.to_slug === origin.slug) continue;
        neighbors.set(link.to_slug, { slug: link.to_slug, direction: 'outgoing', link_kind: link.link_kind });
      }
      for (const link of backlinks) {
        if (!link.from_slug || link.from_slug === origin.slug) continue;
        if (!neighbors.has(link.from_slug)) {
          neighbors.set(link.from_slug, { slug: link.from_slug, direction: 'backlink', link_kind: link.link_kind });
        }
      }
      const degree = neighbors.size;
      if (degree === 0) continue;
      const contribution = origin.score
        * graphMultiplier
        * (hopDecay ** (hop - 1))
        / (1 + Math.log2(degree + 1));
      for (const neighbor of neighbors.values()) {
        const path = [...origin.path, neighbor.slug];
        const proposal = {
          ...neighbor,
          contribution,
          hop,
          path,
          from_slug: origin.slug,
        };
        const prior = proposals.get(neighbor.slug);
        if (!prior || proposal.contribution > prior.contribution) proposals.set(neighbor.slug, proposal);
      }
    }

    const rankedProposals = [...proposals.values()]
      .sort((left, right) => right.contribution - left.contribution || left.slug.localeCompare(right.slug))
      .slice(0, candidateLimit);
    const missingSlugs = rankedProposals.filter((proposal) => !bySlug.has(proposal.slug)).map((proposal) => proposal.slug);
    const metadataBySlug = new Map((await getPagesBySlugs(db, missingSlugs)).map((page) => [page.slug, page]));
    const nextFrontier = [];
    for (const proposal of rankedProposals) {
      const existing = bySlug.get(proposal.slug);
      const graphPath = {
        from_slug: proposal.from_slug,
        direction: proposal.direction,
        hop: proposal.hop,
        path: proposal.path,
        contribution: proposal.contribution,
      };
      if (existing) {
        existing.score += proposal.contribution;
        existing.rank_contributions.push({ source: 'graph', rank: null, contribution: proposal.contribution, hop: proposal.hop });
        existing.graph_paths = [...(existing.graph_paths ?? []), graphPath];
      } else {
        const page = metadataBySlug.get(proposal.slug);
        if (!page) continue;
        const snippet = page.summary || String(page.compiled_truth || '').slice(0, 240);
        const candidate = {
          slug: page.slug,
          title: page.title ?? page.slug,
          type: page.type ?? null,
          page_kind: page.page_kind ?? 'canonical',
          summary: page.summary ?? '',
          frontmatter_json: page.frontmatter_json,
          updated_at: page.updated_at ?? null,
          snippet,
          embedding_key: null,
          embedding_text: snippet,
          score: proposal.contribution,
          base_score: proposal.contribution,
          lexical_score: null,
          semantic_score: null,
          lexicalHits: 0,
          semanticHits: 0,
          boosts: [],
          rank_contributions: [{ source: 'graph', rank: null, contribution: proposal.contribution, hop: proposal.hop }],
          graph_paths: [graphPath],
        };
        bySlug.set(candidate.slug, candidate);
      }
      nextFrontier.push({ slug: proposal.slug, score: proposal.contribution, path: proposal.path });
    }
    frontier = nextFrontier.slice(0, frontierLimit);
  }

  return [...bySlug.values()];
}

function applyQueryContainsTitleBoost(results, query, multiplier = 1.25) {
  const normalizedQuery = normalizeComparableText(query);
  if (!normalizedQuery) return;
  for (const result of results) {
    const normalizedTitle = normalizeComparableText(result.title ?? '');
    if (!normalizedTitle || comparableTokens(normalizedTitle).length < 2) continue;
    if (!normalizedQuery.includes(normalizedTitle)) continue;
    result.score *= multiplier;
    result.boosts.push({ type: 'query_contains_title', multiplier });
  }
}

function applyCanonicalKindPreference(results, attachmentMultiplier = 0.72) {
  for (const result of results) {
    if (result.page_kind !== 'attachment') continue;
    result.score *= attachmentMultiplier;
    result.boosts.push({ type: 'attachment_penalty', multiplier: attachmentMultiplier });
  }
}

function applyActiveTaskPreference(results) {
  for (const result of results) {
    if (result.type !== 'tasks') continue;
    const status = statusFromFrontmatter(result.frontmatter_json);
    const multiplier = status === 'in_progress' || status === 'open'
      ? 1.15
      : status === 'archived' || status === 'done'
        ? 0.7
        : status === 'waiting'
          ? 0.9
          : 1;
    if (multiplier === 1) continue;
    result.score *= multiplier;
    result.boosts.push({ type: 'task_status', status, multiplier });
  }
}

function statusFromFrontmatter(frontmatter) {
  try {
    const parsed = typeof frontmatter === 'string' ? JSON.parse(frontmatter) : frontmatter;
    return String(parsed?.status || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function asksForRawEvidence(query) {
  return /\b(raw|transcript|source\s+note|source\s+material|verbatim|exact\s+quote)\b/i.test(query);
}

function shouldPreferActiveTasks(query, intent) {
  if (intent === 'temporal') return true;
  return /\b(active|current|latest|immediate|next|still|status|todo|to-do|needs?\s+to\s+be\s+done|remain(?:s|ing)?)\b/i.test(query);
}

function normalizeLimit(limit, fallback) {
  const value = Number(limit ?? fallback);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), 100);
}

function compactResult(result, explain = false) {
  const {
    frontmatter_json,
    rank_contributions,
    embedding_text,
    input_text,
    embedding_json,
    summary,
    snippet,
    ...rest
  } = result;
  return {
    ...rest,
    ...(summary === undefined ? {} : { summary: diagnosticPreview(summary) }),
    ...(snippet === undefined ? {} : { snippet: diagnosticPreview(snippet) }),
    ...(explain && rank_contributions ? { rank_contributions } : {}),
  };
}

function diagnosticPreview(value) {
  const text = String(value ?? '');
  if (text.length <= DIAGNOSTIC_PREVIEW_MAX_CHARACTERS) return text;
  return `${text.slice(0, DIAGNOSTIC_PREVIEW_MAX_CHARACTERS - 1)}…`;
}

function effectiveRrfK(baseK, weight) {
  if (weight <= 0) return baseK;
  return baseK / weight;
}

function applyExactMatchBoost(results, query, boost) {
  if (boost === 1) return;
  const normalized = normalizeComparableText(query);
  if (!normalized) return;
  const kebab = normalized.replace(/\s+/g, '-');

  for (const result of results) {
    ensureBoosts(result);
    const slug = normalizeComparableText(result.slug ?? '');
    const title = normalizeComparableText(result.title ?? '');
    if (slug === normalized || slug === kebab || slug.endsWith(`/${kebab}`) || title === normalized) {
      result.score *= boost;
      result.boosts.push({ type: 'exact_match', multiplier: boost });
    }
  }
}

function applyTitlePhraseBoost(results, query, boost) {
  if (boost === 1) return;
  const normalizedQuery = normalizeComparableText(query);
  if (!normalizedQuery) return;

  for (const result of results) {
    ensureBoosts(result);
    const normalizedTitle = normalizeComparableText(result.title ?? '');
    if (!normalizedTitle) continue;
    if (normalizedTitle.includes(normalizedQuery)) {
      result.score *= boost;
      result.title_match_boost = boost;
      result.boosts.push({ type: 'title_phrase', multiplier: boost });
    }
  }
}

function applyTokenSetBoost(results, query, boost) {
  if (boost === 1) return;
  const queryTokens = comparableTokens(query);
  if (queryTokens.length < 2) return;

  for (const result of results) {
    ensureBoosts(result);
    const titleTokens = comparableTokens(result.title ?? '');
    if (titleTokens.length === 0) continue;
    if (containsOrderedTokenRun(titleTokens, queryTokens)) {
      result.score *= boost;
      result.boosts.push({ type: 'title_token_run', multiplier: boost });
      continue;
    }
    if (hasFullTokenCoverage(titleTokens, queryTokens)) {
      const multiplier = Math.sqrt(boost);
      result.score *= multiplier;
      result.boosts.push({ type: 'title_token_coverage', multiplier });
    }
  }
}

function applyLexicalTieBreak(results, query, boost) {
  if (boost === 1) return;
  const queryTokens = comparableTokens(query);
  if (queryTokens.length === 0) return;

  for (const result of results) {
    ensureBoosts(result);
    if (!result.lexicalHits) continue;
    const titleTokens = comparableTokens(result.title ?? '');
    if (containsOrderedTokenRun(titleTokens, queryTokens) || hasFullTokenCoverage(titleTokens, queryTokens)) {
      result.score *= boost;
      result.boosts.push({ type: 'lexical_tiebreak', multiplier: boost });
    }
  }
}

function weightsForIntent(intent, modeBundle = SEARCH_MODE_BUNDLES[DEFAULT_SEARCH_MODE]) {
  switch (intent) {
    case 'entity':
      return {
        keywordWeight: 1.2,
        vectorWeight: 0.95,
        exactMatchBoost: 1.35,
        titlePhraseBoost: modeBundle.titleBoost,
        tokenSetBoost: 1.3,
        lexicalTieBreakBoost: 1.15,
      };
    case 'temporal':
      return {
        keywordWeight: 1.05,
        vectorWeight: 1.05,
        exactMatchBoost: 1.0,
        titlePhraseBoost: 1.05,
        tokenSetBoost: 1.0,
        lexicalTieBreakBoost: 1.0,
      };
    case 'event':
      return {
        keywordWeight: 1.20,
        vectorWeight: 0.95,
        exactMatchBoost: 1.10,
        titlePhraseBoost: 1.08,
        tokenSetBoost: 1.05,
        lexicalTieBreakBoost: 1.05,
      };
    default:
      return {
        keywordWeight: 1.0,
        vectorWeight: 1.0,
        exactMatchBoost: 1.0,
        titlePhraseBoost: 1.0,
        tokenSetBoost: 1.0,
        lexicalTieBreakBoost: 1.0,
      };
  }
}

export function classifyQueryIntent(query) {
  if (looksLikeDirectLookup(query)) return 'entity';
  if (/\b(today|right now|recent(ly)?|latest|last\s+(week|month|quarter|year)|this\s+(week|month|quarter|year)|timeline|history|meeting notes?)\b/i.test(query)) {
    return 'temporal';
  }
  if (/\bwho\s+is\b/i.test(query) || /\bwhat\s+(is|does|are)\b/i.test(query) || /\btell\s+me\s+about\b/i.test(query)) {
    return 'entity';
  }
  if (/\bannounce[ds]?(ment)?\b/i.test(query) || /\blaunch(ed|es|ing)?\b/i.test(query) || /\bacquisition\b/i.test(query) || /\bhappened?\b/i.test(query)) {
    return 'event';
  }
  return 'general';
}

function applyAliasHits(results, query) {
  const normalizedQuery = normalizeComparableText(query);
  if (!normalizedQuery) return;
  for (const result of results) {
    ensureBoosts(result);
    const aliases = aliasesFromFrontmatter(result.frontmatter_json);
    if (!aliases.some((alias) => normalizeComparableText(alias) === normalizedQuery)) continue;
    const multiplier = 1.4;
    result.alias_hit = true;
    result.score *= multiplier;
    result.boosts.push({ type: 'alias_hit', multiplier });
  }
}

function ensureBoosts(result) {
  if (!Array.isArray(result.boosts)) result.boosts = [];
}

async function addAliasCandidates({ db, results, query }) {
  const normalizedQuery = normalizeComparableText(query);
  if (!normalizedQuery) return;
  const existingSlugs = new Set(results.map((result) => result.slug));
  const aliases = await listPageAliasRecords(db);
  const matchingSlugs = aliases.filter((page) => !existingSlugs.has(page.slug)
    && aliasesFromFrontmatter(page.frontmatter_json).some((alias) => normalizeComparableText(alias) === normalizedQuery))
    .map((page) => page.slug);
  const pages = await getPagesBySlugs(db, matchingSlugs);
  const topScore = results.length ? Math.max(...results.map((result) => Number(result.score) || 0)) : 1;
  const aliasCandidateScore = Math.max(topScore * 2, 2);
  for (const page of pages) {
    results.push({
      slug: page.slug,
      title: page.title ?? page.slug,
      type: page.type ?? null,
      page_kind: page.page_kind ?? 'canonical',
      summary: page.summary ?? '',
      frontmatter_json: page.frontmatter_json,
      updated_at: page.updated_at ?? null,
      snippet: page.summary || page.compiled_truth?.slice(0, 240) || '',
      embedding_key: null,
      embedding_text: '',
      score: aliasCandidateScore,
      base_score: aliasCandidateScore,
      lexical_score: null,
      semantic_score: null,
      lexicalHits: 0,
      semanticHits: 0,
      alias_hit: true,
      boosts: [{ type: 'alias_candidate', multiplier: 2 }],
      rank_contributions: [{ source: 'alias', rank: 1, contribution: aliasCandidateScore }],
    });
  }
}

function aliasesFromFrontmatter(frontmatterJson) {
  if (!frontmatterJson) return [];
  let parsed = frontmatterJson;
  if (typeof frontmatterJson === 'string') {
    try {
      parsed = JSON.parse(frontmatterJson);
    } catch {
      return [];
    }
  }
  const aliases = parsed?.aliases;
  if (typeof aliases === 'string') return [aliases];
  if (Array.isArray(aliases)) return aliases.filter((alias) => typeof alias === 'string' && alias.trim());
  return [];
}

function stampEvidence(results) {
  for (const result of results) {
    const evidence = classifyEvidence(result);
    result.evidence = evidence;
    result.create_safety = createSafetyForEvidence(evidence);
  }
}

function classifyEvidence(result) {
  if (result.alias_hit) return 'alias_hit';
  if (Number(result.title_match_boost ?? 1) > 1) return 'exact_title_match';
  const base = Number(result.base_score ?? result.score);
  if (Number.isFinite(base) && base >= HIGH_MATCH_FLOOR) return 'high_vector_match';
  if (Number.isFinite(base) && base >= SOLID_MATCH_FLOOR) return 'keyword_exact';
  return 'weak_semantic';
}

function createSafetyForEvidence(evidence) {
  switch (evidence) {
    case 'alias_hit':
    case 'exact_title_match':
    case 'high_vector_match':
      return 'exists';
    case 'keyword_exact':
      return 'probable';
    default:
      return 'unknown';
  }
}

function countWords(query) {
  return query.trim().split(/\s+/).filter(Boolean).length;
}

function cosineSimilarity(left, right) {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] ** 2;
    rightNorm += right[index] ** 2;
  }
  if (!leftNorm || !rightNorm) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

function partialKeywordQuery(query) {
  const terms = [...new Set(safeFtsQuery(query).split(' ').filter(Boolean))];
  if (terms.length < 3 || terms.length > 10) return '';
  // Both FTS5 and websearch_to_tsquery treat adjacent words as AND.
  return terms.flatMap((term, i) => terms.slice(i + 1).map(other => term + ' ' + other)).join(' OR ');
}

function safeFtsQuery(value) {
  const stopWords = new Set([
    'a',
    'about',
    'an',
    'and',
    'are',
    'did',
    'for',
    'from',
    'have',
    'how',
    'i',
    'in',
    'is',
    'me',
    'my',
    'of',
    'on',
    'or',
    'the',
    'things',
    'to',
    'what',
    'whats',
    'when',
    'where',
    'which',
    'who',
    'why',
    'with',
  ]);

  return value
    .trim()
    .split(/\s+/)
    .flatMap((token) => token
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .toLowerCase()
      .split(/-+/)
      .filter(Boolean))
    .filter((token) => !stopWords.has(token))
    .filter(Boolean)
    .join(' ');
}

function looksLikeDirectLookup(query) {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (/[?!]/.test(trimmed)) return false;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return false;

  const normalized = normalizeComparableText(trimmed);
  if (!normalized) return false;
  if (/\b(and|or|with|about|current|next|recent|recently|state|status|todo|mentioned|advised)\b/i.test(trimmed)) {
    return false;
  }

  const comparable = comparableTokens(trimmed);
  if (comparable.length === 0 || comparable.length > 5) return false;
  return true;
}

function normalizeComparableText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s/-]+/gu, ' ')
    .replace(/[-_/]+/g, ' ')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function comparableTokens(value) {
  return normalizeComparableText(value)
    .split(/\s+/)
    .filter(Boolean);
}

function containsOrderedTokenRun(haystack, needle) {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function hasFullTokenCoverage(titleTokens, queryTokens) {
  const titleSet = new Set(titleTokens);
  return queryTokens.every((token) => titleSet.has(token));
}
