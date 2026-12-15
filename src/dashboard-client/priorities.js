export function prioritizeTasks(sections = [], today) {
  return sections.flatMap(section => section.items || [])
    .filter(task => task.slug && !task.completed && !['archived', 'done'].includes(task.status))
    .map(task => {
      const overdue = task.due && task.due < today;
      const reason = overdue ? 'Overdue' : task.due === today ? 'Due today'
        : task.status === 'waiting' ? 'Waiting'
          : task.execution_mode === 'user' || task.execution_mode === 'interactive' ? 'Needs you'
            : task.readiness === 'underspecified' ? 'Needs detail' : 'Next up';
      return { ...task, reason };
    })
    .sort((left, right) => {
      const order = ['Overdue', 'Due today', 'Needs you', 'Waiting', 'Needs detail', 'Next up'];
      return order.indexOf(left.reason) - order.indexOf(right.reason)
        || String(left.priority || 'p3').localeCompare(right.priority || 'p3')
        || String(left.due || '9999').localeCompare(right.due || '9999')
        || left.slug.localeCompare(right.slug);
    });
}

export function reviewFindings(findings = []) {
  const rank = item => {
    if (['inbound_event_failed', 'inbound_event_quarantined'].includes(item.finding_type)) return 0;
    if (item.finding_type === 'git_status' && ['ahead', 'dirty', 'diverged'].includes(item.details?.sync_status)) return 1;
    if (item.severity === 'high') return 2;
    return 3;
  };
  const groups = new Map();
  for (const finding of findings) {
    if (rank(finding) >= 3) continue;
    const key = JSON.stringify([finding.finding_type, finding.page_slug, finding.details?.listener_id]);
    if (!groups.has(key)) groups.set(key, { ...finding, count: 0 });
    groups.get(key).count += 1;
  }
  return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}
