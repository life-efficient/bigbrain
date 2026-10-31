import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ExternalLink, Pause, Pencil, Play, Plus, RotateCcw, Search, Users, X } from 'lucide-react';
import { Select } from '../components/select.jsx';
import { outreachStyles } from './outreach-styles.js';

const API = '/api/overlays/outreach';
const STATUS_LABELS = { pending: 'Pending review', qualified: 'Qualified', rejected: 'Not a fit' };
const emptyAudience = { name: '', description: '', inclusion_criteria: '', exclusion_criteria: '', relevance: '', channel: 'linkedin', status: 'active' };

async function request(path = '', input) {
  const response = await fetch(`${API}${path}`, input === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || (response.status === 409
      ? 'This record changed elsewhere. Reload the latest version before saving.'
      : 'Unable to save changes. Please try again.'));
    error.status = response.status;
    throw error;
  }
  return body;
}

export function OutreachPanel({ onOpenPage }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('audiences');
  const [query, setQuery] = useState('');
  const [audienceFilter, setAudienceFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('pending');
  const [editor, setEditor] = useState(null);
  const [busy, setBusy] = useState('');
  const busyRef = useRef(false);
  const opener = useRef(null);
  const requestSequence = useRef(0);

  async function load() {
    const sequence = ++requestSequence.current;
    setLoading(true); setError('');
    try {
      const next = await request();
      if (sequence === requestSequence.current) setData(next);
    } catch (cause) { if (sequence === requestSequence.current) setError(cause.message); }
    finally { if (sequence === requestSequence.current) setLoading(false); }
  }
  useEffect(() => { load(); return () => { requestSequence.current += 1; }; }, []);

  function openEditor(value) {
    opener.current = document.activeElement;
    setEditor(value);
  }
  function closeEditor() { setEditor(null); }
  function refreshed(next) { requestSequence.current += 1; setData(next); setError(''); setLoading(false); }
  function saved(next) { refreshed(next); closeEditor(); }

  async function toggleAudience(audience) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(audience.id); setError('');
    try {
      const next = await request('/audiences/update', { id: audience.id, expected_revision: audience.revision, status: audience.status === 'paused' ? 'active' : 'paused' });
      requestSequence.current += 1; setData(next); setLoading(false);
    } catch (cause) { setError(cause.message); }
    finally { busyRef.current = false; setBusy(''); }
  }

  const audiences = data?.audiences || [];
  const prospects = data?.prospects || [];
  const filtered = useMemo(() => prospects.filter(prospect => (
    (audienceFilter === 'all' || prospect.audience_id === audienceFilter)
    && (statusFilter === 'all' || prospect.status === statusFilter)
    && `${prospect.person?.title || prospect.page_slug} ${prospect.fit_reason} ${prospect.audience_name}`.toLowerCase().includes(query.trim().toLowerCase())
  )), [prospects, audienceFilter, statusFilter, query]);
  const pending = prospects.filter(prospect => prospect.status === 'pending').length;
  const audienceOptions = audiences.map(audience => ({ value: audience.id, label: audience.name }));

  function tabKey(event, current) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'audiences' : event.key === 'End' ? 'queue' : current === 'audiences' ? 'queue' : 'audiences';
    setTab(next);
    document.getElementById(`outreach-tab-${next}`)?.focus();
  }

  return <section className="overlay-page outreach-page">
    <style>{outreachStyles}</style>
    <div className="outreach-heading"><h1>Outreach</h1>
      <button type="button" className="graph-button outreach-icon-button" title="Refresh outreach" aria-label="Refresh outreach" disabled={loading || Boolean(busy)} onClick={load}><RotateCcw size={16} /></button>
    </div>
    <div className="outreach-toolbar">
      <div className="outreach-tabs" role="tablist" aria-label="Outreach views">
        {[['audiences', 'Audiences'], ['queue', 'Review queue']].map(([key, label]) => <button key={key} id={`outreach-tab-${key}`} role="tab" type="button" aria-selected={tab === key} aria-controls={`outreach-panel-${key}`} tabIndex={tab === key ? 0 : -1} onKeyDown={event => tabKey(event, key)} onClick={() => setTab(key)}>{label}{key === 'queue' && data ? <span className="outreach-tab-count">{pending}</span> : null}</button>)}
      </div>
      <button type="button" className="graph-button primary" disabled={!data || Boolean(busy) || (tab === 'queue' && !audiences.some(audience => audience.status === 'active'))} onClick={() => openEditor(tab === 'audiences' ? { type: 'audience' } : { type: 'prospect' })}><Plus size={16} />{tab === 'audiences' ? 'New audience' : 'Add prospect'}</button>
    </div>
    {error ? <div className="outreach-error" role="alert"><span>{error}</span><button className="graph-button" type="button" onClick={load} disabled={loading}>Retry</button></div> : null}
    {tab === 'audiences' ? <div id="outreach-panel-audiences" role="tabpanel" aria-labelledby="outreach-tab-audiences" className="outreach-view">
      {loading && !data ? <LoadingCards /> : data ? <>
        <div className="outreach-section-meta"><span>{audiences.length} {audiences.length === 1 ? 'audience' : 'audiences'}</span><span>{audiences.filter(audience => audience.status === 'active').length} active</span></div>
        {audiences.length ? <div className="outreach-audiences">{audiences.map(audience => {
          const matches = prospects.filter(prospect => prospect.audience_id === audience.id);
          const awaiting = matches.filter(prospect => prospect.status === 'pending').length;
          return <details className="outreach-audience" key={audience.id}>
            <summary className="outreach-audience-summary">
              <span className="outreach-audience-copy"><span className="outreach-audience-name">{audience.name}</span><span className="outreach-description">{audience.description}</span></span>
              <span className="outreach-audience-count">{matches.length} {matches.length === 1 ? 'prospect' : 'prospects'}</span>
            </summary>
            <div className="outreach-audience-details">
            <div className="outreach-card-heading"><span className={`outreach-status ${audience.status}`}>{audience.status === 'paused' ? 'Paused' : 'Active'}</span><span className="meta">LinkedIn</span></div>
            <dl className="outreach-criteria">{audience.inclusion_criteria ? <><dt>Looking for</dt><dd>{audience.inclusion_criteria}</dd></> : null}{audience.exclusion_criteria ? <><dt>Exclude</dt><dd>{audience.exclusion_criteria}</dd></> : null}{audience.relevance ? <><dt>Reason to connect</dt><dd>{audience.relevance}</dd></> : null}</dl>
            <div className="outreach-card-footer"><button type="button" className="outreach-text-button" onClick={() => { setAudienceFilter(audience.id); setStatusFilter('all'); setQuery(''); setTab('queue'); }}>{matches.length} prospects <span>· {awaiting} to review</span></button>
              <div className="outreach-card-actions"><button type="button" className="graph-button outreach-icon-button" title="Edit audience" aria-label={`Edit ${audience.name}`} disabled={Boolean(busy)} onClick={() => openEditor({ type: 'audience', record: audience })}><Pencil size={15} /></button>
                <button type="button" className="graph-button outreach-icon-button" title={audience.status === 'paused' ? 'Resume audience' : 'Pause audience'} aria-label={`${audience.status === 'paused' ? 'Resume' : 'Pause'} ${audience.name}`} disabled={Boolean(busy)} onClick={() => toggleAudience(audience)}>{audience.status === 'paused' ? <Play size={15} /> : <Pause size={15} />}</button></div>
            </div>
            </div>
          </details>;
        })}</div> : <EmptyState title="Define your first audience" description="Describe the people you want to connect with and what makes them a good fit." action={<button type="button" className="graph-button" onClick={() => openEditor({ type: 'audience' })}><Plus size={16} />New audience</button>} />}
      </> : null}
    </div> : <div id="outreach-panel-queue" role="tabpanel" aria-labelledby="outreach-tab-queue" className="outreach-view">
      <div className="outreach-filters"><div className="outreach-search"><Search size={15} /><input type="search" aria-label="Search prospects" placeholder="Search prospects" value={query} onChange={event => setQuery(event.target.value)} /></div>
        <Select aria-label="Filter by audience" value={audienceFilter} onValueChange={setAudienceFilter} options={[{ value: 'all', label: 'All audiences' }, ...audienceOptions]} />
        <Select aria-label="Filter by review status" value={statusFilter} onValueChange={setStatusFilter} options={[{ value: 'pending', label: 'Pending review' }, { value: 'qualified', label: 'Qualified' }, { value: 'rejected', label: 'Not a fit' }, { value: 'all', label: 'All statuses' }]} />
      </div>
      {loading && !data ? <LoadingCards /> : data ? <>
        <div className="outreach-section-meta"><span>{filtered.length} {filtered.length === 1 ? 'prospect' : 'prospects'}</span>{loading ? <span>Refreshing…</span> : null}</div>
        {filtered.length ? <div className="outreach-prospects">{filtered.map(prospect => <article key={prospect.id} className="outreach-prospect">
          <div className="outreach-prospect-main"><div className="outreach-card-heading"><span className="meta">{prospect.audience_name || 'Audience unavailable'}</span><span className={`outreach-status ${prospect.status}`}>{STATUS_LABELS[prospect.status] || prospect.status}</span></div>
            <h2>{prospect.person ? <button type="button" className="outreach-person-link" onClick={() => onOpenPage?.(prospect.page_slug)}>{prospect.person.title || prospect.page_slug}</button> : <span>Person unavailable</span>}</h2>
            <p className="outreach-fit">{prospect.fit_reason}</p>
            {prospect.review_note ? <p className="outreach-review-note"><span>Review note</span>{prospect.review_note}</p> : null}
            <div className="outreach-prospect-meta">{safeUrl(prospect.source_url) ? <a href={safeUrl(prospect.source_url)} target="_blank" rel="noopener noreferrer">View source <ExternalLink size={12} /></a> : null}<span>Added {formatDate(prospect.discovered_at || prospect.created_at)}</span></div>
          </div>
          <div className="outreach-review-actions">{prospect.status === 'pending' ? <><button type="button" className="graph-button primary" disabled={Boolean(busy) || !prospect.person} onClick={() => openEditor({ type: 'review', record: prospect, status: 'qualified' })}><Check size={15} />Qualify</button><button type="button" className="graph-button" disabled={Boolean(busy)} onClick={() => openEditor({ type: 'review', record: prospect, status: 'rejected' })}><X size={15} />Not a fit</button></> : <button type="button" className="graph-button" disabled={Boolean(busy)} onClick={() => openEditor({ type: 'review', record: prospect, status: 'pending' })}><RotateCcw size={15} />Review again</button>}</div>
        </article>)}</div> : <EmptyState title={prospects.length ? 'No prospects match these filters' : 'Your review queue is clear'} description={prospects.length ? 'Try another audience or review status.' : 'Add a person to an audience with evidence of why they fit.'} action={prospects.length ? <button type="button" className="graph-button" onClick={() => { setQuery(''); setAudienceFilter('all'); setStatusFilter('all'); }}>Clear filters</button> : null} />}
      </> : null}
    </div>}
    {editor?.type === 'audience' ? <AudienceEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'prospect' ? <ProspectEditor audiences={audiences.filter(audience => audience.status === 'active')} initialAudience={audienceFilter === 'all' ? '' : audienceFilter} onClose={closeEditor} onSaved={saved} opener={opener} /> : null}
    {editor?.type === 'review' ? <ReviewEditor record={editor.record} status={editor.status} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
  </section>;
}

function AudienceEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [values, setValues] = useState(() => ({ ...emptyAudience, ...record }));
  const [revision, setRevision] = useState(record?.revision);
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest('audiences', record.id, latest => { setValues({ ...emptyAudience, ...latest }); setRevision(latest.revision); }, onReloaded);
  const change = (key, value) => setValues(current => ({ ...current, [key]: value }));
  return <Editor title={record ? 'Edit audience' : 'New audience'} description="Define who belongs in this audience and why you want to connect." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form onSubmit={event => { event.preventDefault(); const { name, description, inclusion_criteria, exclusion_criteria, relevance, channel, status } = values; submit(record ? '/audiences/update' : '/audiences', { name, description, inclusion_criteria, exclusion_criteria, relevance, channel, status, ...(record ? { id: record.id, expected_revision: revision } : {}) }); }} className="outreach-editor-form">
      <Field label="Audience name"><input required maxLength={160} value={values.name} disabled={saving} onChange={event => change('name', event.target.value)} /></Field>
      <Field label="Description"><textarea required rows={2} maxLength={5000} value={values.description} disabled={saving} onChange={event => change('description', event.target.value)} /></Field>
      <Field label="Looking for"><textarea rows={3} maxLength={8000} placeholder="Roles, locations, industries and other qualifying criteria" value={values.inclusion_criteria} disabled={saving} onChange={event => change('inclusion_criteria', event.target.value)} /></Field>
      <Field label="Exclude"><textarea rows={2} maxLength={8000} placeholder="People or organizations outside this audience" value={values.exclusion_criteria} disabled={saving} onChange={event => change('exclusion_criteria', event.target.value)} /></Field>
      <Field label="Reason to connect"><textarea rows={2} maxLength={8000} placeholder="Relevant interests, opportunities or useful knowledge to share" value={values.relevance} disabled={saving} onChange={event => change('relevance', event.target.value)} /></Field>
      <div className="outreach-form-row"><Field label="Status"><Select aria-label="Audience status" value={values.status} disabled={saving} onValueChange={value => change('status', value)} options={[{ value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }]} /></Field><div className="outreach-channel"><span>Channel</span><strong>LinkedIn</strong></div></div>
      <EditorFooter error={error} saving={saving} conflict={conflict} onReload={record ? reload : undefined} notice={notice} label={record ? 'Save changes' : 'Create audience'} />
    </form>
  </Editor>;
}

function ProspectEditor({ audiences, initialAudience, onClose, onSaved, opener }) {
  const [audience, setAudience] = useState(audiences.find(item => item.id === initialAudience)?.id || audiences[0]?.id || '');
  const [person, setPerson] = useState(null);
  const [people, setPeople] = useState([]);
  const [peopleState, setPeopleState] = useState('loading');
  const [peopleError, setPeopleError] = useState('');
  const [search, setSearch] = useState('');
  const [reason, setReason] = useState('');
  const [source, setSource] = useState('');
  const { saving, error, submit, savingRef } = useSubmit(onSaved);
  async function loadPeople() {
    setPeopleState('loading'); setPeopleError('');
    try { const next = await request('/people'); setPeople(next.people || []); setPeopleState('ready'); }
    catch (cause) { setPeopleState('error'); setPeopleError(cause.message); }
  }
  useEffect(() => { loadPeople(); }, []);
  const matches = people.filter(item => `${item.title} ${item.summary || ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  return <Editor title="Add prospect" description="Choose a person and record the evidence that makes them a fit." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); if (person) submit('/prospects', { audience_id: audience, page_slug: person.slug, fit_reason: reason, source_url: source }); }}>
      <Field label="Audience"><Select aria-label="Prospect audience" disabled={saving} value={audience} onValueChange={setAudience} options={audiences.map(item => ({ value: item.id, label: `${item.name}${item.status === 'paused' ? ' (paused)' : ''}` }))} /></Field>
      <div className="outreach-field"><span>Person</span>{person ? <div className="outreach-selected-person"><strong>{person.title}</strong><button type="button" className="graph-button" disabled={saving} onClick={() => setPerson(null)}>Change</button></div> : <>
        <input type="search" aria-label="Search people" placeholder="Search people in your Brain" value={search} disabled={saving} onChange={event => setSearch(event.target.value)} />
        <div className="outreach-person-results" aria-label="People" aria-busy={peopleState === 'loading'}>{peopleState === 'loading' ? <p className="meta">Loading people…</p> : peopleState === 'error' ? <div role="alert"><p>{peopleError}</p><button className="graph-button" type="button" onClick={loadPeople}>Retry</button></div> : matches.length ? <>{matches.slice(0, 40).map(item => <button type="button" key={item.slug} disabled={saving} onClick={() => setPerson(item)}><strong>{item.title}</strong>{item.summary ? <span>{item.summary}</span> : null}</button>)}{matches.length > 40 ? <p className="meta">Keep typing to narrow {matches.length} people.</p> : null}</> : <p className="meta">{people.length ? 'No matching people.' : 'No people are available yet. Add a person to your Brain first.'}</p>}</div>
      </>}</div>
      <Field label="Why they fit"><textarea required rows={3} maxLength={8000} disabled={saving} value={reason} onChange={event => setReason(event.target.value)} /></Field>
      <Field label="Source link"><input required type="url" maxLength={2000} placeholder="https://" disabled={saving} value={source} onChange={event => setSource(event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} disabled={!person || !audience} label="Add to review queue" />
    </form>
  </Editor>;
}

function ReviewEditor({ record, status, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(record);
  const [note, setNote] = useState(record.review_note || '');
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest('prospects', record.id, latest => { setCurrent(latest); setNote(latest.review_note || ''); }, onReloaded);
  const label = status === 'qualified' ? 'Qualify prospect' : status === 'rejected' ? 'Mark as not a fit' : 'Return to review';
  return <Editor title={label} description={current.person?.title || current.page_slug} saving={saving} savingRef={savingRef} onClose={onClose} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit('/prospects/review', { id: current.id, expected_revision: current.revision, status, review_note: note }); }}>
      <p className="outreach-fit">{current.fit_reason}</p>
      <p className="meta">Current status: {STATUS_LABELS[current.status] || current.status}</p>
      <Field label="Review note (optional)"><textarea rows={3} maxLength={8000} value={note} disabled={saving} onChange={event => setNote(event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} conflict={conflict} onReload={reload} notice={notice} disabled={status === 'qualified' && !current.person} label={label} />
    </form>
  </Editor>;
}

function useSubmit(onSaved) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const savingRef = useRef(false);
  async function submit(path, values) {
    if (savingRef.current || conflict) return;
    savingRef.current = true; setSaving(true); setError(''); setNotice('');
    try { onSaved(await request(path, values)); }
    catch (cause) { setError(cause.message); setConflict(cause.status === 409 && values.expected_revision !== undefined); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function reloadLatest(collection, id, apply, onReloaded) {
    if (savingRef.current) return;
    savingRef.current = true; setSaving(true); setError(''); setNotice('');
    try {
      const next = await request();
      const latest = next[collection]?.find(item => item.id === id);
      if (!latest) throw new Error('This record is no longer available. Close the editor and refresh.');
      apply(latest);
      onReloaded?.(next);
      setConflict(false);
      setNotice('Latest saved version loaded. Review it before saving.');
    } catch (cause) { setError(cause.message); }
    finally { savingRef.current = false; setSaving(false); }
  }
  return { saving, error, submit, savingRef, conflict, reloadLatest, notice };
}

function Editor({ title, description, saving, savingRef, onClose, opener, children }) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !savingRef.current) onClose(); }}>
    <Dialog.Portal container={document.querySelector('.page-shell') || document.body}>
      <Dialog.Overlay className="outreach-modal-backdrop" />
      <Dialog.Content className="outreach-modal" onPointerDownOutside={event => event.preventDefault()} onEscapeKeyDown={event => { if (savingRef.current) event.preventDefault(); }} onCloseAutoFocus={event => { event.preventDefault(); requestAnimationFrame(() => { const target = opener.current?.isConnected ? opener.current : document.querySelector('.outreach-tabs [aria-selected="true"]'); target?.focus(); }); }}>
        <div className="outreach-modal-head"><Dialog.Title>{title}</Dialog.Title><Dialog.Close className="graph-button outreach-icon-button" disabled={saving} aria-label="Close dialog"><X size={18} /></Dialog.Close></div>
        <Dialog.Description className="outreach-modal-description">{description}</Dialog.Description>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
function EditorFooter({ saving, error, disabled, label, conflict = false, onReload, notice }) {
  return <>{error ? <p className="outreach-inline-error" role="alert">{error}</p> : null}
    {conflict && onReload ? <div className="outreach-conflict"><p>Your draft is kept. Reloading replaces it with the latest saved version.</p><button type="button" className="graph-button" disabled={saving} onClick={onReload}><RotateCcw size={14} />Reload latest</button></div> : null}
    {notice ? <p className="meta" role="status">{notice}</p> : null}
    <div className="outreach-modal-footer"><Dialog.Close asChild><button type="button" className="graph-button" disabled={saving}>Cancel</button></Dialog.Close><button type="submit" className="graph-button primary" disabled={saving || disabled || conflict}>{saving ? 'Saving…' : label}</button></div></>;
}

function Field({ label, children }) { return <label className="outreach-field"><span>{label}</span>{children}</label>; }
function EmptyState({ title, description, action }) { return <div className="outreach-empty"><Users size={24} aria-hidden="true" /><h2>{title}</h2><p>{description}</p>{action}</div>; }
function LoadingCards() { return <div className="outreach-loading" role="status" aria-label="Loading outreach"><div /><div /><div /></div>; }
function safeUrl(value) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; } }
function formatDate(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'date unavailable' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
