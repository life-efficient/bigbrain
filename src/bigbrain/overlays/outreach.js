import { isActiveOutreachAudience, normalizeOutreachSegments, validateOutreachSegmentValues } from './outreach-segments.js';
import { buildCandidatePayload, OUTREACH_CANDIDATE_SCHEMA } from './outreach-candidates.js';
import { getOutreachContext } from './outreach-context.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';

import { getPageRecord, getPagesBySlugs } from '../db.js';
import { normalizeCanonicalPageSlug } from '../page-links.js';
import { getOverlayRecord, listOverlayRecords, upsertOverlayRecord, withOverlayTransaction } from '../overlay-store.js';

export const OUTREACH_OVERLAY_ID = 'outreach';
export const OUTREACH_ENTITY_SCHEMA = Object.freeze({
  version: 1,
  storage: 'overlay_records',
  owner_scope: 'brain_and_member',
  entity: { record_type: 'entity', scope_key: 'canonical_page_slug', fields: ['page_slug', 'page_type', 'status', 'review_note', 'reviewed_at', 'revision'], statuses: ['pending', 'qualified', 'rejected'] },
  affiliation: { record_type: 'affiliation', scope_key: 'person_organization_pair_hash', fields: ['person_slug', 'organization_slug', 'role', 'source_url', 'status', 'history', 'revision'], statuses: ['active', 'ended'] },
});
const writes = new WeakMap();

export function outreachOwnerKey(actor = null) {
  return actor?.email ? `member:${String(actor.email).trim().toLowerCase()}` : 'local';
}

const outreachOverlay = Object.freeze({ id: OUTREACH_OVERLAY_ID, name: 'Outreach', schema_version: 6 });

export async function outreachSummary(config, db, {actor = null} = {}) {
  // Legacy message/prospect memberships count until the explicit entity
  // migration. No contact history, page bodies or candidate matching needed.
  const owner = outreachOwnerKey(actor);
  const sql = `WITH records AS (
      SELECT record_type, data_json->>'status' AS status, data_json->>'page_slug' AS slug,
        data_json->>'page_type' AS page_type
      FROM overlay_records WHERE overlay_id = 'outreach' AND owner_key = ${db.backend === 'postgres' ? '$1' : '?'}
    )
    SELECT COUNT(*) FILTER (WHERE record_type='audience') AS audiences,
      COUNT(*) FILTER (WHERE record_type='candidate') AS candidates,
      COUNT(*) FILTER (WHERE record_type='prospect') AS prospects,
      COUNT(*) FILTER (WHERE record_type='template') AS templates,
      COUNT(*) FILTER (WHERE record_type='message') AS messages,
      COUNT(*) FILTER (WHERE record_type='annotation') AS annotations,
      COUNT(*) FILTER (WHERE record_type='prospect' AND status='pending') AS pending,
      COUNT(*) FILTER (WHERE record_type='prospect' AND status='rejected') AS rejected,
      COUNT(*) FILTER (WHERE record_type='prospect' AND status='qualified') AS qualified,
      COUNT(DISTINCT slug) FILTER (WHERE record_type='entity' AND page_type='organizations') AS organizations,
      COUNT(DISTINCT slug) FILTER (WHERE record_type IN ('prospect','message') OR (record_type='entity' AND page_type='people')) AS people
    FROM records`;
  const row = db.backend === 'postgres' ? (await db.query(sql, [owner])).rows[0] : db.raw.prepare(sql).get(owner);
  const { pending, rejected, qualified, ...counts } = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
  return {
    brain: { brain_id: config.brainId, brain_name: config.brainName }, overlay: outreachOverlay,
    entity_schema: OUTREACH_ENTITY_SCHEMA, candidate_schema: OUTREACH_CANDIDATE_SCHEMA,
    counts, summary: { audiences: counts.audiences, pending, qualified, rejected },
  };
}

export async function outreachAudienceMembers(db, {actor = null, audienceId, limit = 25, cursor = 0}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(cursor) || cursor < 0) {
    throw problem('Choose a limit from 1 to 100 and a nonnegative cursor.', 400);
  }
  const ownerKey = outreachOwnerKey(actor);
  const audience = await get(db, ownerKey, 'audience', identifier(audienceId));
  if (!audience) throw problem('Audience not found.', 404);
  const rows = await listOverlayRecords(db, {
    ownerKey, overlayId: OUTREACH_OVERLAY_ID, recordType: 'prospect', audienceId: audience.scope_key, limit: limit + 1, cursor,
  });
  const members = rows.slice(0, limit).map(response);
  const pages = await getPagesBySlugs(db, members.map(row => row.page_slug));
  const people = new Map(pages.filter(isPerson).map(({slug, title, summary}) => [slug, {slug, title, summary}]));
  return {
    audience_id: audience.scope_key, next_cursor: rows.length > limit ? cursor + limit : null,
    members: members.map(row => ({...row, person: people.get(row.page_slug) || null})),
  };
}

function byField(rows, field) {
  const index = new Map();
  for (const row of rows) {
    if (!index.has(row[field])) index.set(row[field], []);
    index.get(row[field]).push(row);
  }
  return index;
}

export async function buildOutreachPayload(config, db, { actor = null } = {}) {
  const owner = outreachOwnerKey(actor);
  const [audienceRecords, prospectRecords, templateRecords, messageRecords, annotationRecords, entityRecords, affiliationRecords] = await Promise.all([
    listAll(db, owner, 'audience'), listAll(db, owner, 'prospect'),
    listAll(db, owner, 'template'), listAll(db, owner, 'message'), listAll(db, owner, 'annotation'),
    listAll(db, owner, 'entity'), listAll(db, owner, 'affiliation'),
  ]);
  const annotations = annotationRecords.map(response).sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
  const prospectCounts = new Map();
  for (const record of prospectRecords) {
    const id = record.data.audience_id;
    prospectCounts.set(id, (prospectCounts.get(id) || 0) + 1);
  }
  const audiences = audienceRecords.map(record => ({ ...response(record), segments: record.data.segments || {}, starred: record.data.starred === true, target_organization_slugs: record.data.target_organization_slugs || [], discovery_mode: record.data.target_organization_slugs?.length ? 'direct_people' : 'organizations' }))
    .sort((a, b) => Number(b.starred) - Number(a.starred)
      || (prospectCounts.get(b.id) || 0) - (prospectCounts.get(a.id) || 0)
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const audienceMap = new Map(audiences.map((row) => [row.id, row]));
  const affiliations = affiliationRecords.map(response);
  const slugs = [...new Set([...prospectRecords, ...messageRecords, ...entityRecords].map((record) => record.data.page_slug).concat(affiliations.flatMap(row => [row.person_slug, row.organization_slug])))];
  const pages = [];
  for (let offset = 0; offset < slugs.length; offset += 500) {
    pages.push(...await getPagesBySlugs(db, slugs.slice(offset, offset + 500)));
  }
  const prospectsBySlug = byField(prospectRecords.map(row => row.data), 'page_slug');
  const messagesBySlug = byField(messageRecords.map(row => row.data), 'page_slug');
  const contacts = new Map(pages.filter(isPerson).map(page => [page.slug,
    outreachContactChannels(page, prospectsBySlug.get(page.slug) || [], messagesBySlug.get(page.slug) || []),
  ]));
  const pageMap = new Map(pages.filter(isPerson).map((page) => [page.slug, page]));
  const prospects = prospectRecords.map((record) => {
    const row = response(record);
    const person = pageMap.get(row.page_slug);
    return {
      ...row,
      segment_values: row.segment_values || {},
      audience_name: audienceMap.get(row.audience_id)?.name || '',
      person: person ? { slug: person.slug, title: person.title, summary: person.summary || '', contact_channels: contacts.get(person.slug) || [] } : null,
    };
  }).sort((a, b) => b.discovered_at.localeCompare(a.discovered_at) || a.id.localeCompare(b.id));
  const templates = templateRecords.map(response).sort((a, b) => a.name.localeCompare(b.name));
  const messages = messageRecords.map((record) => {
    const row = response(record);
    const person = pageMap.get(row.page_slug);
    return {
      ...row,
      audience_name: audienceMap.get(row.audience_id)?.name || '',
      person: person ? { slug: person.slug, title: person.title, summary: person.summary || '', contact_channels: contacts.get(person.slug) || [] } : null,
    };
  }).sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
  const candidates = await buildCandidatePayload(db, { actor });
  const memberships = new Map();
  for (const candidate of candidates) {
    if (candidate.kind !== 'organizations' || candidate.status !== 'linked') continue;
    const entries = memberships.get(candidate.page_slug) || [];
    entries.push({
      candidate_id: candidate.id,
      candidate_revision: candidate.revision,
      audience_id: candidate.audience_id,
      audience_name: audienceMap.get(candidate.audience_id)?.name || '',
      segment_values: candidate.segment_values,
      fit_reason: candidate.fit_reason,
      summary: candidate.summary,
      source_url: candidate.source_url,
      location: candidate.location,
    });
    memberships.set(candidate.page_slug, entries);
  }
  const directory = outreachDirectory(pages, entityRecords, prospects, messages, affiliations, contacts, memberships);
  return {
    candidates,
    candidate_schema: OUTREACH_CANDIDATE_SCHEMA,
    overlay: outreachOverlay,
    ...directory,
    entity_schema: OUTREACH_ENTITY_SCHEMA,
    affiliations,
    brain: { brain_id: config.brainId, brain_name: config.brainName },
    audiences: audiences.map((row) => ({ ...row, applicable_feedback: relevantFeedback(annotations, { audience_id: row.id }) })),
    prospects: prospects.map((row) => ({ ...row, applicable_feedback: relevantFeedback(annotations, row) })),
    templates: templates.map((row) => ({ ...row, applicable_feedback: relevantFeedback(annotations, { ...row, template_id: row.id }) })),
    messages: messages.map((row) => ({ ...row, applicable_feedback: relevantFeedback(annotations, row) })),
    annotations,
    template_stats: templateStats(templates, messages),
    summary: {
      audiences: audiences.length,
      pending: prospects.filter((row) => row.status === 'pending').length,
      qualified: prospects.filter((row) => row.status === 'qualified').length,
      rejected: prospects.filter((row) => row.status === 'rejected').length,
    },
  };
}

export async function createOutreachAudience(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = input?.id == null ? randomUUID() : identifier(input.id);
  const data = audienceFields(input);
  return mutate(db, owner, async (tx) => {
    const existing = await get(tx, owner, 'audience', id);
    // An explicit identifier makes initialization retry-safe without replacing edits.
    if (existing) return response(existing);
    await validateAudienceOrganizations(tx, data.target_organization_slugs);
    return save(tx, owner, 'audience', id, { ...data, revision: 1 }, now);
  });
}

export async function updateOutreachAudience(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'audience', id);
    checkRevision(existing, input?.expected_revision);
    const data = audienceFields({ ...existing.data, ...input });
    await validateAudienceOrganizations(tx, data.target_organization_slugs);
    if (input?.segments !== undefined) {
      const memberships = await Promise.all(['prospect', 'candidate'].map(kind => listAll(tx, owner, kind)));
      for (const record of memberships.flat()) {
        if (record.data.audience_id === id) validateOutreachSegmentValues(record.data.segment_values, data.segments);
      }
    }
    return save(tx, owner, 'audience', id, { ...data, revision: existing.data.revision + 1 }, now);
  });
}

export async function addOutreachProspect(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const audienceId = identifier(input?.audience_id);
  let pageSlug;
  try { pageSlug = normalizeCanonicalPageSlug(input?.page_slug); }
  catch { throw problem('Choose an existing person page.', 400); }
  const fitReason = text(input?.fit_reason, 'Fit reason', { required: true });
  const sourceUrl = httpUrl(input?.source_url);
  const discoveredAt = timestamp(input?.discovered_at ?? now);
  const id = createHash('sha256').update(`${audienceId}\0${pageSlug}`).digest('hex');
  return mutate(db, owner, async (tx) => {
    const audience = await requireRecord(tx, owner, 'audience', audienceId);
    const page = await getPageRecord(tx, pageSlug);
    if (!isPerson(page)) throw problem('Choose an existing canonical person page.', 400);
    const existing = await get(tx, owner, 'prospect', id);
    if (existing) {
      await enrollEntity(tx, owner, pageSlug, now);
      return response(existing);
    }
    if (!isActiveOutreachAudience(audience.data)) throw problem('Resume this audience before adding prospects.', 409);
    await enrollEntity(tx, owner, pageSlug, now);
    return save(tx, owner, 'prospect', id, {
      audience_id: audienceId,
      page_slug: pageSlug,
      fit_reason: fitReason,
      source_url: sourceUrl,
      discovered_at: discoveredAt,
      segment_values: validateOutreachSegmentValues(input?.segment_values, audience.data.segments),
      status: 'pending',
      review_note: '',
      reviewed_at: null,
      revision: 1,
    }, now);
  });
}

export async function setOutreachProspectSegments(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async tx => {
    const existing = await requireRecord(tx, owner, 'prospect', id);
    checkRevision(existing, input?.expected_revision);
    const audience = await requireRecord(tx, owner, 'audience', existing.data.audience_id);
    if (input?.segment_values === undefined) throw problem('Provide subsegment values or an empty map.', 400);
    const segmentValues = validateOutreachSegmentValues(input.segment_values, audience.data.segments);
    return save(tx, owner, 'prospect', id, { ...existing.data, segment_values: segmentValues, revision: existing.data.revision + 1 }, now);
  });
}

export async function reviewOutreachProspect(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  const status = choice(input?.status, ['pending', 'qualified', 'rejected'], 'Review status');
  const reviewNote = text(input?.review_note, 'Review note');
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'prospect', id);
    checkRevision(existing, input?.expected_revision);
    // Removed people remain visible as unavailable, but cannot be qualified.
    if (status === 'qualified' && !isPerson(await getPageRecord(tx, existing.data.page_slug))) {
      throw problem('The person page is no longer available.', 409);
    }
    return save(tx, owner, 'prospect', id, {
      ...existing.data,
      status,
      review_note: reviewNote,
      reviewed_at: status === 'pending' ? null : timestamp(now),
      revision: existing.data.revision + 1,
    }, now);
  });
}

// Membership is page-scoped overlay state. Canonical names and summaries are
// always hydrated from pages and never copied into overlay records.
export async function enrollOutreachEntity(db, input, { actor = null, now = new Date() } = {}) {
  const slug = entitySlug(input?.page_slug);
  const owner = outreachOwnerKey(actor);
  return mutate(db, owner, tx => enrollEntity(tx, owner, slug, now));
}

export async function reviewOutreachEntity(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const slug = entitySlug(input?.page_slug);
  const status = choice(input?.status, ['pending', 'qualified', 'rejected'], 'Review status');
  const reviewNote = text(input?.review_note, 'Review note');
  return mutate(db, owner, async tx => {
    const existing = await requireRecord(tx, owner, 'entity', slug);
    checkRevision(existing, input?.expected_revision);
    if (existing.data.page_type !== 'organizations') throw problem('Choose an enrolled organization to review.', 400);
    if (status === 'qualified' && !isOrganization(await getPageRecord(tx, slug))) {
      throw problem('The organization page is no longer available.', 409);
    }
    return save(tx, owner, 'entity', slug, {
      ...existing.data, status, review_note: reviewNote,
      reviewed_at: status === 'pending' ? null : timestamp(now),
      revision: existing.data.revision + 1,
    }, now);
  });
}

export async function migrateOutreachEntities(db, _input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  return mutate(db, owner, async tx => {
    const records = [...await listAll(tx, owner, 'prospect'), ...await listAll(tx, owner, 'message')];
    let enrolled = 0;
    for (const slug of new Set(records.map(row => row.data.page_slug))) {
      if (!isPerson(await getPageRecord(tx, slug))) continue;
      if (!await get(tx, owner, 'entity', slug)) { await enrollEntity(tx, owner, slug, now); enrolled++; }
    }
    return { enrolled };
  });
}

export async function setOutreachAffiliation(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const personSlug = entitySlug(input?.person_slug);
  const organizationSlug = entitySlug(input?.organization_slug);
  const role = text(input?.role, 'Role', { max: 200 });
  const sourceUrl = httpUrl(input?.source_url);
  const status = choice(input?.status ?? 'active', ['active', 'ended'], 'Affiliation status');
  const id = createHash('sha256').update(`${personSlug}\0${organizationSlug}`).digest('hex');
  return mutate(db, owner, async tx => {
    if (!isPerson(await getPageRecord(tx, personSlug))) throw problem('Choose an existing canonical person page.', 400);
    if (!isOrganization(await getPageRecord(tx, organizationSlug))) throw problem('Choose an existing canonical organization page.', 400);
    const existing = await get(tx, owner, 'affiliation', id);
    if (existing) {
      if (input?.expected_revision == null && existing.data.role === role && existing.data.source_url === sourceUrl && existing.data.status === status) return response(existing);
      checkRevision(existing, input?.expected_revision);
    } else if (input?.expected_revision != null) {
      throw problem('This affiliation no longer exists. Refresh and try again.', 409);
    }
    await enrollEntity(tx, owner, personSlug, now);
    await enrollEntity(tx, owner, organizationSlug, now);
    const history = existing ? [...(existing.data.history || []), {
      role: existing.data.role, source_url: existing.data.source_url, status: existing.data.status,
      revision: existing.data.revision, recorded_at: existing.updated_at,
    }] : [];
    return save(tx, owner, 'affiliation', id, {
      person_slug: personSlug, organization_slug: organizationSlug,
      role, source_url: sourceUrl, status, history, revision: (existing?.data.revision || 0) + 1,
    }, now);
  });
}

function entitySlug(value) {
  try { return normalizeCanonicalPageSlug(value); }
  catch { throw problem('Choose an existing canonical person or organization page.', 400); }
}

function isOrganization(page) {
  return page?.type === 'organizations' && page.page_kind === 'canonical' && page.slug?.startsWith('organizations/') && !page.slug.includes('/.raw/');
}

async function enrollEntity(tx, owner, slug, now) {
  const page = await getPageRecord(tx, slug);
  if (!isPerson(page) && !isOrganization(page)) throw problem('Choose an existing canonical person or organization page.', 400);
  const existing = await get(tx, owner, 'entity', slug);
  if (existing) return response(existing);
  return save(tx, owner, 'entity', slug, { page_slug: slug, page_type: page.type, ...(isOrganization(page) ? { status: 'pending', review_note: '', reviewed_at: null } : {}), revision: 1 }, now);
}

// Runs within candidate resolution's owner-scoped transaction.
export async function enrollQualifiedOutreachOrganization(tx, owner, slug, note, now) {
  const page = await getPageRecord(tx, slug);
  if (!isOrganization(page)) throw problem('Choose an existing canonical organization page.', 400);
  const existing = await get(tx, owner, 'entity', slug);
  if (existing?.data.status === 'qualified') return response(existing);
  if (existing?.data.status === 'rejected') throw problem('This organization was previously rejected. Review its existing qualification before linking.', 409);
  return save(tx, owner, 'entity', slug, {
    ...existing?.data,
    page_slug: slug,
    page_type: page.type,
    status: 'qualified',
    review_note: note,
    reviewed_at: timestamp(now),
    revision: (existing?.data.revision || 0) + 1,
  }, now);
}

// Contact routes are attributed fields, never guessed from names or arbitrary links.
export function outreachContactChannels(page, prospects = [], messages = []) {
  const found = new Map();
  function add(value, source, evidence = {}) {
    if (typeof value !== 'string') return;
    const raw = value.trim();
    if (/^(?:mailto:)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/i.test(raw)) {
      const email = raw.replace(/^mailto:/i, '').toLowerCase();
      found.set(`email:${email}`, found.get(`email:${email}`) || { channel: 'email', label: 'Email', value: email, url: `mailto:${email}`, source, ...evidence });
      return;
    }
    let url;
    try { url = new URL(raw); } catch { return; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    let channel, label, normalized;
    if ((host === 'linkedin.com' || /^[a-z]{2}\.linkedin\.com$/.test(host)) && /^\/in\/[^/]+(?:\/[a-z]{2})?\/?$/i.test(url.pathname)) {
      channel = 'linkedin'; label = 'LinkedIn'; normalized = `https://www.linkedin.com${`/in/${url.pathname.split('/')[2]}`}/`;
    } else if (['x.com', 'twitter.com', 'mobile.twitter.com'].includes(host) && /^\/[a-zA-Z0-9_]{1,15}\/?$/.test(url.pathname)
      && !['home', 'search', 'explore', 'intent', 'share', 'settings', 'messages', 'notifications', 'i', 'compose'].includes(url.pathname.split('/')[1].toLowerCase())) {
      channel = 'x'; label = 'X'; normalized = `https://x.com/${url.pathname.split('/')[1].toLowerCase()}`;
    }
    if (channel) {
      const key = `${channel}:${normalized.toLowerCase()}`;
      if (!found.has(key)) found.set(key, { channel, label, value: normalized, url: normalized, source, ...evidence });
    }
  }
  function values(value) {
    if (typeof value === 'string') add(value, 'canonical_page');
    else if (Array.isArray(value)) value.forEach(values);
    else if (value && typeof value === 'object') {
      if (typeof value.value === 'string' && ['linkedin', 'x', 'twitter', 'email'].includes(value.type || value.channel)) add(value.value, 'canonical_page', { ...(value.verified_at ? { verified_at: value.verified_at } : {}), ...(value.primary === true ? { primary: true } : {}) });
      for (const [key, item] of Object.entries(value)) if (/^(?:linkedin|linkedin_url|x|x_url|twitter|twitter_url|email|emails|url|href|value|contact_channels|contacts|profiles|socials|contact)$/i.test(key)) values(item);
    }
  }
  let metadata = page?.frontmatter_json;
  if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch { metadata = {}; } }
  values(metadata);
  // Only explicit contact rows, not reference lists, biographies of others or source citations.
  for (const line of String(page?.compiled_truth || '').split('\n')) {
    if (!/^\s*(?:[-*]\s+|\|\s*)?(?:\*\*)?(?:personal\s+)?(?:linkedin|x|twitter|e-?mail|public profile|contact channels?)\b(?:\*\*)?\s*[:|]/i.test(line)) continue;
    for (const match of line.matchAll(/https?:\/\/[^\s<>)\]|]+|(?:mailto:)?[A-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)) add(match[0].replace(/[.,;]+$/, ''), 'canonical_page');
  }
  for (const prospect of prospects) add(prospect.source_url, 'prospect_source');
  for (const message of messages) add(message.recipient_url, 'message_recipient');
  return [...found.values()].sort((a, b) => ['linkedin', 'x', 'email'].indexOf(a.channel) - ['linkedin', 'x', 'email'].indexOf(b.channel) || a.url.localeCompare(b.url));
}

function outreachDirectory(pages, entityRecords, prospects, messages, affiliations, contacts, memberships) {
  const pageMap = new Map(pages.map(page => [page.slug, page]));
  const members = new Map(entityRecords.map(record => [record.data.page_slug, response(record)]));
  // Legacy memberships remain visible without making a read perform migration.
  for (const row of [...prospects, ...messages]) if (!members.has(row.page_slug)) {
    members.set(row.page_slug, { id: row.page_slug, page_slug: row.page_slug, page_type: 'people', revision: 0 });
  }
  const brief = slug => {
    const page = pageMap.get(slug);
    return isPerson(page) || isOrganization(page) ? { slug, title: page.title, summary: page.summary || '', ...(isPerson(page) ? { contact_channels: contacts.get(slug) || [] } : {}) } : null;
  };
  const active = affiliations.filter(row => row.status === 'active');
  const byPerson = byField(active, 'person_slug');
  const byOrganization = byField(active, 'organization_slug');
  const prospectsBySlug = byField(prospects, 'page_slug');
  const messagesBySlug = byField(messages, 'page_slug');
  const personRows = [...members.values()].filter(row => row.page_type === 'people').map(row => {
    const links = byPerson.get(row.page_slug) || [];
    const matches = prospectsBySlug.get(row.page_slug) || [];
    const personalMessages = messagesBySlug.get(row.page_slug) || [];
    const history = personalMessages.filter(message => message.status === 'sent');
    const checked = history.filter(message => message.last_checked_at).sort((a, b) => b.last_checked_at.localeCompare(a.last_checked_at));
    const due = history.filter(message => message.response_status !== 'replied' && message.next_check_at).map(message => message.next_check_at).sort();
    return {
      response_status: history.some(message => message.response_status === 'replied') ? 'replied' : checked[0]?.response_status || 'unchecked',
      last_response_check_at: checked[0]?.last_checked_at || null,
      next_check_at: due[0] || null,
      response_notes: checked[0]?.reviews?.at(-1)?.notes || '', ...row, page: brief(row.page_slug), contact_channels: contacts.get(row.page_slug) || [], organization_slugs: links.map(link => link.organization_slug),
      organizations: links.map(link => ({ ...(brief(link.organization_slug) || { slug: link.organization_slug, title: 'Organization unavailable', summary: '' }), role: link.role, source_url: link.source_url })),
      audiences: [...new Map(matches.map(prospect => [prospect.audience_id, { id: prospect.audience_id, name: prospect.audience_name }])).values()],
      prospect_count: matches.length, message_count: personalMessages.length,
    };
  });
  const organizations = [...members.values()].filter(row => row.page_type === 'organizations').map(row => {
    const links = byOrganization.get(row.page_slug) || [];
    const people = links.map(link => ({ page_slug: link.person_slug, page: brief(link.person_slug), role: link.role, source_url: link.source_url }));
    const personSlugs = [...new Set(people.map(person => person.page_slug))];
    return { ...row, audience_memberships: memberships.get(row.page_slug) || [], status: row.status || 'pending', review_note: row.review_note || '', reviewed_at: row.reviewed_at || null, page: brief(row.page_slug), people, people_count: people.length,
      prospect_count: personSlugs.reduce((n, slug) => n + (prospectsBySlug.get(slug)?.length || 0), 0),
      message_count: personSlugs.reduce((n, slug) => n + (messagesBySlug.get(slug)?.length || 0), 0) };
  });
  const byName = (a, b) => (a.page?.title || a.page_slug).localeCompare(b.page?.title || b.page_slug);
  return { people: personRows.sort(byName), organizations: organizations.sort(byName) };
}

function audienceFields(input) {
  if (input?.starred !== undefined && typeof input.starred !== 'boolean') throw problem('Starred must be a boolean.', 400);
  if (input?.target_organization_slugs !== undefined && (!Array.isArray(input.target_organization_slugs) || input.target_organization_slugs.length > 100)) throw problem('Provide up to 100 target organization page slugs.', 400);
  const targets = [...new Set((input?.target_organization_slugs || []).map(value => entitySlug(value)))];
  return {
    target_organization_slugs: targets,
    segments: normalizeOutreachSegments(input?.segments),
    starred: input?.starred ?? false,
    name: text(input?.name, 'Audience name', { required: true, max: 160 }),
    description: text(input?.description, 'Description', { required: true }),
    inclusion_criteria: text(input?.inclusion_criteria, 'Inclusion criteria'),
    exclusion_criteria: text(input?.exclusion_criteria, 'Exclusion criteria'),
    relevance: text(input?.relevance, 'Reason to connect'),
    channel: choice(input?.channel ?? 'linkedin', ['linkedin'], 'Channel'),
    status: choice(input?.status ?? 'active', ['priority', 'active', 'paused', 'archived'], 'Audience status'),
  };
}

async function validateAudienceOrganizations(db, slugs) {
  for (const slug of slugs) if (!isOrganization(await getPageRecord(db, slug))) throw problem('Target organizations must be existing canonical organization pages.', 400);
}

function isPerson(page) {
  return page?.type === 'people' && page.page_kind === 'canonical' && page.slug?.startsWith('people/') && !page.slug.includes('/.raw/');
}

function recordKey(owner, type, id) {
  return { ownerKey: owner, overlayId: OUTREACH_OVERLAY_ID, recordType: type, scopeKey: id };
}

function get(db, owner, type, id) { return getOverlayRecord(db, recordKey(owner, type, id)); }

async function requireRecord(db, owner, type, id) {
  const record = await get(db, owner, type, id);
  if (!record) throw problem(`${type[0].toUpperCase()}${type.slice(1)} not found.`, 404);
  return record;
}

async function save(db, owner, type, id, data, now) {
  return response(await upsertOverlayRecord(db, { ...recordKey(owner, type, id), data, now, schemaVersion: 1 }));
}

function response(record) {
  return { id: record.scope_key, ...record.data, created_at: record.created_at, updated_at: record.updated_at };
}

async function listAll(db, ownerKey, recordType) {
  const records = [];
  for (let cursor = 0; ; cursor += 500) {
    const page = await listOverlayRecords(db, { ownerKey, overlayId: OUTREACH_OVERLAY_ID, recordType, limit: 500, cursor });
    records.push(...page);
    if (page.length < 500) return records;
  }
}

async function mutate(db, owner, operation) {
  // SQLite shares a single connection. Serialize this overlay's transactions so
  // simultaneous requests cannot nest BEGINs; PostgreSQL also locks across workers.
  const previous = writes.get(db) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => withOverlayTransaction(db, async (tx) => {
    if (tx.backend === 'postgres') {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`outreach:${owner}`]);
    }
    return operation(tx);
  }));
  writes.set(db, pending);
  try { return await pending; }
  finally { if (writes.get(db) === pending) writes.delete(db); }
}

function checkRevision(record, expected) {
  if (!Number.isSafeInteger(expected) || expected < 1) throw problem('The current revision is required.', 400);
  if (record.data.revision !== expected) throw problem('This record changed. Refresh and try again.', 409);
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)) throw problem('Invalid outreach identifier.', 400);
  return value;
}

function text(value, label, { required = false, max = 8000 } = {}) {
  if (value == null && !required) return '';
  if (typeof value !== 'string') throw problem(`${label} must be text.`, 400);
  const result = value.trim();
  if (required && !result) throw problem(`${label} is required.`, 400);
  if (result.length > max) throw problem(`${label} must be at most ${max} characters.`, 400);
  return result;
}

function choice(value, allowed, label) {
  if (!allowed.includes(value)) throw problem(`${label} must be ${allowed.join(' or ')}.`, 400);
  return value;
}

function httpUrl(value) {
  const raw = text(value, 'Source URL', { required: true, max: 2048 });
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    return url.href;
  } catch { throw problem('Source URL must be an HTTP or HTTPS link without credentials.', 400); }
}

function timestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw problem('A valid discovery date is required.', 400);
  return date.toISOString();
}

function problem(message, statusCode) { return Object.assign(new Error(message), { statusCode }); }

export async function createOutreachTemplate(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = input?.id == null ? randomUUID() : identifier(input.id);
  const data = templateFields(input);
  return mutate(db, owner, async (tx) => {
    const existing = await get(tx, owner, 'template', id);
    if (existing) return response(existing);
    await requireRecord(tx, owner, 'audience', data.audience_id);
    return save(tx, owner, 'template', id, { ...data, revision: 1 }, now);
  });
}

export async function updateOutreachTemplate(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'template', id);
    checkRevision(existing, input?.expected_revision);
    const data = templateFields({ ...existing.data, ...input });
    if (data.audience_id !== existing.data.audience_id) throw problem('A template cannot move to another audience. Create a new template instead.', 400);
    await requireRecord(tx, owner, 'audience', data.audience_id);
    return save(tx, owner, 'template', id, { ...data, revision: existing.data.revision + 1 }, now);
  });
}

export async function sampleOutreachMessage(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  const prospectId = identifier(input?.prospect_id);
  const channel = messageChannel(input?.channel);
  return mutate(db, owner, async (tx) => {
    const existing = await get(tx, owner, 'message', id);
    if (existing) {
      if (existing.data.prospect_id !== prospectId || existing.data.channel !== channel) {
        throw problem('This draft identifier belongs to a different prospect or channel.', 409);
      }
      return response(existing);
    }
    const prospect = await requireRecord(tx, owner, 'prospect', prospectId);
    if (prospect.data.status === 'rejected') throw problem('A rejected prospect cannot receive a new draft.', 409);
    if (!isPerson(await getPageRecord(tx, prospect.data.page_slug))) throw problem('The person page is no longer available.', 409);
    const audience = await requireRecord(tx, owner, 'audience', prospect.data.audience_id);
    if (!isActiveOutreachAudience(audience.data)) throw problem('Resume this audience before preparing a message.', 409);
    const priorMessages = await listAll(tx, owner, 'message');
    if (priorMessages.some((row) => row.data.page_slug === prospect.data.page_slug && row.data.channel === channel && row.data.status !== 'cancelled')) {
      throw problem('This person already has an outreach message on this channel. Review the existing conversation.', 409);
    }
    const templates = (await listAll(tx, owner, 'template')).filter((row) => (
      row.data.audience_id === prospect.data.audience_id && row.data.channel === channel && row.data.status === 'active'
    ));
    if (!templates.length) throw problem('Add an active template for this audience and channel first.', 409);
    const template = templates[randomInt(templates.length)];
    const feedback = relevantFeedback((await listAll(tx, owner, 'annotation')).map(response), {
      audience_id: prospect.data.audience_id, page_slug: prospect.data.page_slug, template_id: template.scope_key,
    });
    return save(tx, owner, 'message', id, {
      template_id: template.scope_key,
      template_revision: template.data.revision,
      template_name: template.data.name,
      template_body: template.data.body,
      page_slug: prospect.data.page_slug,
      audience_id: prospect.data.audience_id,
      prospect_id: prospectId,
      channel,
      message: template.data.body,
      feedback_context: feedback,
      brain_context: await getOutreachContext(tx, { page_slug: prospect.data.page_slug, actor, now }),
      status: 'draft',
      approval_status: 'pending',
      approved_at: null,
      revision: 1,
      recipient_url: '',
      thread_url: '',
      sent_at: null,
      send_evidence: '',
      response_status: 'unchecked',
      last_checked_at: null,
      reviews: [],
    }, now);
  });
}

export async function updateOutreachDraft(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  const message = exactText(input?.message, 'Draft message');
  return mutate(db, owner, async tx => {
    const existing = await requireRecord(tx, owner, 'message', id);
    checkRevision(existing, input?.expected_revision);
    if (existing.data.status !== 'draft') throw problem('Only a draft can be edited.', 409);
    const audience = await requireRecord(tx, owner, 'audience', existing.data.audience_id);
    if (!isActiveOutreachAudience(audience.data)) throw problem('Resume this audience before preparing a message.', 409);
    if (message === existing.data.message) return response(existing);
    return save(tx, owner, 'message', id, {
      ...existing.data, message,
      brain_context: await getOutreachContext(tx, { page_slug: existing.data.page_slug, actor, now, exclude_message_id: existing.scope_key }),
      approval_status: 'pending', approved_at: null, approved_message: null, approved_brain_context: null,
      revision: existing.data.revision + 1,
    }, now);
  });
}

export async function approveOutreachMessage(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'message', id);
    checkRevision(existing, input?.expected_revision);
    if (existing.data.status !== 'draft') throw problem('Only a draft can be approved.', 409);
    const audience = await requireRecord(tx, owner, 'audience', existing.data.audience_id);
    if (!isActiveOutreachAudience(audience.data)) throw problem('Resume this audience before preparing a message.', 409);
    if (existing.data.approval_status === 'approved') return response(existing);
    return save(tx, owner, 'message', id, {
      ...existing.data,
      approval_status: 'approved',
      approved_at: timestamp(now),
      approved_message: existing.data.message,
      approved_brain_context: await getOutreachContext(tx, { page_slug: existing.data.page_slug, actor, now, exclude_message_id: existing.scope_key }),
      revision: existing.data.revision + 1,
    }, now);
  });
}

export async function recordOutreachSent(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'message', id);
    const sent = {
      message: exactText(input?.message, 'Sent message'),
      recipient_url: recipient(input?.recipient_url, existing.data.channel),
      thread_url: input?.thread_url ? httpUrl(input.thread_url) : '',
      sent_at: pastTimestamp(input?.sent_at, 'Sent date', now),
      send_evidence: text(input?.send_evidence, 'Send evidence', { required: true }),
    };
    if (existing.data.status === 'sent') {
      if (Object.entries(sent).every(([key, value]) => existing.data[key] === value)) return response(existing);
      throw problem('This sent message is already recorded and cannot be replaced.', 409);
    }
    if (sent.sent_at < existing.created_at) throw problem('Sent date must be on or after the draft was prepared.', 400);
    if (existing.data.status !== 'draft') throw problem('Only a draft can be recorded as sent.', 409);
    checkRevision(existing, input?.expected_revision);
    return save(tx, owner, 'message', id, {
      ...existing.data, ...sent, status: 'sent', response_check_count: 0,
      next_check_at: new Date(Date.parse(sent.sent_at) + 24 * 60 * 60 * 1000).toISOString(),
      revision: existing.data.revision + 1,
    }, now);
  });
}

export async function reviewOutreachResponse(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  const outcome = choice(input?.outcome, ['replied', 'no_reply', 'unavailable'], 'Response outcome');
  const checkedAt = pastTimestamp(input?.checked_at, 'Checked date', now);
  const responseAt = input?.response_at ? pastTimestamp(input.response_at, 'Response date', now) : null;
  const review = {
    outcome,
    checked_at: checkedAt,
    response_at: responseAt,
    response_text: input?.response_text == null ? '' : exactText(input.response_text, 'Response text', { required: false }),
    evidence_url: httpUrl(input?.evidence_url),
    notes: text(input?.notes, 'Review notes'),
  };
  if (outcome !== 'replied' && (responseAt || review.response_text)) throw problem('Response details require a replied outcome.', 400);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'message', id);
    checkRevision(existing, input?.expected_revision);
    if (existing.data.status !== 'sent') throw problem('Record the confirmed send before reviewing responses.', 409);
    const lastReview = existing.data.reviews?.at(-1);
    if (lastReview && Object.entries(review).every(([key, value]) => lastReview[key] === value)) return response(existing);
    if (checkedAt < existing.data.sent_at || (existing.data.last_checked_at && checkedAt < existing.data.last_checked_at)) {
      throw problem('Checked date must be on or after the send and latest review.', 400);
    }
    if (responseAt && (responseAt < existing.data.sent_at || responseAt > checkedAt)) {
      throw problem('Response date must be between the send and this review.', 400);
    }
    const previousStatus = existing.data.response_status;
    const responseStatus = previousStatus === 'replied' || outcome === 'unavailable' ? previousStatus : outcome;
    const priorCount = Number.isSafeInteger(existing.data.response_check_count) ? existing.data.response_check_count : (existing.data.reviews || []).filter(item => item.outcome === 'no_reply').length;
    const responseCheckCount = priorCount + (outcome === 'no_reply' && previousStatus !== 'replied' ? 1 : 0);
    const delayHours = outcome === 'unavailable' ? 1 : Math.min(24 * (2 ** Math.min(responseCheckCount, 10)), 7 * 24);
    const nextCheckAt = responseStatus === 'replied' ? null : new Date(Date.parse(checkedAt) + delayHours * 60 * 60 * 1000).toISOString();
    return save(tx, owner, 'message', id, {
      ...existing.data,
      response_status: responseStatus,
      last_checked_at: checkedAt,
      response_check_count: responseCheckCount,
      next_check_at: nextCheckAt,
      reviews: [...existing.data.reviews, review],
      revision: existing.data.revision + 1,
    }, now);
  });
}

function templateFields(input) {
  return {
    audience_id: identifier(input?.audience_id),
    name: text(input?.name, 'Template name', { required: true, max: 160 }),
    body: exactText(input?.body, 'Template body'),
    channel: messageChannel(input?.channel ?? 'linkedin'),
    status: choice(input?.status ?? 'active', ['active', 'paused'], 'Template status'),
  };
}

function messageChannel(value) { return choice(value, ['linkedin', 'x', 'email'], 'Channel'); }

function exactText(value, label, { required = true } = {}) {
  if (typeof value !== 'string' || (required && !value.trim())) throw problem(`${label} is required.`, 400);
  if (value.length > 16000) throw problem(`${label} must be at most 16000 characters.`, 400);
  return value;
}

function recipient(value, channel) {
  const raw = text(value, 'Recipient', { required: true, max: 2048 });
  const address = raw.replace(/^mailto:/i, '');
  if (channel === 'email') {
    if (/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(address) && !/[?#/:]/.test(address)) return address;
    throw problem('Email recipient must be a valid email address.', 400);
  }
  return httpUrl(raw);
}

function pastTimestamp(value, label, now) {
  const raw = value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value;
  const match = typeof raw === 'string' && raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/);
  if (!match) throw problem(`${label} must be a timestamp with an explicit timezone.`, 400);
  const [, year, month, day, hour, minute, second, zone] = match;
  const monthDays = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const calendarValid = Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= monthDays
    && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59
    && (zone === 'Z' || (Number(zone.slice(1, 3)) <= 23 && Number(zone.slice(4)) <= 59));
  const date = new Date(raw);
  if (!calendarValid || Number.isNaN(date.getTime()) || date.getTime() > new Date(now).getTime()) {
    throw problem(`${label} must be valid and not in the future.`, 400);
  }
  return date.toISOString();
}

function templateStats(templates, messages) {
  const groups = new Map();
  function group(templateId, revision, name, audienceId, channel) {
    const key = `${templateId}:${revision}`;
    if (!groups.has(key)) groups.set(key, {
      template_id: templateId, template_revision: revision, template_name: name, audience_id: audienceId, channel,
      sent: 0, replied: 0, no_reply: 0, unchecked: 0, reviewed: 0, reply_rate: null,
    });
    return groups.get(key);
  }
  for (const row of templates) group(row.id, row.revision, row.name, row.audience_id, row.channel);
  for (const row of messages) {
    const stats = group(row.template_id, row.template_revision, row.template_name, row.audience_id, row.channel);
    if (row.status !== 'sent') continue;
    stats.sent += 1;
    stats[row.response_status] += 1;
    if (row.response_status !== 'unchecked') stats.reviewed += 1;
    stats.reply_rate = stats.reviewed ? stats.replied / stats.reviewed : null;
  }
  return [...groups.values()].sort((a, b) => a.template_name.localeCompare(b.template_name) || a.template_revision - b.template_revision);
}

export async function cancelOutreachMessage(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'message', id);
    checkRevision(existing, input?.expected_revision);
    if (existing.data.status !== 'draft') throw problem('Only an unsent draft can be cancelled.', 409);
    return save(tx, owner, 'message', id, {
      ...existing.data, status: 'cancelled', revision: existing.data.revision + 1,
    }, now);
  });
}


// Feedback is private writing guidance; it is never inserted into outbound text.
function relevantFeedback(annotations, context) {
  return annotations.filter((row) => row.status === 'active' && (
    row.target_type === 'prospect' ? Boolean(context.page_slug && row.page_slug === context.page_slug)
      : row.target_type === 'template' ? row.template_id === context.template_id
        : row.audience_id === context.audience_id
  ));
}

export async function createOutreachAnnotation(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = input?.id == null ? randomUUID() : identifier(input.id);
  const targetType = choice(input?.target_type, ['audience', 'prospect', 'template', 'message'], 'Feedback target');
  const targetId = identifier(input?.target_id);
  const fields = {
    audience: ['description', 'inclusion_criteria', 'exclusion_criteria', 'relevance'],
    prospect: ['summary', 'fit_reason', 'review_note'], template: ['body'], message: ['message'],
  };
  const field = choice(input?.field, fields[targetType], 'Feedback field');
  const sourceText = exactText(input?.source_text, 'Selected text source');
  const quote = exactText(input?.quote, 'Selected text');
  const body = text(input?.body, 'Feedback', { required: true });
  const start = input?.start;
  const end = input?.end;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > sourceText.length || sourceText.slice(start, end) !== quote) {
    throw problem('Select an exact passage from this text.', 400);
  }
  return mutate(db, owner, async (tx) => {
    const existing = await get(tx, owner, 'annotation', id);
    if (existing) {
      const expected = { target_type: targetType, target_id: targetId, field, source_text: sourceText, quote, start, end, body };
      if (!Object.entries(expected).every(([key, value]) => existing.data[key] === value)) {
        throw problem('This feedback identifier has already been used.', 409);
      }
      return response(existing);
    }
    const target = await requireRecord(tx, owner, targetType, targetId);
    checkRevision(target, input?.expected_revision);
    let currentText = target.data[field];
    if (targetType === 'prospect' && field === 'summary') {
      const person = await getPageRecord(tx, target.data.page_slug);
      if (!isPerson(person)) throw problem('The person page is no longer available.', 409);
      currentText = person.summary || '';
    }
    if (currentText !== sourceText) throw problem('This text changed. Refresh before adding feedback.', 409);
    return save(tx, owner, 'annotation', id, {
      target_type: targetType, target_id: targetId, target_revision: target.data.revision,
      audience_id: targetType === 'audience' ? targetId : target.data.audience_id,
      page_slug: target.data.page_slug || null,
      template_id: targetType === 'template' ? targetId : target.data.template_id || null,
      template_revision: targetType === 'template' ? target.data.revision : target.data.template_revision || null,
      field, source_text: sourceText, quote, start, end, body,
      status: 'active', revision: 1,
    }, now);
  });
}

export async function updateOutreachAnnotationStatus(db, input, { actor = null, now = new Date() } = {}) {
  const owner = outreachOwnerKey(actor);
  const id = identifier(input?.id);
  const status = choice(input?.status, ['active', 'resolved'], 'Feedback status');
  return mutate(db, owner, async (tx) => {
    const existing = await requireRecord(tx, owner, 'annotation', id);
    checkRevision(existing, input?.expected_revision);
    return save(tx, owner, 'annotation', id, {
      ...existing.data, status, revision: existing.data.revision + 1,
    }, now);
  });
}

export { mutate as outreachMutation };
