import { createHash, randomUUID } from 'node:crypto';

export const newPageId = () => 'page_' + randomUUID();

// Reading an existing Brain must not rewrite its Markdown. The first rename
// persists this fallback so a change of path cannot change identity.
export function pageIdentity(brainId, slug, frontmatter) {
  if (typeof frontmatter?.page_id === 'string' && frontmatter.page_id.trim()) return frontmatter.page_id;
  return 'page_' + createHash('sha256').update(JSON.stringify([brainId, slug])).digest('hex');
}
