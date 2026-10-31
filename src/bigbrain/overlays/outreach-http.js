import { getPagesBySlugs, listPages } from '../db.js';
import {
  buildOutreachPayload,
  createOutreachAudience,
  updateOutreachAudience,
  addOutreachProspect,
  reviewOutreachProspect,
  createOutreachTemplate,
  updateOutreachTemplate,
  sampleOutreachMessage,
  recordOutreachSent,
  reviewOutreachResponse,
  cancelOutreachMessage,
  createOutreachAnnotation,
  updateOutreachAnnotationStatus,
} from './outreach.js';

const mutations = {
  '/audiences': createOutreachAudience,
  '/audiences/update': updateOutreachAudience,
  '/prospects': addOutreachProspect,
  '/prospects/review': reviewOutreachProspect,
  '/templates': createOutreachTemplate,
  '/templates/update': updateOutreachTemplate,
  '/messages/sample': sampleOutreachMessage,
  '/messages/sent': recordOutreachSent,
  '/messages/review': reviewOutreachResponse,
  '/messages/cancel': cancelOutreachMessage,
  '/annotations': createOutreachAnnotation,
  '/annotations/status': updateOutreachAnnotationStatus,
};

export async function handleOutreachRequest(config, db, req, url, { actor = null, readJsonRequest } = {}) {
  const route = url.pathname.slice('/api/overlays/outreach'.length);
  if (route === '' || route === '/people') {
    if (req.method !== 'GET') throw httpError(405, 'Outreach reads require GET.');
    if (route === '/people') {
      const candidates = await listPages(db, { type: 'people' });
      const people = [];
      for (let offset = 0; offset < candidates.length; offset += 500) {
        people.push(...await getPagesBySlugs(db, candidates.slice(offset, offset + 500).map((page) => page.slug)));
      }
      return { people: people.filter((page) => page.page_kind === 'canonical' && page.slug.startsWith('people/') && !page.slug.includes('/.raw/'))
        .sort((a, b) => a.title.localeCompare(b.title))
        .map(({ slug, title, summary }) => ({ slug, title, summary })) };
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
