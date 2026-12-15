import { DEFAULT_SEARCH_CONTEXT_MAX_BYTES } from './constants.js';

export function buildRankedRetrievalContext(results, {
  maxBytes = DEFAULT_SEARCH_CONTEXT_MAX_BYTES,
  wholePagePrefix = false,
} = {}) {
  const numeric = Number(maxBytes);
  const max = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : DEFAULT_SEARCH_CONTEXT_MAX_BYTES;
  const included = [];
  const omitted = [];
  let context = '';
  let stopReason = null;
  const full = results.map(result => ({
    ...result, retrieval_content: String(result.retrieval_content ?? result.embedding_text ?? ''),
  }));
  const contentBytes = full.reduce((sum, item) => sum + Buffer.byteLength(item.retrieval_content), 0);
  const compact = !wholePagePrefix && (contentBytes > max || Buffer.byteLength(renderRetrievalContext(full)) > max);

  for (const result of full) {
    if (wholePagePrefix && stopReason) {
      omitted.push({ slug: result.slug, reason: 'after_ranked_prefix_stop' });
      continue;
    }
    if (!result.retrieval_content) {
      stopReason ??= 'missing_content';
      omitted.push({ slug: result.slug, reason: 'missing_indexed_content' });
      continue;
    }
    const passage = compact ? result.getPassage?.() : null;
    const excerpt = passage && { ...result, original: result, passage, retrieval_content: passage.text };
    const entry = excerpt && Buffer.byteLength(renderEntry(excerpt, included.length)) < Buffer.byteLength(renderEntry(result, included.length))
      ? excerpt
      : result;
    const candidate = Buffer.byteLength(entry.retrieval_content) <= max && renderRetrievalContext([...included, entry]);
    if (!candidate || Buffer.byteLength(candidate) > max) {
      stopReason ??= 'budget';
      omitted.push({ slug: result.slug, reason: 'over_budget' });
      continue;
    }
    included.push(entry);
    context = candidate;
  }

  // Reserve evidence for each source before spending remaining bytes on full
  // pages. Never cut a passage to make it fit.
  for (const [i, entry] of included.entries()) {
    if (!entry.passage) continue;
    const expanded = included.slice();
    if (Buffer.byteLength(entry.original.retrieval_content) > max) continue;
    expanded[i] = entry.original;
    const candidate = renderRetrievalContext(expanded);
    if (Buffer.byteLength(candidate) <= max) {
      included[i] = expanded[i];
      context = candidate;
    }
  }

  return {
    context,
    max_bytes: max,
    used_bytes: Buffer.byteLength(context),
    included_pages: included.map(result => result.slug),
    passages: included.filter(entry => entry.passage).map(({ slug, page_id, revision, passage }) => ({
      slug, page_id, revision, passage_key: passage.key, kind: passage.kind,
    })),
    omitted_pages: omitted,
    stop_reason: stopReason,
  };
}

export function formatRetrievalContext(results, options = {}) {
  return buildRankedRetrievalContext(results, options).context;
}

function renderRetrievalContext(results) {
  const preferredSources = results.slice(0, 3).map((result, index) => (
    `${index + 1}. ${result.slug} — ${result.title || result.slug}`
  ));
  return [
    'Top-ranked sources:',
    preferredSources.join('\n'),
    '',
    results.some(entry => entry.passage) ? 'Retrieved evidence:' : 'Retrieved complete page content:',
    results.map(renderEntry).join('\n\n'),
  ].join('\n');
}

function renderEntry(result, index) {
  return [
    `Result ${index + 1}`,
    `Slug: ${result.slug}`,
    result.passage ? `Passage only (${result.passage.kind}), read the full page for context:` : 'Complete page embedding text:',
    result.retrieval_content,
  ].join('\n');
}
