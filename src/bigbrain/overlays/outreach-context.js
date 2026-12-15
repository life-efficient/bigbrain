import { createHash } from 'node:crypto';
import { getPageRecord, getPagesBySlugs, getOutgoingLinks, getBacklinks } from '../db.js';
import { normalizeCanonicalPageSlug } from '../page-links.js';
import { listOverlayRecords } from '../overlay-store.js';

// This is internal review evidence. Callers must not concatenate it into outbound copy.
export async function getOutreachContext(db, { page_slug, actor = null, limit = 20, exclude_message_id = null, now = new Date() } = {}) {
  let slug;
  try { slug = normalizeCanonicalPageSlug(page_slug); }
  catch { throw problem('Choose a canonical person or organization page.', 400); }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw problem('Context limit must be between 1 and 50.', 400);
  const page = await getPageRecord(db, slug);
  if (!page || !['people', 'organizations'].includes(page.type) || page.page_kind !== 'canonical' || slug.includes('/.raw/')) {
    throw problem('Choose an available canonical person or organization page.', 404);
  }
  const ownerKey = actor?.email ? `member:${String(actor.email).trim().toLowerCase()}` : 'local';
  const [outgoing, incoming, messageRecords, prospectRecords] = await Promise.all([
    getOutgoingLinks(db, slug), getBacklinks(db, slug),
    allRecords(db, ownerKey, 'message', slug), allRecords(db, ownerKey, 'prospect', slug),
  ]);
  const directions = new Map();
  for (const link of outgoing) if (link.is_resolved) directions.set(link.to_slug, 'outgoing_link');
  for (const link of incoming) directions.set(link.from_slug, directions.has(link.from_slug) ? 'linked_both_directions' : 'incoming_link');
  directions.delete(slug);
  const linked = [];
  const slugs = [...directions.keys()];
  for (let offset = 0; offset < slugs.length; offset += 500) linked.push(...await getPagesBySlugs(db, slugs.slice(offset, offset + 500)));
  const eligible = linked.filter(item => item.page_kind === 'canonical' && !item.slug.includes('/.raw/'));
  const priority = item => ['meetings', 'introductions', 'deals'].includes(item.type) ? 0 : 1;
  eligible.sort((a, b) => priority(a) - priority(b) || String(b.updated_at).localeCompare(String(a.updated_at)) || a.slug.localeCompare(b.slug));
  const selected = eligible.slice(0, limit);
  const messages = messageRecords.filter(record => record.data.page_slug === slug && record.scope_key !== exclude_message_id).map(record => ({ id: record.scope_key, ...pick(record.data, ['page_slug', 'audience_id', 'channel', 'status', 'message', 'recipient_url', 'thread_url', 'sent_at', 'response_status', 'last_checked_at', 'reviews', 'approval_status', 'approved_at', 'revision']), updated_at: record.updated_at }));
  const prospects = prospectRecords.filter(record => record.data.page_slug === slug).map(record => ({ id: record.scope_key, ...pick(record.data, ['page_slug', 'audience_id', 'status', 'fit_reason', 'source_url', 'review_note', 'reviewed_at', 'revision']), updated_at: record.updated_at }));
  messages.sort((a, b) => String(b.sent_at || b.created_at || b.updated_at).localeCompare(String(a.sent_at || a.created_at || a.updated_at)) || a.id.localeCompare(b.id));
  prospects.sort((a, b) => a.id.localeCompare(b.id));
  const sources = [source(page, 'canonical_page'), ...selected.map(item => source(item, directions.get(item.slug)))];
  const fingerprint = JSON.stringify({ ownerKey, slug, sources: [page, ...selected].map(item => [item.slug, item.updated_at, item.summary, item.compiled_truth, item.timeline]), messages, prospects, links: [...directions].sort() });
  return {
    page_slug: slug,
    classification: selected.length || visibleText(page.timeline).trim() || messages.length ? 'context_found' : 'unknown',
    snapshot_id: createHash('sha256').update(fingerprint).digest('hex'),
    as_of: new Date(now).toISOString(),
    sources,
    outreach: { messages: messages.slice(0, 50), prospects: prospects.slice(0, 50) },
    coverage: {
      linked_pages_total: eligible.length, linked_pages_returned: selected.length,
      linked_pages_truncated: eligible.length > selected.length,
      messages_total: messages.length, messages_returned: Math.min(50, messages.length),
      prospects_total: prospects.length, prospects_returned: Math.min(50, prospects.length),
      external_conversations_checked: false,
    },
    warnings: [
      'Page existence and graph links do not establish a personal relationship, meeting participation or permission to contact.',
      'Excerpts are attributed internal evidence. Verify original sources and current conversations before qualification or drafting.',
      'This snapshot does not check external inboxes. Missing indexed history is not evidence of no prior contact.',
      'Do not disclose private connections, sourcing routes or internal strategy in outbound messages without recipient-specific authorization.',
    ],
  };
}

function source(page, relationship) {
  const summary = visibleText(page.summary);
  const excerpt = visibleText(page.compiled_truth || page.summary);
  const timeline = visibleText(page.timeline);
  return {
    page_slug: page.slug, title: visibleText(page.title), type: page.type, relationship,
    summary: summary.slice(0, 1200),
    excerpt: excerpt.slice(0, 4000),
    timeline_excerpt: timeline.slice(-6000),
    updated_at: page.updated_at,
    excerpt_truncated: excerpt.length > 4000 || timeline.length > 6000,
  };
}
// Remove comments before clipping so a clipped comment cannot expose hidden provenance.
function visibleText(value) { return String(value || '').replace(/<!--[\s\S]*?(?:-->|$)/g, ''); }

function pick(data, keys) { return Object.fromEntries(keys.filter(key => data[key] !== undefined).map(key => [key, data[key]])); }
async function allRecords(db, ownerKey, recordType, pageSlug) {
  const records = [];
  for (let cursor = 0; ; cursor += 500) {
    const batch = await listOverlayRecords(db, { ownerKey, overlayId: 'outreach', recordType, pageSlug, cursor, limit: 500 });
    records.push(...batch);
    if (batch.length < 500) return records;
  }
}
function problem(message, statusCode) { return Object.assign(new Error(message), { statusCode }); }
