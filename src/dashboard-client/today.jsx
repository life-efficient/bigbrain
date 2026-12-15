import React, { useEffect, useState } from 'react';
import { prioritizeTasks, reviewFindings } from './priorities.js';

function localDate() {
  const now = new Date();
  return new Date(now.valueOf() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function ResourceStatus({ resource, label }) {
  if (resource.error) {
    return <div className="resource-error" role="alert">
      <span>{label} unavailable</span>
      <button type="button" onClick={resource.retry}>Try again</button>
    </div>;
  }
  return <div className="resource-skeleton" role="status" aria-label={`Loading ${label}`}><i /><i /><i /></div>;
}

function Section({ title, resource, action, children }) {
  return <section>
    <div className="today-section-heading"><h2>{title}</h2>{action}</div>
    {resource.loading || resource.error ? <ResourceStatus resource={resource} label={title} /> : children}
  </section>;
}

export function Today({ brainId, taskResource, healthResource, recentResource, onOpenPage, onView, onHealth, describeFinding }) {
  const [date, setDate] = useState(localDate);
  useEffect(() => {
    const timer = window.setInterval(() => setDate(localDate()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const visitKey = `bigbrain:today:${brainId}`;
  const [lastVisit] = useState(() => {
    try { return Number(window.localStorage.getItem(visitKey)) || 0; } catch { return 0; }
  });
  const recent = recentResource.data?.pages;
  useEffect(() => {
    if (!recent?.length) return;
    const latest = Math.max(...recent.map(page => Date.parse(page.updated_at) || 0));
    try { window.localStorage.setItem(visitKey, String(Math.max(latest, lastVisit))); } catch { /* Optional preference. */ }
  }, [recent, lastVisit, visitKey]);
  const tasks = prioritizeTasks(taskResource.data?.sections, date);
  const findings = reviewFindings(healthResource.data?.findings);
  const pages = (recent || []).filter(page => !lastVisit || Date.parse(page.updated_at) > lastVisit);
  return <div className="today list-page-card standalone-list-region">
    <header><h1>Today</h1><span>{new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</span></header>
    <Section title="Priorities" resource={taskResource} action={<button onClick={() => onView('tasks')}>All tasks →</button>}>
      {tasks.length ? tasks.slice(0, 6).map(task => (
        <button className="today-row" key={task.slug} onClick={() => onOpenPage(task.slug)}>
          <strong>{task.title || task.slug}</strong>
          <small data-urgent={task.reason === 'Overdue'}>{task.reason}{task.due && task.due !== date ? ` · ${task.due}` : ''}</small>
        </button>
      )) : <p>No open tasks.</p>}
    </Section>
    <Section title="Needs review" resource={healthResource} action={<button onClick={onHealth}>Health →</button>}>
      {findings.length ? findings.slice(0, 4).map((finding, index) => (
        <button className="today-row" key={index} onClick={() => finding.page_slug ? onOpenPage(finding.page_slug) : onHealth()}>
          <strong>{describeFinding(finding)}</strong>
          <small>{finding.page_slug || (finding.count > 1 ? `${finding.count} findings` : 'Review →')}</small>
        </button>
      )) : <p>No urgent warnings.</p>}
    </Section>
    <Section title={lastVisit ? 'Since your last visit' : 'Recent changes'} resource={recentResource} action={<button onClick={() => onView('recents')}>Stream →</button>}>
      {pages.length ? pages.slice(0, 6).map(page => (
        <button className="today-row" key={page.slug} onClick={() => onOpenPage(page.slug)}>
          <strong>{page.title || page.slug}</strong><small>{page.type} · {new Date(page.updated_at).toLocaleDateString()}</small>
        </button>
      )) : <p>No new changes.</p>}
    </Section>
  </div>;
}
