import { isActiveOutreachAudience, validateOutreachSegmentValues } from './outreach-segments.js';
import { randomUUID } from 'node:crypto';
import { getPageRecord, getPagesBySlugs, listPages } from '../db.js';
import { normalizeCanonicalPageSlug } from '../page-links.js';
import { getOverlayRecord, listOverlayRecords, upsertOverlayRecord } from '../overlay-store.js';
import { addOutreachProspect, enrollOutreachEntity, enrollQualifiedOutreachOrganization, outreachOwnerKey, outreachContactChannels, outreachMutation } from './outreach.js';

export const OUTREACH_CANDIDATE_SCHEMA = Object.freeze({
  version: 1, storage: 'overlay_records', record_type: 'candidate', owner_scope: 'brain_and_member',
  statuses: ['pending', 'approved', 'rejected', 'linked'],
  fields: ['kind', 'name', 'audience_id', 'role', 'organization_name', 'location', 'segment_values', 'source_url', 'fit_reason', 'summary', 'contact_channels', 'draft_message', 'draft_channel', 'status', 'page_slug', 'resolution_note', 'match_dismissal_note', 'history', 'revision'],
  canonical_page_creation: 'owning_brain_after_approval',
});
const overlayId = 'outreach';
const key = (ownerKey, scopeKey, recordType = 'candidate') => ({ ownerKey, overlayId, recordType, scopeKey });
const response = record => ({ id: record.scope_key, summary: '', ...record.data, created_at: record.created_at, updated_at: record.updated_at });
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const cleanName = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function text(value, label, { required = false, limit = 8000 } = {}) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) throw fail(`Provide ${label}.`);
  return value.trim();
}
function candidateSummary(value) {
  if (typeof value !== 'string' || value.length > 280 || /[\r\n\u0085\u2028\u2029]/u.test(value)) {
    throw fail('Provide a one-line summary of up to 280 characters.');
  }
  return value.trim();
}
function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@+~-]{0,254}$/.test(value)) throw fail('Provide a valid candidate identifier.');
  return value;
}
function url(value) {
  try { const parsed = new URL(value); if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw 0; return parsed.href; }
  catch { throw fail('Provide an HTTP source URL.'); }
}
function canonical(page, kind) { return page?.type === kind && page.page_kind === 'canonical' && page.slug.startsWith(`${kind}/`) && !page.slug.includes('/.raw/'); }
function channels(values) {
  if (values == null) return [];
  if (!Array.isArray(values) || values.length > 30) throw fail('Provide up to 30 contact channels.');
  const contacts = values.map(item => {
    const channel = item?.channel || item?.type;
    if (!['linkedin', 'x', 'email'].includes(channel)) throw fail('Choose LinkedIn, X or email contact channels.');
    const value = text(item.value, 'a contact value', { required: true, limit: 2000 });
    const found = outreachContactChannels({ frontmatter_json: JSON.stringify({ contact_channels: [{ type: channel, value }] }) });
    if (found.length !== 1 || found[0].channel !== channel) throw fail('Provide a personal profile URL or valid email address.');
    return { ...found[0], source: 'candidate_research' };
  });
  return [...new Map(contacts.map(item => [`${item.channel}:${item.value.toLowerCase()}`, item])).values()];
}
function fields(input) {
  if (!['people', 'organizations'].includes(input?.kind)) throw fail('Choose people or organizations.');
  return {
    kind: input.kind, name: text(input.name, 'a candidate name', { required: true, limit: 500 }),
    audience_id: identifier(input.audience_id), role: text(input.role, 'role', { limit: 1000 }),
    organization_name: text(input.organization_name, 'organization name', { limit: 1000 }),
    location: text(input.location, 'location', { limit: 1000 }),
    source_url: url(input.source_url), fit_reason: text(input.fit_reason, 'fit evidence', { required: true }),
    ...(input.summary !== undefined ? { summary: candidateSummary(input.summary) } : {}),
    contact_channels: channels(input.contact_channels),
  };
}
async function pages(db, kind) {
  const listed = await listPages(db, { type: kind });
  const results = [];
  for (let offset = 0; offset < listed.length; offset += 500) results.push(...await getPagesBySlugs(db, listed.slice(offset, offset + 500).map(page => page.slug)));
  return results.filter(page => canonical(page, kind));
}
export async function matchOutreachCandidate(db, candidate, { canonicalPages } = {}) {
  const matches = [];
  const name = cleanName(candidate.name);
  for (const page of canonicalPages || await pages(db, candidate.kind)) {
    let frontmatter = {};
    try { frontmatter = JSON.parse(page.frontmatter_json || '{}'); } catch {}
    const aliases = [frontmatter.aliases, frontmatter.alias].flat().filter(value => typeof value === 'string');
    const contacts = outreachContactChannels(page);
    const reasons = [];
    if (cleanName(page.title) === name) reasons.push('name');
    if (aliases.some(alias => cleanName(alias) === name)) reasons.push('alias');
    if (candidate.contact_channels?.some(a => contacts.some(b => a.channel === b.channel && a.value.toLowerCase() === b.value.toLowerCase()))) reasons.push('contact');
    const tokens = name.split(' ').filter(Boolean), other = cleanName(page.title).split(' ');
    if (!reasons.length && tokens.length >= 2 && tokens.filter(token => other.includes(token)).length / Math.max(tokens.length, other.length) >= .66) reasons.push('similar_name');
    if (reasons.length) matches.push({ page_slug: page.slug, title: page.title, summary: page.summary || '', reasons, contact_channels: contacts, updated_at: page.updated_at });
  }
  return matches.sort((a, b) => Number(b.reasons.includes('contact')) - Number(a.reasons.includes('contact')) || a.title.localeCompare(b.title));
}
export async function buildCandidatePayload(db, { actor = null } = {}) {
  const owner = outreachOwnerKey(actor), records = [];
  for (let cursor = 0; ; cursor += 500) {
    const batch = await listOverlayRecords(db, { ownerKey: owner, overlayId, recordType: 'candidate', limit: 500, cursor });
    records.push(...batch); if (batch.length < 500) break;
  }
  const kinds = [...new Set(records.map(record => record.data.kind))];
  const index = new Map(await Promise.all(kinds.map(async kind => [kind, await pages(db, kind)])));
  return Promise.all(records.map(async record => ({ ...response(record), segment_values: record.data.segment_values || {}, matches: await matchOutreachCandidate(db, record.data, { canonicalPages: index.get(record.data.kind) }) })));
}
export async function createOutreachCandidate(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor), id = input?.id == null ? randomUUID() : identifier(input.id), data = fields(input);
  return outreachMutation(db, owner, async tx => {
    const audience = await getOverlayRecord(tx, key(owner, data.audience_id, 'audience'));
    if (!audience) throw fail('Audience not found.', 404);
    const existing = await getOverlayRecord(tx, key(owner, id));
    const segmentValues = validateOutreachSegmentValues(input?.segment_values, audience.data.segments);
    if (existing) {
      if (Object.entries({ ...data, segment_values: segmentValues }).every(([field, value]) => JSON.stringify(existing.data[field] ?? (field === 'segment_values' ? {} : field === 'summary' ? '' : undefined)) === JSON.stringify(value))) return response(existing);
      throw fail('This candidate identifier is already used for different research.', 409);
    }
    if (!isActiveOutreachAudience(audience.data)) throw fail('Resume this audience before adding candidates.', 409);
    return response(await upsertOverlayRecord(tx, { ...key(owner, id), data: { ...data, segment_values: segmentValues, status: 'pending', page_slug: '', revision: 1, resolution_note: '', match_dismissal_note: '', history: [] }, now }));
  });
}
export async function updateOutreachCandidateSummary(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor), id = identifier(input?.id);
  const summary = candidateSummary(input?.summary);
  return outreachMutation(db, owner, async tx => {
    const existing = await getOverlayRecord(tx, key(owner, id));
    if (!existing) throw fail('Candidate not found.', 404);
    if (!Number.isSafeInteger(input.expected_revision) || existing.data.revision !== input.expected_revision) throw fail('Candidate changed. Refresh before editing.', 409);
    if ((existing.data.summary || '') === summary) return response(existing);
    return response(await upsertOverlayRecord(tx, {
      ...key(owner, id),
      now,
      data: { ...existing.data, summary, revision: existing.data.revision + 1 },
    }));
  });
}

export async function setOutreachCandidateSegments(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor), id = identifier(input?.id);
  return outreachMutation(db, owner, async tx => {
    const existing = await getOverlayRecord(tx, key(owner, id));
    if (!existing) throw fail('Candidate not found.', 404);
    if (!Number.isSafeInteger(input.expected_revision) || existing.data.revision !== input.expected_revision) throw fail('Candidate changed. Refresh before editing.', 409);
    const audience = await getOverlayRecord(tx, key(owner, existing.data.audience_id, 'audience'));
    if (!audience) throw fail('Audience not found.', 404);
    if (input?.segment_values === undefined) throw fail('Provide subsegment values or an empty map.');
    const segmentValues = validateOutreachSegmentValues(input.segment_values, audience.data.segments);
    return response(await upsertOverlayRecord(tx, { ...key(owner, id), now, data: { ...existing.data, segment_values: segmentValues, revision: existing.data.revision + 1 } }));
  });
}

// Browser and MCP share the same resolution flow. Organization qualification
// is atomic with the link, while legacy people enrollment stays retryable.
export async function resolveAndEnrollOutreachCandidate(db, input, options) {
  const candidate = await resolveOutreachCandidate(db, input, options);
  if (candidate.status !== 'linked' || candidate.kind !== 'people') return candidate;
  await enrollOutreachEntity(db, { page_slug: candidate.page_slug }, options);
  const audience = await getOverlayRecord(db, key(outreachOwnerKey(options?.actor), candidate.audience_id, 'audience'));
  if (isActiveOutreachAudience(audience?.data)) {
    await addOutreachProspect(db, {
      audience_id: candidate.audience_id,
      page_slug: candidate.page_slug,
      fit_reason: candidate.fit_reason,
      source_url: candidate.source_url,
      segment_values: candidate.segment_values,
    }, options);
  }
  return candidate;
}

export async function resolveOutreachCandidate(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor), id = identifier(input?.id);
  const { decision } = input;
  if (!['link', 'approve', 'approve_new', 'reject'].includes(decision)) throw fail('Choose approve, link, or reject.');
  const dismissal = text(input.match_dismissal_note, 'match dismissal evidence');
  return outreachMutation(db, owner, async tx => {
    const existing = await getOverlayRecord(tx, key(owner, id));
    if (!existing) throw fail('Candidate not found.', 404);
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) throw fail('The current revision is required.');
    if (existing.data.revision !== input.expected_revision) throw fail('Candidate changed. Refresh before resolving.', 409);
    const organization = existing.data.kind === 'organizations';
    if (decision === 'approve' && !organization) throw fail('Use approve_new for a new person.');
    const audience = await getOverlayRecord(tx, key(owner, existing.data.audience_id, 'audience'));
    if (decision !== 'reject' && (audience?.data.status === 'archived' || (organization && !isActiveOutreachAudience(audience?.data)))) {
      throw fail('Resume this audience before approving or linking candidates.', 409);
    }
    const note = text(input.resolution_note, 'identity resolution evidence', { required: !organization })
      || (decision === 'link' ? 'Organization linked and qualified for people research.'
        : decision === 'reject' ? 'Organization rejected.' : 'Organization approved for people research.');
    const matches = decision === 'reject' ? [] : await matchOutreachCandidate(tx, existing.data);
    let pageSlug = '', status;
    if (decision === 'link') {
      try { pageSlug = normalizeCanonicalPageSlug(input.page_slug); } catch { throw fail('Choose a canonical page.'); }
      const page = await getPageRecord(tx, pageSlug);
      if (!canonical(page, existing.data.kind)) throw fail('Choose a canonical page of the candidate type.');
      const conflicting = matches.filter(match => match.reasons.includes('contact') && match.page_slug !== pageSlug);
      if (conflicting.length) throw fail('A personal contact route belongs to a different Brain page. Resolve identity before linking.', 409);
      status = 'linked';
    } else if (decision === 'approve' || decision === 'approve_new') {
      if (matches.some(match => match.reasons.includes('contact'))) throw fail('A matching personal contact route already exists in Brain. Link or resolve that identity instead.', 409);
      if (matches.length && !dismissal) throw fail('Explain why suggested Brain matches are different identities before approving a new page.', 409);
      status = 'approved';
    } else status = 'rejected';
    if (existing.data.status === 'linked' && (status !== 'linked' || existing.data.page_slug !== pageSlug)) throw fail('Linked identity cannot be replaced. Resolve canonical identity separately.', 409);
    if (existing.data.status === status && existing.data.page_slug === pageSlug && existing.data.resolution_note === note && existing.data.match_dismissal_note === dismissal) return response(existing);
    if (organization && status === 'linked') await enrollQualifiedOutreachOrganization(tx, owner, pageSlug, note, now);
    const event = { decision, status, page_slug: pageSlug, resolution_note: note, match_dismissal_note: dismissal, at: new Date(now).toISOString(), match_pages: matches.map(match => match.page_slug) };
    return response(await upsertOverlayRecord(tx, { ...key(owner, id), now, data: { ...existing.data, status, page_slug: pageSlug, resolution_note: note, match_dismissal_note: dismissal, revision: existing.data.revision + 1, history: [...existing.data.history, event] } }));
  });
}

// A staged person can carry proposed copy before approval creates a canonical page.
export async function updateOutreachCandidateDraft(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor), id = identifier(input?.id);
  if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 16000) throw fail('Provide exact draft text up to 16000 characters.');
  if (!['linkedin', 'x', 'email'].includes(input.channel)) throw fail('Choose a supported message channel.');
  return outreachMutation(db, owner, async tx => {
    const existing = await getOverlayRecord(tx, key(owner, id));
    if (!existing) throw fail('Candidate not found.', 404);
    if (!Number.isSafeInteger(input.expected_revision) || existing.data.revision !== input.expected_revision) throw fail('Candidate changed. Refresh before editing.', 409);
    const audience = await getOverlayRecord(tx, key(owner, existing.data.audience_id, 'audience'));
    if (!isActiveOutreachAudience(audience?.data)) throw fail('Resume this audience before preparing a message.', 409);
    if (existing.data.kind !== 'people' || !['pending', 'approved'].includes(existing.data.status)) throw fail('Only an unlinked person candidate can hold proposed message text.', 409);
    if (existing.data.draft_message === input.message && existing.data.draft_channel === input.channel) return response(existing);
    return response(await upsertOverlayRecord(tx, { ...key(owner, id), now, data: { ...existing.data, draft_message: input.message, draft_channel: input.channel, draft_updated_at: new Date(now).toISOString(), revision: existing.data.revision + 1 } }));
  });
}
