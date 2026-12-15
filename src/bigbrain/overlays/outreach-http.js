import { createOutreachCandidate, resolveAndEnrollOutreachCandidate, setOutreachCandidateSegments, updateOutreachCandidateDraft, updateOutreachCandidateSummary } from './outreach-candidates.js';
import { getOutreachContext } from './outreach-context.js';
import { getPagesBySlugs, listPages } from '../db.js';
import {
  buildOutreachPayload,
  outreachAudienceMembers,
  outreachSummary,
  createOutreachAudience,
  updateOutreachAudience,
  addOutreachProspect,
  reviewOutreachProspect,
  setOutreachProspectSegments,
  createOutreachTemplate,
  updateOutreachTemplate,
  sampleOutreachMessage,
  approveOutreachMessage,
  updateOutreachDraft,
  recordOutreachSent,
  reviewOutreachResponse,
  cancelOutreachMessage,
  createOutreachAnnotation,
  updateOutreachAnnotationStatus,
  enrollOutreachEntity, reviewOutreachEntity, migrateOutreachEntities, setOutreachAffiliation,
} from './outreach.js';

const mutations = {
  '/candidates': createOutreachCandidate,
  '/candidates/segments': setOutreachCandidateSegments,
  '/candidates/update-draft': updateOutreachCandidateDraft,
  '/candidates/update_summary': updateOutreachCandidateSummary,
  '/candidates/resolve': resolveAndEnrollOutreachCandidate,
  '/entities/enroll': enrollOutreachEntity,
  '/entities/review': reviewOutreachEntity,
  '/entities/migrate': migrateOutreachEntities,
  '/affiliations': setOutreachAffiliation,
  '/audiences': createOutreachAudience,
  '/audiences/update': updateOutreachAudience,
  '/prospects': addOutreachProspect,
  '/prospects/segments': setOutreachProspectSegments,
  '/prospects/review': reviewOutreachProspect,
  '/templates': createOutreachTemplate,
  '/templates/update': updateOutreachTemplate,
  '/messages/sample': sampleOutreachMessage,
  '/messages/update': updateOutreachDraft,
  '/messages/approve': approveOutreachMessage,
  '/messages/sent': recordOutreachSent,
  '/messages/review': reviewOutreachResponse,
  '/messages/cancel': cancelOutreachMessage,
  '/annotations': createOutreachAnnotation,
  '/annotations/status': updateOutreachAnnotationStatus,
};

export async function handleOutreachRequest(config, db, req, url, { actor = null, readJsonRequest } = {}) {
  const route = url.pathname.slice('/api/overlays/outreach'.length);
  if (route === '/summary' || route === '/audience-members') {
    if (req.method !== 'GET') throw httpError(405, 'Outreach reads require GET.');
    if (route === '/summary') return outreachSummary(config, db, {actor});
    return outreachAudienceMembers(db, {
      actor, audienceId: url.searchParams.get('audience_id'),
      limit: Number(url.searchParams.get('limit') ?? 25), cursor: Number(url.searchParams.get('cursor') ?? 0),
    });
  }
  if (route === '/context') {
    if (req.method !== 'GET') throw httpError(405, 'Context reads require GET.');
    return getOutreachContext(db, { page_slug: url.searchParams.get('page_slug'), actor });
  }
  if (route === '' || route === '/people' || route === '/entities/candidates') {
    if (req.method !== 'GET') throw httpError(405, 'Outreach reads require GET.');
    if (route === '/people' || route === '/entities/candidates') {
      const type = route === '/people' ? 'people' : url.searchParams.get('type');
      if (!['people', 'organizations'].includes(type)) throw httpError(400, 'Choose people or organizations.');
      const candidates = await listPages(db, { type });
      const people = [];
      for (let offset = 0; offset < candidates.length; offset += 500) {
        people.push(...await getPagesBySlugs(db, candidates.slice(offset, offset + 500).map((page) => page.slug)));
      }
      const entries = people.filter((page) => page.page_kind === 'canonical' && page.slug.startsWith(`${type}/`) && !page.slug.includes('/.raw/'))
        .sort((a, b) => a.title.localeCompare(b.title))
        .map(({ slug, title, summary }) => ({ slug, title, summary }));
      return route === '/people' ? { people: entries } : { pages: entries };
    }
    return buildOutreachPayload(config, db, { actor });
  }
  const mutate = mutations[route];
  if (!mutate) throw httpError(404, 'Outreach action not found.');
  if (req.method !== 'POST') throw httpError(405, 'Outreach changes require POST.');
  let input;
  try { input = await readJsonRequest(req); }
  catch { throw httpError(400, 'Provide a valid JSON request within the size limit.'); }
  await mutate(db, input, { actor });
  return buildOutreachPayload(config, db, { actor });
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}
