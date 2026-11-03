import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Link, Pencil, X } from 'lucide-react';
import { SegmentAssignmentEditor, SegmentSummary, matchesSegments } from './outreach-segments.jsx';
import { Field, request } from './outreach-controls.jsx';

const candidateStyles = `
.outreach-staged { display:grid; gap:10px; flex-shrink:0; }
.outreach-staged-list { display:grid; gap:8px; max-height:32vh; overflow:auto; }
.outreach-candidate-card { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 16px; border:1px solid var(--line); border-radius:10px; background:var(--card); }
.outreach-candidate-card > div { min-width:0; }
.outreach-candidate-card > .outreach-status { flex-shrink:0; }
.outreach-candidate-card p { margin:5px 0 0; }
.outreach-candidate-detail { display:grid; gap:16px; }
.outreach-candidate-detail h3,.outreach-context h3 { margin:0; font-size:13px; }
.outreach-candidate-match { display:grid; gap:6px; padding:12px; border:1px solid var(--line); border-radius:8px; }
.outreach-context { min-width:0; display:grid; gap:10px; border-top:1px solid var(--line); padding-top:14px; }
.outreach-context-source { min-width:0; overflow-wrap:anywhere; display:grid; gap:5px; }
.outreach-context-source p { margin:0; font-size:12px; white-space:pre-wrap; }
`;
const statusLabel = value => ({ pending: 'Needs review', approved: 'Approved · awaiting page', rejected: 'Rejected', linked: 'Linked to Brain' }[value] || value);

export function StagedCandidates({ type, data, audienceFilter, segmentFilters, showArchived, onUpdated, onOpenPage, onOpenSidecar, sidecarPreview, sidecarContainer }) {
  const isOrganization = type === 'organizations';
  const [segmentEditor, setSegmentEditor] = useState(null);
  const segmentOpener = useRef(null);
  const [note, setNote] = useState('');
  const [dismissal, setDismissal] = useState('');
  const [pageSlug, setPageSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const opener = useRef(null);
  const [error, setError] = useState('');
  const selectedId = sidecarPreview?.kind === 'outreach-candidate' ? sidecarPreview.candidateId : null;
  const candidate = (data?.candidates || []).find(item => item.id === selectedId && item.kind === type);
  const audiences = data?.audiences || [];
  const candidateAudience = audiences.find(audience => audience.id === candidate?.audience_id);
  const organizationApprovalBlocked = isOrganization && !['active', 'priority'].includes(candidateAudience?.status);
  const exactMatch = isOrganization && candidate?.matches?.some(match => match.reasons?.includes('contact'));
  const needsMatchConfirmation = isOrganization && candidate?.status === 'approved' && Boolean(candidate.matches?.length) && !exactMatch;
  const canApprove = candidate?.status === 'pending' || needsMatchConfirmation;
  const candidates = (data?.candidates || []).filter(item => item.kind === type
    && !['linked', 'rejected'].includes(item.status)
    && (audienceFilter === 'all' ? showArchived || audiences.find(audience => audience.id === item.audience_id)?.status !== 'archived' : item.audience_id === audienceFilter)
    && matchesSegments(item.segment_values, segmentFilters));
  useEffect(() => { setNote(''); setDismissal(''); setPageSlug(''); setError(''); if (selectedId) document.querySelector('.sidecar-close-button')?.focus(); }, [selectedId]);
  async function resolve(decision, slug) {
    if (saving.current || !candidate || (!isOrganization && !note.trim())) return;
    saving.current = true; setBusy(true); setError('');
    try {
      onUpdated(await request('/candidates/resolve', { id: candidate.id, expected_revision: candidate.revision, decision, ...(note.trim() ? { resolution_note: note } : {}), ...(slug ? { page_slug: slug } : {}), ...(dismissal.trim() ? { match_dismissal_note: dismissal } : {}) }));
    } catch (cause) { setError(cause.message); }
    finally { saving.current = false; setBusy(false); }
  }
  function open(candidate, event) {
    opener.current = event.currentTarget;
    onOpenSidecar({ status: 'overlay', kind: 'outreach-candidate', candidateId: candidate.id, title: candidate.name });
  }
  return <><style>{candidateStyles}</style>
    {!isOrganization && candidates.length ? <section className="outreach-staged" aria-label="Staged discoveries">
      <div className="outreach-card-heading"><span className="meta">{candidates.length} staged discoveries</span></div>
      {candidates.length ? <div className="outreach-staged-list">{candidates.map(item => {
        const identity = [item.role, item.organization_name, item.location].map(value => value?.trim()).filter(Boolean).join(' · ');
        const summary = item.summary?.replace(/\s+/g, ' ').trim() || identity || item.fit_reason?.replace(/\s+/g, ' ').trim();
        return <article className="outreach-candidate-card" key={item.id}>
          <div><button type="button" className="outreach-person-link" onClick={event => open(item, event)}>{item.name}</button>{summary ? <p className="meta outreach-card-summary" title={summary}>{summary}</p> : null}</div>
          <span className="outreach-status">{statusLabel(item.status)}</span>
        </article>;
      })}</div> : null}
    </section> : null}
    {segmentEditor ? <SegmentAssignmentEditor collection="candidates" record={segmentEditor} segments={audiences.find(audience => audience.id === segmentEditor.audience_id)?.segments || {}} onClose={() => setSegmentEditor(null)} onSaved={next => { onUpdated(next); setSegmentEditor(null); }} onReloaded={onUpdated} opener={segmentOpener} /> : null}
    {candidate && sidecarContainer ? createPortal(<div className="outreach-candidate-detail">
      <div className="outreach-card-heading"><span className="outreach-status">{statusLabel(candidate.status)}</span>{Object.keys(candidateAudience?.segments || {}).length ? <button className="graph-button" type="button" onClick={event => { segmentOpener.current = event.currentTarget; setSegmentEditor(candidate); }}><Pencil size={13} />Edit subsegments</button> : null}</div>
      <SegmentSummary values={candidate.segment_values} />
      <p className="outreach-description">{[candidate.role, candidate.organization_name, candidate.location].filter(Boolean).join(' · ')}</p>
      <p className="outreach-fit">{candidate.fit_reason}</p>{candidate.draft_message ? <section><h3>Proposed message · {candidate.draft_channel}</h3><p className="outreach-exact-message">{candidate.draft_message}</p><p className="meta">Proposed text for review. Identity approval does not approve or send this message.</p></section> : null}
      {candidate.source_url ? <a className="outreach-text-button" href={candidate.source_url} target="_blank" rel="noopener noreferrer">Research source</a> : null}
      {!isOrganization && (candidate.contact_channels?.length ? <div className="outreach-contact-channels">{candidate.contact_channels.map(contact => <a key={contact.url || contact.value} href={contact.url || contact.value} target="_blank" rel="noopener noreferrer">{contact.label || contact.channel}</a>)}</div> : <p className="meta">Personal contact route needs research.</p>)}
      {!isOrganization || candidate.matches?.length ? <h3>Possible Brain matches</h3> : null}
      {candidate.matches?.length ? candidate.matches.map(match => <div className="outreach-candidate-match" key={match.page_slug}><button type="button" className="outreach-person-link" onClick={() => onOpenPage?.(match.page_slug)}>{match.title}</button><span className="meta">{match.reasons?.join(' · ')}</span>{match.summary ? <p className="outreach-description">{match.summary}</p> : null}<BrainContext page_slug={match.page_slug} onOpenPage={onOpenPage} />{!isOrganization || ['pending', 'approved'].includes(candidate.status) ? <button type="button" className="graph-button" disabled={busy || organizationApprovalBlocked || (!isOrganization && !note.trim())} onClick={() => resolve('link', match.page_slug)}><Link size={14} />{isOrganization ? 'Approve and link' : 'Link this page'}</button> : null}</div>) : !isOrganization ? <p className="meta">No suggested match. Review Brain identity and history before approving a new page.</p> : null}
      {candidate.status === 'rejected' && isOrganization ? null : candidate.status === 'linked' ? <button type="button" className="outreach-person-link" onClick={() => onOpenPage?.(candidate.page_slug)}>Open linked Brain page</button> : <>
        {!isOrganization || candidate.matches?.length ? <Field label={isOrganization ? 'Review note (optional)' : 'Review evidence and decision'}><textarea rows={3} required={!isOrganization} maxLength={8000} disabled={busy} value={note} onChange={event => setNote(event.target.value)} /></Field> : null}
        {organizationApprovalBlocked ? <p className="meta">Resume this audience to approve or link the organization.</p> : null}
        {candidate.matches?.length && (!isOrganization || (canApprove && !exactMatch)) ? <Field label="Why the suggested matches are different entities"><textarea rows={2} maxLength={8000} disabled={busy} value={dismissal} onChange={event => setDismissal(event.target.value)} /></Field> : null}
        {candidate.status === 'approved' ? <p className="meta">{isOrganization ? 'Approved. Link its Brain page when it’s ready.' : 'Approved for canonical filing. Create the sourced Brain page, then link its path here. Approval does not send outreach.'}</p> : null}
        {!isOrganization || candidate.status === 'approved' ? <Field label="Brain page"><input placeholder={`${type}/page-name`} value={pageSlug} disabled={busy} onChange={event => setPageSlug(event.target.value)} /></Field> : null}
        <div className="outreach-template-actions">{!isOrganization || candidate.status === 'approved' ? <button type="button" className="graph-button" disabled={busy || organizationApprovalBlocked || (!isOrganization && !note.trim()) || !pageSlug.trim()} onClick={() => resolve('link', pageSlug)}><Link size={14} />Link page</button> : null}
          {candidate.status === 'pending' ? <button type="button" className="graph-button" disabled={busy || (!isOrganization && !note.trim())} onClick={() => resolve('reject')}><X size={14} />Reject</button> : null}
          {canApprove && !exactMatch ? <button type="button" className="graph-button primary" disabled={busy || organizationApprovalBlocked || (!isOrganization && !note.trim()) || Boolean(candidate.matches?.length && !dismissal.trim())} onClick={() => resolve(isOrganization ? 'approve' : 'approve_new')}><Check size={14} />{needsMatchConfirmation ? 'Confirm distinct organization' : isOrganization ? 'Approve' : 'Approve new entity'}</button> : null}
        </div>
      </>}
      {error ? <p className="outreach-inline-error" role="alert">{error}</p> : null}
    </div>, sidecarContainer) : null}
  </>;
}

export function BrainContext({ page_slug, onOpenPage }) {
  const [context, setContext] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setContext(null); setError('');
    if (!page_slug) return;
    request(`/context?page_slug=${encodeURIComponent(page_slug)}`).then(next => { if (!cancelled) setContext(next); }).catch(cause => { if (!cancelled) setError(cause.message); });
    return () => { cancelled = true; };
  }, [page_slug]);
  if (!page_slug) return null;
  return <section className="outreach-context" aria-label="Brain relationship context"><style>{candidateStyles}</style><h3>Brain relationship context</h3>
    {error ? <p className="outreach-inline-error" role="alert">{error}</p> : !context ? <div className="outreach-loading" aria-label="Loading relationship context"><div /></div> : <ContextContent context={context} onOpenPage={onOpenPage} />}
  </section>;
}

function ContextContent({ context, onOpenPage }) {
  const sources = context.sources || context.evidence || [];
  const history = context.outreach?.messages || context.messages || context.outreach_messages || context.previous_messages || [];
  return <>
    <p className="meta">{context.relationship_classification === 'context_found' || context.classification === 'context_found' ? 'Related Brain context found. Review evidence before deciding how to contact them.' : 'Relationship not established. A Brain page alone does not mean prior contact.'}</p>
    {sources.map((source, index) => <article className="outreach-context-source" key={source.page_slug || source.slug || index}><button type="button" className="outreach-text-button" onClick={() => onOpenPage?.(source.page_slug || source.slug)}>{source.title || source.page_slug || source.slug || 'Source'}</button><p>{source.summary}</p><details className="outreach-review-history"><summary>Source evidence</summary><p>{source.excerpt || source.text || source.summary}</p>{source.timeline_excerpt ? <p>{source.timeline_excerpt}</p> : null}</details></article>)}
    {history.length ? <><h3>Previous outreach</h3>{history.map((message, index) => <div className="outreach-context-source" key={message.id || index}><span className="meta">{message.channel} · {message.status} · {message.sent_at || message.created_at}</span><p>{message.message || message.excerpt}</p></div>)}</> : <p className="meta">No prior outreach recorded here. Other channels may still need checking.</p>}
    {context.warnings?.map((warning, index) => <p className="meta" key={index}>{warning}</p>)}
    {context.as_of ? <span className="meta">Checked {new Date(context.as_of).toLocaleString()}</span> : null}
    {context.coverage ? <p className="meta">{typeof context.coverage === 'string' ? context.coverage : context.coverage.note || 'Context is bounded to linked Brain records and this Outreach owner.'}</p> : null}
  </>;
}
