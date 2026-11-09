// Match the audience-scoped directories without counting linked discoveries twice.
export function audienceCounts(data, audienceId) {
  const prospects = (data.prospects || []).filter(row => row.audience_id === audienceId);
  const candidates = (data.candidates || []).filter(row => row.audience_id === audienceId);
  const people = new Map(prospects.map(row => [row.page_slug, row.status || 'pending']));
  const organizations = new Map();
  for (const row of data.organizations || []) {
    if (candidates.some(candidate => candidate.kind === 'organizations' && candidate.status === 'linked' && candidate.page_slug === row.page_slug)
      || row.people?.some(person => people.has(person.page_slug))) {
      organizations.set(row.page_slug, row.status || 'pending');
    }
  }
  for (const candidate of candidates) {
    if (candidate.status === 'linked') continue;
    if (candidate.kind === 'organizations') organizations.set(`candidate:${candidate.id}`, candidate.status);
    // Rejected staged people are not shown in the people directory.
    else if (candidate.kind === 'people' && candidate.status !== 'rejected') people.set(`candidate:${candidate.id}`, candidate.status);
  }
  const count = rows => ({ total: rows.size, pending: [...rows.values()].filter(status => status === 'pending').length });
  return { organizations: count(organizations), people: count(people) };
}
