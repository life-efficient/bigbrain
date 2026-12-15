// Only interpret the requested object. A project mentioned later in a
// question about a meeting is a constraint, not the kind of answer sought.
const types = new Map(Object.entries({
  project: 'projects', task: 'tasks', action: 'tasks', meeting: 'meetings',
  company: 'organizations', organization: 'organizations', organisation: 'organizations',
  person: 'people', contact: 'people', deal: 'deals', concept: 'concepts',
  document: 'documents', article: 'articles', video: 'videos', idea: 'ideas',
  companies: 'organizations', people: 'people',
}));

export function requestedCollection(query) {
  const text = query.trim().toLowerCase();
  const match = /^(?:which|what|find|show(?: me)?|list|retrieve|identify|pull up|give me)\s+(?:(?:is|are|was|were|the|my|our|a|an|all|open|active|current|next|most|recent|latest|last|pending|completed)\s+)*([a-z]+)\b/.exec(text);
  if (!match) return null;
  const noun = match[1];
  if (/^(?:status|notes?|summar(?:y|ies)|owners?|name|date|details?|updates?|information|records?)\b/.test(text.slice(match[0].length).trim())
    && !/^which /.test(text)) return null;
  if (noun === 'action' && !text.slice(match[0].length).startsWith(' item')) return null;
  return types.get(noun) ?? types.get(noun.replace(/s$/, '')) ?? null;
}

export function applyRankingSignals(results, query) {
  const target = requestedCollection(query);
  const best = Math.max(0, ...results.map(row => row.semantic_score ?? 0));
  for (const result of results) {
    const adjust = (type, multiplier) => {
      result.score *= multiplier;
      result.boosts.push({ type, multiplier });
    };
    // Rank fusion treats adjacent ranks as nearly interchangeable. When
    // similarities differ substantially, discount weak double matches.
    if (Number.isFinite(result.semantic_score) && result.lexicalHits && !result.alias_hit
      && !result.boosts.some(b => b.type === 'exact_match')) {
      const gap = best - result.semantic_score;
      if (gap > 0.05) adjust('semantic_gap', 1 / (1 + Math.min(1, 5 * (gap - 0.05))));
    }
    if (target && (result.type === target || result.slug.startsWith(target + '/'))
      && result.page_kind !== 'attachment') {
      adjust('requested_collection', 1.5);
    }
  }
}
