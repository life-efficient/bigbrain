import { isActiveOutreachAudience, matchesOutreachSegments, normalizeOutreachSegments, outreachSegmentsSchema, validateOutreachSegmentValues } from './outreach-segments.js';
import { createHash } from 'node:crypto';
import { getOverlayRecord, listOverlayRecords, upsertOverlayRecord } from '../overlay-store.js';
import * as outreach from './outreach.js';
import { createOutreachCandidate, resolveAndEnrollOutreachCandidate, setOutreachCandidateSegments, updateOutreachCandidateDraft, updateOutreachCandidateSummary } from './outreach-candidates.js';
import { getOutreachContext } from './outreach-context.js';

const str = description => ({ type: 'string', description });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const revision = { type: 'integer', minimum: 1, description: 'Exact current record revision from the last read.' };
const page = str('Canonical Brain page slug, no .md.');
const id = str('Stable record identifier. Reuse creation IDs when retrying.');
const channel = { type: 'string', enum: ['linkedin', 'x', 'email'] };
const status = { type: 'string', enum: ['pending', 'qualified', 'rejected'] };
const audienceFields = { segments: outreachSegmentsSchema, name: str('Audience name'), description: str('Target description'), inclusion_criteria: str('Required location and role criteria'), exclusion_criteria: str('Exclusions'), relevance: str('Reason to connect'), channel: { type: 'string', enum: ['linkedin'] }, status: { type: 'string', enum: ['priority', 'active', 'paused', 'archived'] }, starred: { type: 'boolean' }, target_organization_slugs: { type: 'array', items: page, maxItems: 100, description: 'Canonical target companies. Nonempty means discover people directly at these organizations.' } };
const listFields = { audience_id: id, status: str('Optional exact persisted review/delivery status'), page_slug: page, limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }, cursor: { type: 'integer', minimum: 0, default: 0, description: 'Offset returned as next_cursor; follow until null.' } };
const segmentListFields = { ...listFields, segment_filters: outreachSegmentsSchema };
const segmentableLists = new Set(['candidates', 'organizations', 'people', 'prospects', 'messages']);
const operations = [];
function read(action, description, schema, run) { operations.push({ action, description, schema, run, read: true }); }
function write(action, description, schema, run) { operations.push({ action, description, schema, run }); }
read('get', 'Read authenticated Brain Outreach configuration, schema and queue counts. Use paginated list and ready/due tools for records. Does not run discovery, send or check external conversations.', object({}), async (config, db, args, options) => {
  const p = await outreach.buildOutreachPayload(config, db, options);
  return { brain: p.brain, overlay: p.overlay, entity_schema: p.entity_schema, candidate_schema: p.candidate_schema, summary: p.summary, counts: Object.fromEntries(['audiences', 'candidates', 'organizations', 'people', 'prospects', 'templates', 'messages', 'annotations'].map(key => [key, p[key]?.length || 0])) };
});
for (const key of ['audiences', 'candidates', 'organizations', 'people', 'prospects', 'templates', 'messages', 'annotations']) {
  read(`${key}/list`, `List owner-scoped Outreach ${key} with filters and pagination. Canonical people and organization facts are hydrated from Brain pages; state is in the overlay. Follow next_cursor for full coverage.`, object({ ...(segmentableLists.has(key) ? segmentListFields : listFields), ...(key === 'candidates' ? { kind: { type: 'string', enum: ['people', 'organizations'] } } : {}), ...(key === 'messages' ? { channel, approval_status: { type: 'string', enum: ['pending', 'approved'] }, response_status: { type: 'string', enum: ['unchecked', 'replied', 'no_reply'] } } : {}) }), async (config, db, args, options) => {
    const p = await outreach.buildOutreachPayload(config, db, options);
    let rows = p[key] || [];
    if (key === 'people') rows = rows.map(row => ({ ...row, audience_reviews: p.prospects.filter(prospect => prospect.page_slug === row.page_slug && (!args.audience_id || prospect.audience_id === args.audience_id)).map(({ person, ...review }) => review) }));
    if (args.audience_id) rows = rows.filter(row => audienceMatches(p, key, row, args.audience_id));
    for (const field of ['status', 'kind', 'page_slug', 'channel', 'approval_status', 'response_status']) if (args[field] !== undefined) rows = rows.filter(row => key === 'people' && field === 'status' ? row.audience_reviews.some(review => review.status === args.status) : (row[field] ?? (field === 'approval_status' ? 'pending' : undefined)) === args[field]);
    return paginate(key, filterSegments(p, key, rows, args), args);
  });
}
read('organizations/ready', 'Fetch approved organization candidates and qualified canonical organizations for people research. A page-less row includes candidate_id, candidate_revision, fit evidence and current matches. Reuse a verified canonical match or file the approved organization through the owning Brain, then link the candidate before recording completed discovery.', object(segmentListFields), async (config, db, args, options) => {
  const p = await outreach.buildOutreachPayload(config, db, options);
  const active = p.audiences.filter(a => isActiveOutreachAudience(a) && (!args.audience_id || a.id === args.audience_id));
  const activeById = new Map(active.map(audience => [audience.id, audience]));
  const markers = await discoveryMarkers(db, options.actor);
  const filters = normalizeOutreachSegments(args.segment_filters);
  const canonical = p.organizations.flatMap(org => {
    if (org.status !== 'qualified' || !org.page) return [];
    return active.filter(audience => audienceMatches(p, 'organizations', org, audience.id))
      .filter(audience => !markers.some(marker => marker.page_slug === org.page_slug && marker.audience_id === audience.id))
      .map(audience => {
        const memberships = org.audience_memberships.filter(row => row.audience_id === audience.id);
        const matchingMembership = memberships.find(row => matchesOutreachSegments(row.segment_values, filters));
        return { ...org, ...matchingMembership, audience_memberships: memberships, audience_id: audience.id, audience_name: audience.name, discovery_revision: 0 };
      });
  });
  const unfiled = p.candidates.filter(candidate => candidate.kind === 'organizations' && candidate.status === 'approved' && !candidate.page_slug && activeById.has(candidate.audience_id)).map(candidate => ({
    id: candidate.id,
    candidate_id: candidate.id,
    candidate_revision: candidate.revision,
    name: candidate.name,
    location: candidate.location,
    fit_reason: candidate.fit_reason,
    summary: candidate.summary,
    source_url: candidate.source_url,
    matches: candidate.matches,
    segment_values: candidate.segment_values,
    audience_id: candidate.audience_id,
    audience_name: activeById.get(candidate.audience_id).name,
    status: 'qualified',
    page_slug: null,
    page: null,
    people: [],
    discovery_revision: 0,
  }));
  const rows = [...filterSegments(p, 'organizations', canonical, args), ...filterSegments(p, 'candidates', unfiled, args)]
    .filter(row => (!args.page_slug || row.page_slug === args.page_slug) && (!args.status || row.status === args.status));
  return paginate('organizations', rows, args);
});
write('organizations/record_discovery', 'Record completed people-research scope for a qualified organization and audience. Stores checked_at and evidence notes so organizations/ready can continue incrementally. Do not mark incomplete or blocked research complete; report gaps instead.', object({ page_slug: page, audience_id: id, expected_revision: { type: 'integer', minimum: 0, description: '0 for first completion; exact marker revision for later updates.' }, checked_at: str('Actual ISO research completion timestamp'), notes: str('Completed search scope, sources, people found and remaining gaps') }, ['page_slug', 'audience_id', 'expected_revision', 'checked_at', 'notes']), async (db, args, options) => {
  const ownerKey = outreach.outreachOwnerKey(options.actor);
  const scopeKey = createHash('sha256').update(`${args.audience_id}\n${args.page_slug}`).digest('hex');
  const key = { ownerKey, overlayId: 'outreach', recordType: 'organization_discovery', scopeKey };
  const checkedAt = date(args.checked_at);
  if (Date.parse(checkedAt) > Date.now()) throw new Error('Research completion cannot be in the future.');
  if (typeof args.notes !== 'string' || !args.notes.trim() || args.notes.length > 8000) throw new Error('Provide completed research evidence notes.');
  return outreach.outreachMutation(db, ownerKey, async tx => {
    const p = await outreach.buildOutreachPayload({}, tx, options);
    if (!p.organizations.some(org => org.page_slug === args.page_slug && org.status === 'qualified') || !p.audiences.some(a => a.id === args.audience_id && isActiveOutreachAudience(a))) throw new Error('Choose a qualified organization and active audience.');
    const current = await getOverlayRecord(tx, key);
    if (!Number.isSafeInteger(args.expected_revision) || args.expected_revision !== (current?.data.revision || 0)) throw new Error('Research marker changed. Read its current revision before updating.');
    if (current && checkedAt < current.data.checked_at) throw new Error('Research completion cannot move backward.');
    const row = await upsertOverlayRecord(tx, { ...key, now: new Date(), data: { page_slug: args.page_slug, audience_id: args.audience_id, checked_at: checkedAt, notes: args.notes.trim(), revision: (current?.data.revision || 0) + 1 } });
    return { id: row.scope_key, ...row.data };
  });
});
read('organizations/discovery_history', 'List owner-scoped organization people-research completion markers and their revisions. Use to read exact state before changes; markers do not prove every possible contact was found.', object(listFields), async (config, db, args, options) => {
  const rows = (await discoveryMarkers(db, options.actor)).filter(row => (!args.audience_id || row.audience_id === args.audience_id) && (!args.page_slug || row.page_slug === args.page_slug));
  return paginate('discoveries', rows, args);
});
read('people/ready', 'Fetch pending or qualified person/audience prospects needing a draft. Excludes paused and archived audiences, unavailable canonical people and prior non-cancelled outreach on the chosen channel. Inspect Brain context before drafting.', object({ ...segmentListFields, channel }), async (config, db, args, options) => {
  const p = await outreach.buildOutreachPayload(config, db, options);
  const rows = p.prospects.filter(prospect => {
    const a = p.audiences.find(a => a.id === prospect.audience_id);
    const selectedChannel = args.channel || a?.channel || 'linkedin';
    return ['pending', 'qualified'].includes(prospect.status) && (!args.status || prospect.status === args.status) && prospect.person && a && isActiveOutreachAudience(a) && (!args.audience_id || a.id === args.audience_id) && (!args.page_slug || prospect.page_slug === args.page_slug) && !p.messages.some(m => m.page_slug === prospect.page_slug && m.channel === selectedChannel && m.status !== 'cancelled');
  });
  return paginate('prospects', filterSegments(p, 'prospects', rows, args), args);
});
read('messages/ready', 'Fetch exact approved drafts ready for an explicitly authorized send. Requires qualified person, available canonical page, a found personal route on the selected channel and an active or priority audience. Returns delivery_contact for destination verification. An approved draft is not itself authorization to transmit. Never performs a send.', object({ ...segmentListFields, channel }), async (config, db, args, options) => {
  const p = await outreach.buildOutreachPayload(config, db, options);
  const rows = p.messages.filter(m => m.status === 'draft' && m.approval_status === 'approved' && m.approved_message === m.message && m.person && p.prospects.some(p => p.id === m.prospect_id && p.status === 'qualified') && p.audiences.some(a => a.id === m.audience_id && isActiveOutreachAudience(a)) && (!args.audience_id || m.audience_id === args.audience_id) && (!args.channel || m.channel === args.channel) && (!args.page_slug || m.page_slug === args.page_slug));
  const contactable = rows.map(message => ({ ...message, delivery_contact: message.person.contact_channels?.find(contact => contact.channel === message.channel) })).filter(message => message.delivery_contact);
  return paginate('messages', filterSegments(p, 'messages', contactable, args), args);
});
read('messages/due', 'Fetch sent messages due for a response check at a fixed as_of. Uses persisted exponential-backoff next_check_at; legacy sends without it fall back to last_checked_at or sent_at. Excludes confirmed replies and includes paused and archived audiences. Read the actual conversation before recording an outcome.', object({ ...segmentListFields, as_of: str('ISO cutoff; returned as_of must be reused for every page of this batch.') }), async (config, db, args, options) => {
  const asOf = args.as_of ? date(args.as_of) : new Date().toISOString();
  const p = await outreach.buildOutreachPayload(config, db, options);
  const rows = p.messages.filter(m => m.status === 'sent' && m.response_status !== 'replied' && (!args.audience_id || m.audience_id === args.audience_id) && (!args.page_slug || m.page_slug === args.page_slug)).map(m => ({ ...m, due_at: m.next_check_at || m.last_checked_at || m.sent_at })).filter(m => m.due_at && Date.parse(m.due_at) <= Date.parse(asOf)).sort((a, b) => a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id));
  return { ...paginate('messages', filterSegments(p, 'messages', rows, args), args), as_of: asOf };
});
read('context', 'Read cited canonical and linked relationship evidence, timelines and owner-local previous outreach for a person or organization. Page existence or a matching name does not establish familiarity; external conversations remain unchecked.', object({ page_slug: page, limit: { type: 'integer', minimum: 1, maximum: 50 } }, ['page_slug']), (config, db, args, options) => getOutreachContext(db, { ...args, actor: options.actor }));

write('audiences/create', 'Create an audience; supplied target_organization_slugs directs people discovery at specific companies. Stable creation ID makes retries safe.', object({ id, ...audienceFields }, ['name', 'description']), outreach.createOutreachAudience);
write('audiences/update', 'Update an audience using its exact current revision; preserve paused/priority state and supported specific organization targets.', object({ id, expected_revision: revision, ...audienceFields }, ['id', 'expected_revision']), outreach.updateOutreachAudience);
const candidateSummary = { ...str('Concise, sourced one-line description of the candidate. Empty string clears it.'), maxLength: 280 };
const contacts = { type: 'array', maxItems: 30, items: object({ channel, value: str('Published personal contact URL or email') }, ['channel', 'value']) };
write('candidates/create', 'Stage sourced person or organization research without creating a canonical page. Existing match suggestions must be explicitly resolved before new-page approval.', object({ id, kind: { type: 'string', enum: ['people', 'organizations'] }, name: str('Candidate name'), audience_id: id, role: str('Current role'), organization_name: str('Unverified organization hint'), location: str('Supported professional location'), source_url: str('HTTP evidence source'), fit_reason: str('Sourced audience fit'), summary: candidateSummary, contact_channels: contacts, segment_values: outreachSegmentsSchema }, ['kind', 'name', 'audience_id', 'source_url', 'fit_reason']), createOutreachCandidate);
const assignmentSchema = object({ id, expected_revision: revision, segment_values: outreachSegmentsSchema }, ['id', 'expected_revision', 'segment_values']);
write('candidates/segments', 'Replace the candidate’s subsegment assignments with configured audience values.', assignmentSchema, setOutreachCandidateSegments);
write('prospects/segments', 'Replace the prospect’s subsegment assignments with configured audience values.', assignmentSchema, outreach.setOutreachProspectSegments);
write('candidates/update_summary', 'Set the one-line candidate description. Preserves fit evidence, source and review status.', object({ id, expected_revision: revision, summary: candidateSummary }, ['id', 'expected_revision', 'summary']), updateOutreachCandidateSummary);
write('candidates/update_draft', 'Save personalized proposed text and channel on an unapproved or approved person candidate before canonical filing. Does not create a page, approve, qualify or send; after filing copy into a canonical message draft and approve exact saved text separately.', object({ id, expected_revision: revision, message: str('Exact proposed personal message'), channel }, ['id', 'expected_revision', 'message', 'channel']), updateOutreachCandidateDraft);
write('candidates/resolve', 'Approve or reject an organization candidate with no canonical page required. An approved organization is ready for people research. Resolve any suggested identity match before filing. Link the verified canonical organization to qualify it without a second approval. Person candidates retain their separate identity and prospect review.', object({ id, expected_revision: revision, decision: { type: 'string', enum: ['approve', 'link', 'approve_new', 'reject'] }, page_slug: page, resolution_note: str('Optional for an organization; required identity resolution evidence for a person'), match_dismissal_note: str('Why suggested name matches are different identities') }, ['id', 'expected_revision', 'decision']), resolveAndEnrollOutreachCandidate);
write('entities/enroll', 'Enroll an existing canonical person or organization page into Outreach; creates no page and no qualification.', object({ page_slug: page }, ['page_slug']), outreach.enrollOutreachEntity);
write('entities/review', 'Record an enrolled organization’s qualification and notes with revision protection.', object({ page_slug: page, expected_revision: revision, status, review_note: str('Evidence and review notes') }, ['page_slug', 'expected_revision', 'status']), outreach.reviewOutreachEntity);
write('affiliations/upsert', 'Record a sourced person/organization affiliation. Preserve evidence and history; company hints alone do not establish affiliation.', object({ person_slug: page, organization_slug: page, role: str('Verified role'), source_url: str('HTTP evidence'), status: { type: 'string', enum: ['active', 'ended'] }, expected_revision: revision }, ['person_slug', 'organization_slug', 'role', 'source_url']), outreach.setOutreachAffiliation);
write('prospects/add', 'Add an existing person to an audience with fit evidence. Leaves person pending qualification and enrolls the canonical page.', object({ audience_id: id, page_slug: page, fit_reason: str('Sourced fit evidence'), source_url: str('HTTP evidence'), segment_values: outreachSegmentsSchema }, ['audience_id', 'page_slug', 'fit_reason', 'source_url']), outreach.addOutreachProspect);
write('prospects/review', 'Record person/audience qualification and review notes. Inspect canonical relationship context first.', object({ id, expected_revision: revision, status, review_note: str('Review note') }, ['id', 'expected_revision', 'status']), outreach.reviewOutreachProspect);
const templateFields = { audience_id: id, name: str('Template name'), body: str('Exact template message'), channel, status: { type: 'string', enum: ['active', 'paused'] } };
write('templates/create', 'Create an audience/channel message template. Multiple active variants can be sampled and evaluated.', object({ id, ...templateFields }, ['audience_id', 'name', 'body', 'channel']), outreach.createOutreachTemplate);
write('templates/update', 'Update template text/status with current revision. Existing message snapshots remain unchanged.', object({ id, expected_revision: revision, ...templateFields }, ['id', 'expected_revision']), outreach.updateOutreachTemplate);
write('messages/sample', 'Sample one active audience/channel template for a pending or qualified prospect using a stable draft ID. Stores preparation context; never sends.', object({ id, prospect_id: id, channel }, ['id', 'prospect_id', 'channel']), outreach.sampleOutreachMessage);
write('messages/update_draft', 'Save the exact personalized message on an unsent draft. Invalidates earlier approval; preserves original template attribution and updates internal Brain context. Never use sent records as draft storage.', object({ id, expected_revision: revision, message: str('Exact personalized draft text') }, ['id', 'expected_revision', 'message']), (db, args, options) => outreach.updateOutreachDraft(db, args, options));
write('messages/approve', 'Approve the exact saved draft and context snapshot after review. This records approval only; it does not transmit a message.', object({ id, expected_revision: revision }, ['id', 'expected_revision']), outreach.approveOutreachMessage);
write('messages/record_sent', 'Record an externally verified send with exact delivered text, recipient, time and evidence. Does not perform transmission. Never resend to repair a logging error.', object({ id, expected_revision: revision, message: str('Exact delivered body'), recipient_url: str('Personal recipient profile URL or email'), thread_url: str('Actual conversation URL'), sent_at: str('Actual ISO send timestamp'), send_evidence: str('Verified delivery evidence') }, ['id', 'expected_revision', 'message', 'recipient_url', 'sent_at', 'send_evidence']), outreach.recordOutreachSent);
write('messages/review_response', 'Record a verified response check. replied/no_reply/unavailable preserve evidence; unavailable is never no_reply. Updates persisted next_check_at exponential backoff and related person response summary; a confirmed reply stops checking.', object({ id, expected_revision: revision, outcome: { type: 'string', enum: ['replied', 'no_reply', 'unavailable'] }, checked_at: str('Actual ISO check timestamp'), response_at: str('Actual ISO response timestamp, replied only'), response_text: str('Exact response text, replied only'), evidence_url: str('Correct conversation evidence URL'), notes: str('Check findings or access error') }, ['id', 'expected_revision', 'outcome', 'checked_at', 'evidence_url']), outreach.reviewOutreachResponse);
write('messages/cancel', 'Cancel an unsent draft, preserving prior history. Cannot cancel a sent message.', object({ id, expected_revision: revision }, ['id', 'expected_revision']), outreach.cancelOutreachMessage);
write('annotations/create', 'Persist anchored writing feedback against an exact field/source snapshot for future drafts. Selection and revision are validated.', object({ id, target_type: { type: 'string', enum: ['audience', 'prospect', 'template', 'message'] }, target_id: id, expected_revision: revision, field: str('Selected field'), source_text: str('Exact complete source field'), quote: str('Exact selected text'), start: { type: 'integer', minimum: 0 }, end: { type: 'integer', minimum: 1 }, body: str('Writing feedback') }, ['target_type', 'target_id', 'expected_revision', 'field', 'source_text', 'quote', 'start', 'end', 'body']), outreach.createOutreachAnnotation);
write('annotations/update_status', 'Resolve or reopen existing feedback with revision protection.', object({ id, expected_revision: revision, status: { type: 'string', enum: ['active', 'resolved'] } }, ['id', 'expected_revision', 'status']), outreach.updateOutreachAnnotationStatus);

const toolName = action => `overlays/outreach/${action}`;
const aliases = op => [toolName(op.action), toolName(op.action).replaceAll('/', '_')];
const byName = new Map(operations.flatMap(op => aliases(op).map(name => [name, op])));
export const outreachMcpPolicies = Object.fromEntries(operations.flatMap(op => aliases(op).map(name => [name, { layer: op.read ? 'read' : 'create', scopes: op.read ? ['brain:read'] : ['brain:create', 'brain:write'] }])));
export const outreachMcpMutationNames = operations.filter(op => !op.read).flatMap(aliases);
export const isOutreachMcpTool = name => byName.has(name);
export function outreachMcpToolDefinitions() { return operations.flatMap(op => aliases(op).map(name => ({ name, description: name.includes('/') ? op.description : `Alias for ${toolName(op.action)}. ${op.description}`, inputSchema: op.schema, annotations: { readOnlyHint: !!op.read, destructiveHint: false, openWorldHint: false } }))); }
export async function executeOutreachMcpTool(name, config, db, args, options, toolJson) {
  const op = byName.get(name);
  if (!op) throw new Error('Unknown Outreach tool.');
  for (const field of op.schema.required) if (args[field] === undefined) throw new Error(`${field} is required.`);
  const unknown = Object.keys(args).find(key => !(key in op.schema.properties));
  if (unknown) throw new Error(`Unknown argument: ${unknown}.`);
  const value = op.read ? await op.run(config, db, args, options) : await op.run(db, args, options);
  return toolJson(value);
}
function paginate(key, rows, args) {
  const limit = args.limit ?? 25, cursor = args.cursor ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Use limit 1-100 and a nonnegative cursor.');
  return { [key]: rows.slice(cursor, cursor + limit), total: rows.length, next_cursor: cursor + limit < rows.length ? cursor + limit : null };
}
function audienceMatches(payload, key, row, audienceId) {
  if (key === 'audiences') return row.id === audienceId;
  if (row.audience_id) return row.audience_id === audienceId;
  if (key === 'people') return payload.prospects.some(p => p.page_slug === row.page_slug && p.audience_id === audienceId);
  if (key === 'organizations') return row.audience_memberships?.some(membership => membership.audience_id === audienceId) || payload.audiences.some(a => a.id === audienceId && a.target_organization_slugs?.includes(row.page_slug)) || row.people?.some(person => payload.prospects.some(p => p.page_slug === person.page_slug && p.audience_id === audienceId));
  return false;
}
function filterSegments(payload, key, rows, args) {
  const filters = normalizeOutreachSegments(args.segment_filters);
  if (!Object.keys(filters).length) return rows;
  if (!args.audience_id) throw new Error('Choose an audience when filtering subsegments.');
  const audience = payload.audiences.find(row => row.id === args.audience_id);
  if (!audience) throw new Error('Audience not found.');
  validateOutreachSegmentValues(filters, audience.segments);
  const matches = row => row.audience_id === audience.id && matchesOutreachSegments(row.segment_values, filters);
  if (key === 'candidates' || key === 'prospects') return rows.filter(matches);
  const prospects = payload.prospects.filter(matches);
  const people = new Set(prospects.map(row => row.page_slug));
  if (key === 'people') return rows.filter(row => people.has(row.page_slug));
  if (key === 'messages') {
    const ids = new Set(prospects.map(row => row.id));
    return rows.filter(row => ids.has(row.prospect_id));
  }
  const organizations = new Set(payload.candidates.filter(row => row.kind === 'organizations' && row.status === 'linked' && matches(row)).map(row => row.page_slug));
  return rows.filter(row => (!row.audience_id || row.audience_id === audience.id) && (organizations.has(row.page_slug) || row.people?.some(person => people.has(person.page_slug))));
}
function date(value) { const parsed = new Date(value); if (typeof value !== 'string' || !Number.isFinite(parsed.getTime())) throw new Error('Use a valid ISO as_of timestamp.'); return parsed.toISOString(); }

async function discoveryMarkers(db, actor) {
  const rows = [], ownerKey = outreach.outreachOwnerKey(actor);
  for (let cursor = 0; ; cursor += 500) {
    const batch = await listOverlayRecords(db, { ownerKey, overlayId: 'outreach', recordType: 'organization_discovery', limit: 500, cursor });
    rows.push(...batch.map(row => ({ id: row.scope_key, ...row.data })));
    if (batch.length < 500) return rows.sort((a, b) => a.id.localeCompare(b.id));
  }
}
