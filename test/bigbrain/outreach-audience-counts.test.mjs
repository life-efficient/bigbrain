import test from 'node:test';
import assert from 'node:assert/strict';
import { audienceCounts } from '../../src/dashboard-client/overlays/outreach-audience-counts.js';

test('organization-only audience exposes staged research before people exist', () => {
  const candidates = Array.from({ length: 25 }, (_, i) => ({ id: String(i), audience_id: 'buyers', kind: 'organizations', status: 'pending' }));
  assert.deepEqual(audienceCounts({ candidates }, 'buyers'), {
    organizations: { total: 25, pending: 25 }, people: { total: 0, pending: 0 },
  });
  assert.deepEqual(audienceCounts({ candidates }, 'other'), {
    organizations: { total: 0, pending: 0 }, people: { total: 0, pending: 0 },
  });
});

test('counts linked entities once and preserves separate pending and approved stages', () => {
  const data = {
    prospects: [{ page_slug: 'people/a', audience_id: 'family', status: 'pending' }],
    organizations: [
      { page_slug: 'organizations/a', status: 'qualified', people: [{ page_slug: 'people/a' }] },
      { page_slug: 'organizations/b', status: 'pending', people: [] },
      { page_slug: 'organizations/unrelated', status: 'pending', people: [] },
    ],
    candidates: [
      { id: 'a', kind: 'organizations', audience_id: 'family', status: 'linked', page_slug: 'organizations/a' },
      { id: 'b', kind: 'organizations', audience_id: 'family', status: 'linked', page_slug: 'organizations/b' },
      { id: 'c', kind: 'organizations', audience_id: 'family', status: 'approved' },
      { id: 'd', kind: 'organizations', audience_id: 'family', status: 'pending' },
      { id: 'e', kind: 'organizations', audience_id: 'family', status: 'rejected' },
      { id: 'person-linked', kind: 'people', audience_id: 'family', status: 'linked', page_slug: 'people/a' },
      { id: 'person-pending', kind: 'people', audience_id: 'family', status: 'pending' },
      { id: 'person-rejected', kind: 'people', audience_id: 'family', status: 'rejected' },
    ],
  };
  assert.deepEqual(audienceCounts(data, 'family'), {
    organizations: { total: 5, pending: 2 }, people: { total: 2, pending: 2 },
  });
});
