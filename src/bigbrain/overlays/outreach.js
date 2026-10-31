import { createHash, randomUUID } from 'node:crypto';

import { getPageRecord, getPagesBySlugs } from '../db.js';
import { normalizeCanonicalPageSlug } from '../page-links.js';
import { getOverlayRecord, listOverlayRecords, upsertOverlayRecord, withOverlayTransaction } from '../overlay-store.js';

export const OUTREACH_OVERLAY_ID = 'outreach';
const writes = new WeakMap();

export function outreachOwnerKey(actor = null) {
  return actor?.email ? `member:${String(actor.email).trim().toLowerCase()}` : 'local';
}

export async function buildOutreachPayload(config, db, { actor = null } = {}) {
  const owner = outreachOwnerKey(actor);
  const [audienceRecords, prospectRecords] = await Promise.all([
    listAll(db, owner, 'audience'), listAll(db, owner, 'prospect'),
  ]);
  const audiences = audienceRecords.map(response).sort((a, b) => a.name.localeCompare(b.name));
  const audienceMap = new Map(audiences.map((row) => [row.id, row]));
  const slugs = [...new Set(prospectRecords.map((record) => record.data.page_slug))];
  const pages = [];
  for (let offset = 0; offset < slugs.length; offset += 500) {
    pages.push(...await getPagesBySlugs(db, slugs.slice(offset, offset + 500)));
  }
  const pageMap = new Map(pages.filter(isPerson).map((page) => [page.slug, page]));
  const prospects = prospectRecords.map((record) => {
    const row = response(record);
    const person = pageMap.get(row.page_slug);
    return {
      ...row,
      audience_name: audienceMap.get(row.audience_id)?.name || '',
      person: person ? { slug: person.slug, title: person.title, summary: person.summary || '' } : null,
    };
  }).sort((a, b) => b.discovered_at.localeCompare(a.discovered_at) || a.id.localeCompare(b.id));
  return {
    overlay: { id: OUTREACH_OVERLAY_ID, name: 'Outreach', schema_version: 1 },
    brain: { brain_id: config.brainId, brain_name: config.brainName },
    audiences,
    prospects,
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
    if (existing) return response(existing);
    if (audience.data.status === 'paused') throw problem('Resume this audience before adding prospects.', 409);
    return save(tx, owner, 'prospect', id, {
      audience_id: audienceId,
      page_slug: pageSlug,
      fit_reason: fitReason,
      source_url: sourceUrl,
      discovered_at: discoveredAt,
      status: 'pending',
      review_note: '',
      reviewed_at: null,
      revision: 1,
    }, now);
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

function audienceFields(input) {
  return {
    name: text(input?.name, 'Audience name', { required: true, max: 160 }),
    description: text(input?.description, 'Description', { required: true }),
    inclusion_criteria: text(input?.inclusion_criteria, 'Inclusion criteria'),
    exclusion_criteria: text(input?.exclusion_criteria, 'Exclusion criteria'),
    relevance: text(input?.relevance, 'Reason to connect'),
    channel: choice(input?.channel ?? 'linkedin', ['linkedin'], 'Channel'),
    status: choice(input?.status ?? 'active', ['active', 'paused'], 'Audience status'),
  };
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
  if (!record) throw problem(`${type === 'audience' ? 'Audience' : 'Prospect'} not found.`, 404);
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
