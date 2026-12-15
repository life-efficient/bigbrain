import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

export const digest = data => createHash('sha256').update(data).digest('hex');
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function validateBlindSplit(known, blind) {
  const queries = new Set();
  const slugs = new Set();
  const groups = new Set();
  function record(row, check) {
    const query = normalize(row.query);
    const group = normalize(row.group_id || row.metadata?.group_id || '');
    const targets = [row.expected_slug, ...row.relevant_slugs, ...row.acceptable_slugs,
      ...row.supporting_slugs, ...row.required_source_groups.flat()].filter(Boolean).map(normalize);
    if (check && (!group || !query || !targets.length)) throw Error('Missing blind group, target or query');
    if (check && (queries.has(query) || groups.has(group) || targets.some(s => slugs.has(s)))) {
      throw Error('Blind split overlaps by group, source or normalized query');
    }
    queries.add(query);
    if (group) groups.add(group);
    targets.forEach(s => slugs.add(s));
  }
  known.forEach(row => record(row, false));
  blind.forEach(row => record(row, true));
}

export async function claimBlindRun(path, hash, metadata) {
  await writeFile(path, JSON.stringify({ ...metadata, hash, started: new Date().toISOString() }) + '\n',
    { flag: 'wx', mode: 0o600 });
}
