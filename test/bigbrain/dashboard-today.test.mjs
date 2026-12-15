import test from 'node:test';
import assert from 'node:assert/strict';
import { prioritizeTasks, reviewFindings } from '../../src/dashboard-client/priorities.js';

test('Today puts overdue and due dates before interactive work and excludes closed tasks', () => {
  const tasks = [
    { slug: 'tasks/done', status: 'done', due: '2026-01-01' },
    { slug: 'tasks/review', execution_mode: 'interactive', priority: 'p0' },
    { slug: 'tasks/due', due: '2026-12-15' },
    { slug: 'tasks/late', due: '2026-12-10', priority: 'p2' },
    { slug: 'tasks/later', due: '2027-01-01' },
  ];
  assert.deepEqual(prioritizeTasks([{ items: tasks }], '2026-12-15').map(task => task.reason),
    ['Overdue', 'Due today', 'Needs you', 'Next up']);
});

test('Today groups repeated warnings without merging separate listeners or pages', () => {
  const issue = { finding_type: 'automation_template_mismatch', severity: 'high' };
  const listener = { finding_type: 'inbound_event_failed', details: { listener_id: 'feed' } };
  const backup = { finding_type: 'git_status', details: { sync_status: 'ahead' } };
  const findings = reviewFindings([issue, issue, listener, listener, backup,
    { ...listener, details: { listener_id: 'calendar' } }, { severity: 'low', finding_type: 'unknown' }]);
  assert.deepEqual(findings.map(item => [item.finding_type, item.count]),
    [['inbound_event_failed', 2], ['inbound_event_failed', 1], ['git_status', 1], ['automation_template_mismatch', 2]]);
});
