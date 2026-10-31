import { listPages } from '../db.js';
import {
  buildOutreachPayload,
  createOutreachAudience,
  updateOutreachAudience,
  addOutreachProspect,
  reviewOutreachProspect,
} from './outreach.js';

const mutations = {
  '/audiences': createOutreachAudience,
  '/audiences/update': updateOutreachAudience,
  '/prospects': addOutreachProspect,
  '/prospects/review': reviewOutreachProspect,
};

export async function handleOutreachRequest(config, db, req, url, { actor = null, readJsonRequest } = {}) {
  const route = url.pathname.slice('/api/overlays/outreach'.length);
  if (route === '' || route === '/people') {
    if (req.method !== 'GET') throw httpError(405, 'Outreach reads require GET.');
    if (route === '/people') {
      const people = await listPages(db, { type: 'people' });
      return { people: people.filter((page) => page.page_kind !== 'attachment' && !page.slug.includes('/.raw/'))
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
