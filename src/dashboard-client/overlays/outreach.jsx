import { createPortal } from 'react-dom';
import React, { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, History, ListFilter, MessageSquare, Pencil, Plus, RotateCcw, Star, Users, X } from 'lucide-react';
import { IconButton } from '../components/icon-button.jsx';
import { Select } from '../components/select.jsx';
import { Editor, EditorFooter, Field, useSubmit, request, safeUrl, formatDate } from './outreach-controls.jsx';
import { AudienceTemplates, OutreachMessages, TemplateEditor, PrepareMessageEditor, SentMessageEditor, ResponseEditor, CancelDraftEditor, channelLabel } from './outreach-messages.jsx';
import { OutreachFeedbackProvider, AnnotatedText } from './outreach-feedback.jsx';
import { StagedCandidates } from './outreach-candidates.jsx';
import { OutreachDirectory, OutreachEnrollmentEditor, OutreachAffiliationEditor } from './outreach-entities.jsx';
import { SegmentAssignmentEditor, SegmentChoices, SegmentDefinitions, SegmentSummary, readSegmentRows, segmentRows } from './outreach-segments.jsx';
import { outreachStyles } from './outreach-styles.js';

const STATUS_LABELS = { pending: 'Pending review', qualified: 'Qualified', rejected: 'Not a fit' };
const OUTREACH_TABS = [['audiences', 'Audiences'], ['organizations', 'Organizations'], ['people', 'People'], ['messages', 'Messages']];
const AUDIENCE_STATUSES = [{ value: 'priority', label: 'Priority' }, { value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }, { value: 'archived', label: 'Archived' }];
const audienceIsActive = audience => ['active', 'priority'].includes(audience?.status);
const emptyAudience = { name: '', description: '', inclusion_criteria: '', exclusion_criteria: '', relevance: '', channel: 'linkedin', status: 'active' };

export function OutreachPanel({ onOpenPage, onOpenSidecar, sidecarPreview, sidecarContainer }) {
  const [data, setData] = useState(null);
  const [filterContainer, setFilterContainer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('audiences');
  const [audienceFilter, setAudienceFilter] = useState('all');
  const [segmentFilters, setSegmentFilters] = useState({});
  const [showArchived, setShowArchived] = useState(false);
  function selectAudienceFilter(value) {
    setAudienceFilter(value);
    setSegmentFilters({});
  }
  const [editor, setEditor] = useState(null);
  useEffect(() => { if ((sidecarPreview?.kind === 'outreach-candidate') || (sidecarPreview?.kind === 'outreach-entity' && sidecarPreview.entityType !== tab) || (sidecarPreview?.kind === 'outreach-message' && tab !== 'messages')) onOpenSidecar(null); }, [tab]);
  const selectedAudienceId = sidecarPreview?.kind === 'outreach-audience' ? sidecarPreview.audienceId : null;
  useEffect(() => { if (tab !== 'audiences' && selectedAudienceId) onOpenSidecar(null); }, [tab, selectedAudienceId]);
  const audienceOpener = useRef(null);
  useEffect(() => { if (selectedAudienceId) document.querySelector('.sidecar-close-button')?.focus(); else audienceOpener.current?.focus(); }, [selectedAudienceId]);
  function closeAudience() { onOpenSidecar(null); requestAnimationFrame(() => audienceOpener.current?.focus()); }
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

  async function setAudienceStatus(audience, status) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(audience.id); setError('');
    try {
      const next = await request('/audiences/update', { id: audience.id, expected_revision: audience.revision, status });
      requestSequence.current += 1; setData(next); setLoading(false);
    } catch (cause) { setError(cause.message); }
    finally { busyRef.current = false; setBusy(''); }
  }

  async function reviewProspect(prospect, status) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(prospect.id); setError('');
    try {
      refreshed(await request('/prospects/review', {
        id: prospect.id, expected_revision: prospect.revision, status,
        review_note: prospect.review_note || '',
      }));
    } catch (cause) { setError(cause.message); }
    finally { busyRef.current = false; setBusy(''); }
  }

  async function toggleStar(audience) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(audience.id); setError('');
    try {
      refreshed(await request('/audiences/update', { id: audience.id, expected_revision: audience.revision, starred: !audience.starred }));
    } catch (cause) { setError(cause.message); }
    finally { busyRef.current = false; setBusy(''); }
  }

  async function reviewOrganization(row, status) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(row.page_slug); setError('');
    try { refreshed(await request('/entities/review', { page_slug: row.page_slug, expected_revision: row.revision, status })); }
    catch (cause) { setError(cause.message); }
    finally { busyRef.current = false; setBusy(''); }
  }

  async function reviewOrganizationCandidate(candidate, decision, onMatches) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(candidate.id); setError('');
    try {
      refreshed(await request('/candidates/resolve', { id: candidate.id, expected_revision: candidate.revision, decision }));
    } catch (cause) {
      if (cause.status === 409 && decision === 'approve' && onMatches) {
        try {
          const next = await request();
          const latest = next.candidates?.find(item => item.id === candidate.id);
          if (latest?.status === 'pending' && latest.matches?.length) {
            refreshed(next);
            onMatches(latest);
            return;
          }
        } catch { /* Keep the original decision error. */ }
      }
      setError(cause.message);
    } finally { busyRef.current = false; setBusy(''); }
  }

  const audiences = data?.audiences || [];
  const visibleAudiences = audiences.filter(audience => showArchived || audience.status !== 'archived');
  const selectableAudiences = audiences.filter(audience => showArchived || audience.status !== 'archived' || audience.id === audienceFilter);
  const activeAudience = audiences.find(audience => audience.id === audienceFilter);
  const visibleSegmentFilters = Object.fromEntries(Object.entries(activeAudience?.segments || {}).map(([key, options]) =>
    [key, (segmentFilters[key] || []).filter(option => options.includes(option))]).filter(([, options]) => options.length));
  useEffect(() => {
    if (!showArchived && data?.audiences?.find(audience => audience.id === selectedAudienceId)?.status === 'archived') closeAudience();
  }, [data, selectedAudienceId, showArchived]);
  const prospects = data?.prospects || [];
  const archivedCount = audiences.filter(audience => audience.status === 'archived').length;
  const pending = prospects.filter(prospect => prospect.status === 'pending' && audienceIsActive(audiences.find(audience => audience.id === prospect.audience_id))).length;

  const renderProspectActions = prospect => (<div className="outreach-review-actions">
              {prospect.status === 'qualified' ? <><IconButton size="sm" title="Prepare message" aria-label={`Prepare message for ${prospect.person?.title || prospect.page_slug}`} disabled={Boolean(busy) || !prospect.person || !audienceIsActive(audiences.find(audience => audience.id === prospect.audience_id))} onClick={() => openEditor({ type: 'prepare', record: prospect })}><MessageSquare size={13} /></IconButton>{(data.messages || []).some(message => message.page_slug === prospect.page_slug) ? <IconButton size="sm" title="View contact history" aria-label={`View contact history for ${prospect.person?.title || prospect.page_slug}`} onClick={() => setTab('messages')}><History size={13} /></IconButton> : null}</> : null}
              {prospect.status === 'pending' ? <><IconButton size="sm" title="Qualify" aria-label={`Qualify ${prospect.person?.title || prospect.page_slug}`} disabled={Boolean(busy) || !prospect.person} onClick={() => reviewProspect(prospect, 'qualified')}><Check size={13} /></IconButton><IconButton size="sm" title="Not a fit" aria-label={`Disqualify ${prospect.person?.title || prospect.page_slug}`} disabled={Boolean(busy)} onClick={() => reviewProspect(prospect, 'rejected')}><X size={13} /></IconButton></> : <IconButton size="sm" title="Review again" aria-label={`Review ${prospect.person?.title || prospect.page_slug} again`} disabled={Boolean(busy)} onClick={() => reviewProspect(prospect, 'pending')}><RotateCcw size={13} /></IconButton>}
              {Object.keys(audiences.find(audience => audience.id === prospect.audience_id)?.segments || {}).length ? <IconButton size="sm" title="Edit subsegments" aria-label={`Edit subsegments for ${prospect.person?.title || prospect.page_slug}`} disabled={Boolean(busy)} onClick={() => openEditor({ type: 'segments', record: prospect })}><ListFilter size={13} /></IconButton> : null}
              <IconButton size="sm" title={prospect.review_note ? 'Edit note' : 'Add note'} aria-label={`${prospect.review_note ? 'Edit' : 'Add'} review note for ${prospect.person?.title || prospect.page_slug}`} disabled={Boolean(busy)} onClick={() => openEditor({ type: 'review', record: prospect })}><Pencil size={13} /></IconButton>
            </div>);

  const renderProspectReview = prospect => (<article key={prospect.id} className="outreach-prospect">
          <div className="outreach-prospect-main"><div className="outreach-card-heading"><span className="meta">{prospect.audience_name || 'Audience unavailable'}</span><span className={`outreach-status ${prospect.status}`}>{STATUS_LABELS[prospect.status] || prospect.status}</span></div>
            <div className="outreach-prospect-title">{renderProspectActions(prospect)}</div>
            <AnnotatedText type="prospect" record={prospect} field="fit_reason" text={prospect.fit_reason} label={`Fit: ${prospect.person?.title || prospect.page_slug}`} className="outreach-fit" />
            <SegmentSummary values={prospect.segment_values} />
            {prospect.review_note ? <p className="outreach-review-note"><span>Review note</span>{prospect.review_note}</p> : null}
            <div className="outreach-prospect-meta">{safeUrl(prospect.source_url) ? <a href={safeUrl(prospect.source_url)} target="_blank" rel="noopener noreferrer">View source <ExternalLink size={12} /></a> : null}<span>Added {formatDate(prospect.discovered_at || prospect.created_at)}</span></div>
          </div>

        </article>);

  function tabKey(event, current) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = OUTREACH_TABS.map(([key]) => key);
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : tabs[(tabs.indexOf(current) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    setTab(next);
    document.getElementById(`outreach-tab-${next}`)?.focus();
  }

  return <OutreachFeedbackProvider annotations={data?.annotations || []} records={data || {}} onUpdated={refreshed}><section className="overlay-page outreach-page">
    <style>{outreachStyles}</style>
    <div className="outreach-toolbar"><h1>Outreach</h1>
      <div className="outreach-tabs" role="tablist" aria-label="Outreach views">
        {OUTREACH_TABS.map(([key, label]) => <button key={key} id={`outreach-tab-${key}`} role="tab" type="button" aria-selected={tab === key} aria-controls={`outreach-panel-${key}`} tabIndex={tab === key ? 0 : -1} onKeyDown={event => tabKey(event, key)} onClick={() => setTab(key)}>{label}{key === 'people' && data ? <span className="outreach-tab-count">{pending}</span> : null}</button>)}
      </div>
      <div className="outreach-header-filters" ref={setFilterContainer} />
      {tab !== 'messages' ? <button type="button" className="graph-button primary" disabled={!data || Boolean(busy)} onClick={() => openEditor(tab === 'audiences' ? { type: 'audience' } : { type: 'enrollment', entityType: tab })}><Plus size={16} />{tab === 'audiences' ? 'New audience' : tab === 'people' ? 'Add person' : 'Add organization'}</button> : null}
    </div>
    {error ? <div className="outreach-error" role="alert"><span>{error}</span><button className="graph-button" type="button" onClick={load} disabled={loading}>Retry</button></div> : null}
    {tab === 'audiences' ? <div id="outreach-panel-audiences" role="tabpanel" aria-labelledby="outreach-tab-audiences" className="outreach-view">
      {loading && !data ? <LoadingCards /> : data ? <>
        <div className="outreach-section-meta"><span>{visibleAudiences.length} {visibleAudiences.length === 1 ? 'audience' : 'audiences'} · {audiences.filter(audienceIsActive).length} active</span>{archivedCount ? <label className="outreach-archive-toggle"><input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />Show archived ({archivedCount})</label> : null}</div>
        {visibleAudiences.length ? <div className="outreach-audience-browser"><div className="outreach-audiences">{visibleAudiences.map(audience => {
          const count = prospects.filter(prospect => prospect.audience_id === audience.id).length;
          return <article className={`outreach-audience outreach-audience-card ${selectedAudienceId === audience.id ? 'selected' : ''}`} key={audience.id}>
            <div className="outreach-audience-title-row"><button type="button" className="outreach-audience-open outreach-person-link" aria-expanded={selectedAudienceId === audience.id} aria-controls="outreach-audience-panel" onClick={event => { audienceOpener.current = event.currentTarget; onOpenSidecar({ status: 'overlay', kind: 'outreach-audience', audienceId: audience.id, title: audience.name }); }}>{audience.name}</button>
              <div className="outreach-audience-card-meta"><div className="outreach-audience-card-status"><Select className="outreach-audience-status-select" aria-label={`Status for ${audience.name}`} value={audience.status} disabled={Boolean(busy)} onValueChange={status => setAudienceStatus(audience, status)} options={AUDIENCE_STATUSES} /></div>
              <span className="outreach-audience-count">{count} {count === 1 ? 'prospect' : 'prospects'}</span>
              <IconButton size="sm" className="outreach-audience-star" aria-label={`${audience.starred ? 'Unstar' : 'Star'} ${audience.name}`} title={audience.starred ? 'Unstar audience' : 'Star audience'} aria-pressed={Boolean(audience.starred)} disabled={Boolean(busy)} onClick={() => toggleStar(audience)}><Star size={13} fill={audience.starred ? 'currentColor' : 'none'} /></IconButton></div>
            </div><p className="outreach-description">{audience.description}</p>
          </article>;
        })}</div>{(() => {
          const audience = audiences.find(item => item.id === selectedAudienceId);
          if (!audience || !sidecarContainer) return null;
          const matches = prospects.filter(prospect => prospect.audience_id === audience.id);
          const awaiting = matches.filter(prospect => prospect.status === 'pending').length;
          return createPortal(<div id="outreach-audience-panel" className="outreach-audience-panel" aria-label={`${audience.name} details`} onKeyDown={event => { if (event.key === 'Escape' && !editor) { event.stopPropagation(); closeAudience(); } }}>
            <p className="outreach-description">{audience.description}</p>
            <div className="outreach-audience-details">
            <div className="outreach-card-heading"><Select className="outreach-audience-status-select" aria-label="Audience status" value={audience.status} disabled={Boolean(busy)} onValueChange={status => setAudienceStatus(audience, status)} options={AUDIENCE_STATUSES} /><span className="meta">{[...new Set((data?.templates || []).filter(template => template.audience_id === audience.id).map(template => template.channel))].map(channelLabel).join(' · ') || channelLabel(audience.channel)}</span></div>
            <dl className="outreach-criteria">{audience.inclusion_criteria ? <><dt>Looking for</dt><dd><AnnotatedText type="audience" record={audience} field="inclusion_criteria" text={audience.inclusion_criteria} label={`Criteria: ${audience.name}`} className="outreach-fit" /></dd></> : null}{audience.exclusion_criteria ? <><dt>Exclude</dt><dd><AnnotatedText type="audience" record={audience} field="exclusion_criteria" text={audience.exclusion_criteria} label={`Exclusions: ${audience.name}`} className="outreach-fit" /></dd></> : null}{audience.relevance ? <><dt>Reason to connect</dt><dd><AnnotatedText type="audience" record={audience} field="relevance" text={audience.relevance} label={`Reason to connect: ${audience.name}`} className="outreach-fit" /></dd></> : null}</dl>
            <SegmentSummary values={audience.segments} />
            <AudienceTemplates audience={audience} templates={data?.templates || []} stats={data?.template_stats || []} onEdit={record => openEditor({ type: 'template', audience, record })} onCreate={() => openEditor({ type: 'template', audience })} onUpdated={refreshed} />
            <div className="outreach-card-footer"><button type="button" className="outreach-text-button" onClick={() => { selectAudienceFilter(audience.id); setTab('people'); onOpenSidecar(null); }}>{matches.length} prospects <span>· {awaiting} to review</span></button>
              <div className="outreach-card-actions"><IconButton size="sm" title="Edit audience" aria-label={`Edit ${audience.name}`} disabled={Boolean(busy)} onClick={() => openEditor({ type: 'audience', record: audience })}><Pencil size={13} /></IconButton>
</div>
            </div>
            </div>
          </div>, sidecarContainer);
        })()}</div> : <EmptyState title="Define your first audience" description="Describe the people you want to connect with and what makes them a good fit." action={<button type="button" className="graph-button" onClick={() => openEditor({ type: 'audience' })}><Plus size={16} />New audience</button>} />}
      </> : null}
    </div> : tab === 'people' || tab === 'organizations' ? <div id={`outreach-panel-${tab}`} role="tabpanel" aria-labelledby={`outreach-tab-${tab}`} className="outreach-view">
      {loading && !data ? <LoadingCards /> : data ? <>{Object.keys(activeAudience?.segments || {}).length ? <details className="outreach-segment-filters"><summary>Filter by subsegment{Object.keys(visibleSegmentFilters).length ? ` (${Object.keys(visibleSegmentFilters).length})` : ''}</summary><SegmentChoices label="Subsegment filters" segments={activeAudience.segments} selected={visibleSegmentFilters} onChange={setSegmentFilters} />{Object.keys(visibleSegmentFilters).length ? <button type="button" className="outreach-text-button" onClick={() => setSegmentFilters({})}>Clear subsegment filters</button> : null}</details> : null}<StagedCandidates type={tab} filterContainer={filterContainer} data={data} audienceFilter={audienceFilter} segmentFilters={visibleSegmentFilters} showArchived={showArchived} onUpdated={refreshed} onOpenPage={onOpenPage} onOpenSidecar={onOpenSidecar} sidecarPreview={sidecarPreview} sidecarContainer={sidecarContainer} /><OutreachDirectory onOpenSidecar={onOpenSidecar} sidecarPreview={sidecarPreview} sidecarContainer={sidecarContainer} renderProspectActions={renderProspectActions} filterContainer={filterContainer} key={tab} type={tab} data={data} onOpenPage={onOpenPage} busy={Boolean(busy)} audienceFilter={audienceFilter} onAudienceFilterChange={selectAudienceFilter} selectableAudiences={selectableAudiences} segmentFilters={visibleSegmentFilters} renderProspectReview={renderProspectReview} onReviewOrganization={reviewOrganization} onReviewOrganizationCandidate={reviewOrganizationCandidate} showArchived={showArchived} onAddProspect={() => openEditor({ type: 'prospect' })} onEditAffiliation={person => openEditor({ type: 'affiliation', person })} /></> : null}
    </div> : <div id="outreach-panel-messages" role="tabpanel" aria-labelledby="outreach-tab-messages" className="outreach-view">
      {loading && !data ? <LoadingCards /> : data ? <OutreachMessages onUpdated={refreshed} onOpenSidecar={onOpenSidecar} sidecarPreview={sidecarPreview} sidecarContainer={sidecarContainer} filterContainer={filterContainer} messages={data.messages || []} audiences={audiences} onOpenPage={onOpenPage} onRecordSent={record => openEditor({ type: 'sent', record })} onReview={record => openEditor({ type: 'response', record })} onCancel={record => openEditor({ type: 'cancel-draft', record })} /> : null}
    </div>}
    {editor?.type === 'enrollment' ? <OutreachEnrollmentEditor type={editor.entityType} onClose={closeEditor} onSaved={saved} opener={opener} /> : null}
    {editor?.type === 'affiliation' ? <OutreachAffiliationEditor person={editor.person} data={data} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'template' ? <TemplateEditor audience={editor.audience} audiences={visibleAudiences} templates={data?.templates || []} record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'prepare' ? <PrepareMessageEditor prospect={editor.record} templates={data?.templates || []} messages={data?.messages || []} onClose={closeEditor} onSaved={next => { saved(next); setTab('messages'); }} onActivity={() => { closeEditor(); setTab('messages'); }} opener={opener} /> : null}
    {editor?.type === 'sent' ? <SentMessageEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'response' ? <ResponseEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'cancel-draft' ? <CancelDraftEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'audience' ? <AudienceEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'prospect' ? <ProspectEditor audiences={audiences.filter(audienceIsActive)} initialAudience={audienceFilter === 'all' ? '' : audienceFilter} onClose={closeEditor} onSaved={saved} opener={opener} /> : null}
    {editor?.type === 'segments' ? <SegmentAssignmentEditor collection="prospects" record={editor.record} segments={audiences.find(audience => audience.id === editor.record.audience_id)?.segments || {}} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
    {editor?.type === 'review' ? <ReviewEditor record={editor.record} onClose={closeEditor} onSaved={saved} onReloaded={refreshed} opener={opener} /> : null}
  </section></OutreachFeedbackProvider>;
}

function AudienceEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [values, setValues] = useState(() => ({ ...emptyAudience, ...record }));
  const [revision, setRevision] = useState(record?.revision);
  const [dimensions, setDimensions] = useState(() => segmentRows(record?.segments));
  const parsed = readSegmentRows(dimensions);
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest('audiences', record.id, latest => { setValues({ ...emptyAudience, ...latest }); setRevision(latest.revision); setDimensions(segmentRows(latest.segments)); }, onReloaded);
  const change = (key, value) => setValues(current => ({ ...current, [key]: value }));
  return <Editor title={record ? 'Edit audience' : 'New audience'} description="Define who belongs in this audience and why you want to connect." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form onSubmit={event => { event.preventDefault(); if (parsed.error) return; const { name, description, inclusion_criteria, exclusion_criteria, relevance, channel, status } = values; submit(record ? '/audiences/update' : '/audiences', { name, description, inclusion_criteria, exclusion_criteria, relevance, channel, status, segments: parsed.segments, ...(record ? { id: record.id, expected_revision: revision } : {}) }); }} className="outreach-editor-form">
      <Field label="Audience name"><input required maxLength={160} value={values.name} disabled={saving} onChange={event => change('name', event.target.value)} /></Field>
      <Field label="Description"><textarea required rows={2} maxLength={5000} value={values.description} disabled={saving} onChange={event => change('description', event.target.value)} /></Field>
      <Field label="Looking for"><textarea rows={3} maxLength={8000} placeholder="Roles, locations, industries and other qualifying criteria" value={values.inclusion_criteria} disabled={saving} onChange={event => change('inclusion_criteria', event.target.value)} /></Field>
      <Field label="Exclude"><textarea rows={2} maxLength={8000} placeholder="People or organizations outside this audience" value={values.exclusion_criteria} disabled={saving} onChange={event => change('exclusion_criteria', event.target.value)} /></Field>
      <Field label="Reason to connect"><textarea rows={2} maxLength={8000} placeholder="Relevant interests, opportunities or useful knowledge to share" value={values.relevance} disabled={saving} onChange={event => change('relevance', event.target.value)} /></Field>
      <div className="outreach-form-row"><Field label="Status"><Select aria-label="Audience status" value={values.status} disabled={saving} onValueChange={value => change('status', value)} options={AUDIENCE_STATUSES} /></Field><div className="outreach-channel"><span>Default channel</span><strong>LinkedIn</strong></div></div>
      <SegmentDefinitions rows={dimensions} onChange={setDimensions} disabled={saving} />
      <EditorFooter error={error || parsed.error} saving={saving} disabled={Boolean(parsed.error)} conflict={conflict} onReload={record ? reload : undefined} notice={notice} label={record ? 'Save changes' : 'Create audience'} />
    </form>
  </Editor>;
}

function ProspectEditor({ audiences, initialAudience, onClose, onSaved, opener }) {
  const [audience, setAudience] = useState(audiences.find(item => item.id === initialAudience)?.id || audiences[0]?.id || '');
  const [person, setPerson] = useState(null);
  const [segments, setSegments] = useState({});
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
  return <Editor title="Add prospect" description="Choose a person, record why they fit, and save a personal LinkedIn, X or email contact route on their profile." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); if (person) submit('/prospects', { audience_id: audience, page_slug: person.slug, fit_reason: reason, source_url: source, segment_values: segments }); }}>
      <Field label="Audience"><Select aria-label="Prospect audience" disabled={saving} value={audience} onValueChange={value => { setAudience(value); setSegments({}); }} options={audiences.map(item => ({ value: item.id, label: `${item.name}${item.status === 'paused' ? ' (paused)' : ''}` }))} /></Field>
      <div className="outreach-field"><span>Person</span>{person ? <div className="outreach-selected-person"><strong>{person.title}</strong><button type="button" className="graph-button" disabled={saving} onClick={() => setPerson(null)}>Change</button></div> : <>
        <input type="search" aria-label="Search people" placeholder="Search people in your Brain" value={search} disabled={saving} onChange={event => setSearch(event.target.value)} />
        <div className="outreach-person-results" aria-label="People" aria-busy={peopleState === 'loading'}>{peopleState === 'loading' ? <p className="meta">Loading people…</p> : peopleState === 'error' ? <div role="alert"><p>{peopleError}</p><button className="graph-button" type="button" onClick={loadPeople}>Retry</button></div> : matches.length ? <>{matches.slice(0, 40).map(item => <button type="button" key={item.slug} disabled={saving} onClick={() => setPerson(item)}><strong>{item.title}</strong>{item.summary ? <span>{item.summary}</span> : null}</button>)}{matches.length > 40 ? <p className="meta">Keep typing to narrow {matches.length} people.</p> : null}</> : <p className="meta">{people.length ? 'No matching people.' : 'No people are available yet. Add a person to your Brain first.'}</p>}</div>
      </>}</div>
      <SegmentChoices segments={audiences.find(item => item.id === audience)?.segments} selected={segments} onChange={setSegments} disabled={saving} />
      <Field label="Why they fit"><textarea required rows={3} maxLength={8000} disabled={saving} value={reason} onChange={event => setReason(event.target.value)} /></Field>
      <Field label="Source link"><input required type="url" maxLength={2000} placeholder="https://" disabled={saving} value={source} onChange={event => setSource(event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} disabled={!person || !audience} label="Add to audience" />
    </form>
  </Editor>;
}

function ReviewEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(record);
  const [note, setNote] = useState(record.review_note || '');
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest('prospects', record.id, latest => { setCurrent(latest); setNote(latest.review_note || ''); }, onReloaded);
  const label = 'Save note';
  return <Editor title="Review note" description={current.person?.title || current.page_slug} saving={saving} savingRef={savingRef} onClose={onClose} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit('/prospects/review', { id: current.id, expected_revision: current.revision, status: current.status, review_note: note }); }}>
      <p className="outreach-fit">{current.fit_reason}</p>
      <p className="meta">Current status: {STATUS_LABELS[current.status] || current.status}</p>
      <Field label="Review note (optional)"><textarea rows={3} maxLength={8000} value={note} disabled={saving} onChange={event => setNote(event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} conflict={conflict} onReload={reload} notice={notice} label={label} />
    </form>
  </Editor>;
}

function EmptyState({ title, description, action }) { return <div className="outreach-empty"><Users size={24} aria-hidden="true" /><h2>{title}</h2><p>{description}</p>{action}</div>; }
function LoadingCards() { return <div className="outreach-loading" role="status" aria-label="Loading outreach"><div /><div /><div /></div>; }
