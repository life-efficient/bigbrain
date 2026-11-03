import { createPortal } from 'react-dom';
import React, { useEffect, useRef, useState } from 'react';
import { Building2, Check, ExternalLink, Pencil, Plus, RotateCcw, Users, X } from 'lucide-react';
import { BrainContext } from './outreach-candidates.jsx';
import { AnnotatedText } from './outreach-feedback.jsx';
import { IconButton } from '../components/icon-button.jsx';
import { matchesSegments } from './outreach-segments.jsx';
import { Select } from '../components/select.jsx';
import { Editor, EditorFooter, HeaderFilters, Field, request, safeUrl, useSubmit } from './outreach-controls.jsx';

export function OutreachDirectory({ filterContainer, type, data, onOpenPage, onEditAffiliation, busy, audienceFilter, onAudienceFilterChange, selectableAudiences, segmentFilters, renderProspectReview, onReviewOrganization, onReviewOrganizationCandidate, showArchived, onAddProspect, onOpenSidecar, sidecarPreview, sidecarContainer, renderProspectActions }) {
  const isPeople = type === 'people';
  const rows = data?.[type] || [];
  const [reviewFilter, setReviewFilter] = useState('all');
  const matchesAudience = record => (audienceFilter === 'all' || record.audience_id === audienceFilter) && matchesSegments(record.segment_values, segmentFilters);
  const linkedDiscoveries = isPeople ? [] : (data.candidates || []).filter(candidate => candidate.kind === 'organizations' && candidate.status === 'linked' && matchesAudience(candidate));
  const entries = row => (data.prospects || []).filter(prospect => prospect.page_slug === row.page_slug && (audienceFilter === 'all' || prospect.audience_id === audienceFilter) && (reviewFilter === 'all' || prospect.status === reviewFilter) && matchesSegments(prospect.segment_values, segmentFilters));
  const filtered = rows.filter(row => isPeople
    ? (audienceFilter === 'all' && reviewFilter === 'all') || entries(row).length
    : (reviewFilter === 'all' || (row.status || 'pending') === reviewFilter) && (audienceFilter === 'all' || linkedDiscoveries.some(candidate => candidate.page_slug === row.page_slug) || row.people?.some(person => (data.prospects || []).some(prospect => prospect.page_slug === person.page_slug && matchesAudience(prospect)))));
  const discoveries = isPeople ? [] : (data.candidates || []).filter(candidate => candidate.kind === 'organizations' && candidate.status !== 'linked'
    && (audienceFilter === 'all' ? showArchived || data.audiences?.find(audience => audience.id === candidate.audience_id)?.status !== 'archived' : candidate.audience_id === audienceFilter)
    && (reviewFilter === 'all' || (candidate.status === 'approved' ? 'qualified' : candidate.status) === reviewFilter)
    && matchesSegments(candidate.segment_values, segmentFilters));
  const statusLabel = status => ({ pending: 'Pending review', qualified: isPeople ? 'Qualified' : 'Approved', rejected: isPeople ? 'Not a fit' : 'Rejected' }[status || 'pending']);
  const total = filtered.length + discoveries.length;
  const hasRecords = rows.length || (!isPeople && data.candidates?.some(candidate => candidate.kind === 'organizations' && candidate.status !== 'linked'));
  const opener = useRef(null);
  const selectedSlug = sidecarPreview?.kind === 'outreach-entity' && sidecarPreview.entityType === type ? sidecarPreview.slug : null;
  const selectedDiscovery = !isPeople && sidecarPreview?.kind === 'outreach-candidate' ? sidecarPreview.candidateId : null;
  useEffect(() => {
    if (selectedSlug || selectedDiscovery) document.querySelector('.sidecar-close-button')?.focus();
    else opener.current?.focus();
  }, [selectedSlug, selectedDiscovery]);
  function openDiscovery(candidate, target) {
    opener.current = target;
    onOpenSidecar({ status: 'overlay', kind: 'outreach-candidate', candidateId: candidate.id, title: candidate.name });
  }
  function renderDiscovery(candidate) {
    const selected = sidecarPreview?.kind === 'outreach-candidate' && sidecarPreview.candidateId === candidate.id;
    const status = candidate.status === 'approved' ? 'qualified' : candidate.status;
    const hasMatches = Boolean(candidate.matches?.length);
    const audience = data.audiences?.find(item => item.id === candidate.audience_id);
    const active = ['active', 'priority'].includes(audience?.status);
    const approveLabel = hasMatches ? 'Review possible matches' : 'Approve';
    return <article className={`outreach-entity outreach-entity-compact${selected ? ' selected' : ''}`} key={`discovery-${candidate.id}`}>
      <div className="outreach-entity-compact-copy">
        <button type="button" className="outreach-entity-open outreach-person-link" aria-expanded={selected} onClick={event => openDiscovery(candidate, event.currentTarget)}>{candidate.name}</button>
        <p className="meta">{[audience?.name, candidate.location].filter(Boolean).join(' · ')}</p>
      </div>
      <div className="outreach-entity-compact-review">
        <div className="outreach-card-heading"><span className={`outreach-status ${status}`}>{candidate.status === 'approved' ? 'Approved · awaiting page' : statusLabel(status)}</span>
          {candidate.status === 'pending' ? <div className="outreach-review-actions">
            <IconButton size="sm" title={active || hasMatches ? approveLabel : 'Resume the audience to approve'} aria-label={`${approveLabel} ${candidate.name}`} disabled={busy || (!active && !hasMatches)} onClick={event => {
              const target = event.currentTarget;
              if (hasMatches) openDiscovery(candidate, target);
              else onReviewOrganizationCandidate(candidate, 'approve', latest => openDiscovery(latest, target));
            }}><Check size={13} /></IconButton>
            <IconButton size="sm" title="Reject" aria-label={`Reject ${candidate.name}`} disabled={busy} onClick={() => onReviewOrganizationCandidate(candidate, 'reject')}><X size={13} /></IconButton>
          </div> : null}
        </div>
      </div>
    </article>;
  }
  const organizationReview = row => (<div className="outreach-card-heading"><span className={`outreach-status ${row.status || 'pending'}`}>{statusLabel(row.status)}</span><div className="outreach-review-actions">
        {(row.status || 'pending') === 'pending' ? <><IconButton size="sm" aria-label={`Approve ${row.page?.title || row.page_slug}`} title="Approve" disabled={busy || !row.page} onClick={() => onReviewOrganization(row, 'qualified')}><Check size={13} /></IconButton><IconButton size="sm" aria-label={`Reject ${row.page?.title || row.page_slug}`} title="Reject" disabled={busy} onClick={() => onReviewOrganization(row, 'rejected')}><X size={13} /></IconButton></> : <IconButton size="sm" aria-label={`Review ${row.page?.title || row.page_slug} again`} title="Review again" disabled={busy} onClick={() => onReviewOrganization(row, 'pending')}><RotateCcw size={13} /></IconButton>}
      </div></div>);
  const details = row => (<div className="outreach-entity-detail"><BrainContext page_slug={row.page_slug} onOpenPage={onOpenPage} />{isPeople ? <ContactChannels channels={row.contact_channels} /> : null}
      <div className="outreach-card-heading"><h2><PageLink page={row.page} slug={row.page_slug} onOpenPage={onOpenPage} /></h2>{isPeople && row.page ? <IconButton size="sm" aria-label={`Manage organizations for ${row.page.title}`} title="Manage organizations" onClick={() => onEditAffiliation(row)}><Pencil size={13} /></IconButton> : null}</div>
      {isPeople && (data.prospects || []).some(prospect => prospect.page_slug === row.page_slug && prospect.person?.summary) ? (() => { const prospect = data.prospects.find(item => item.page_slug === row.page_slug && item.person?.summary); return <AnnotatedText type="prospect" record={prospect} field="summary" text={prospect.person.summary} label={`Profile: ${row.page?.title || row.page_slug}`} className="outreach-description" />; })() : row.page?.summary ? <p className="outreach-description">{row.page.summary}</p> : null}
      {isPeople ? <div className="outreach-entity-relations"><span className="meta">Organizations</span>{row.organization_slugs?.length ? row.organization_slugs.map(slug => {
        const org = row.organizations?.find(item => item?.slug === slug);
        const affiliation = data.affiliations?.find(item => item.person_slug === row.page_slug && item.organization_slug === slug && item.status !== 'ended');
        return <div className="outreach-entity-relation" key={slug}><PageLink page={org} slug={slug} onOpenPage={onOpenPage} />{affiliation?.role ? <span className="meta">{affiliation.role}</span> : null}</div>;
      }) : <span className="meta">No organization linked</span>}</div> : <div className="outreach-entity-relations"><span className="meta">{row.people_count || 0} {(row.people_count || 0) === 1 ? 'person' : 'people'}</span>{row.people?.map(person => <div className="outreach-entity-relation" key={person.page_slug}><PageLink page={person.page} slug={person.page_slug} onOpenPage={onOpenPage} />{person.role ? <span className="meta">{person.role}</span> : null}</div>)}</div>}
      {isPeople ? (data.prospects || []).filter(prospect => prospect.page_slug === row.page_slug).map(renderProspectReview) : organizationReview(row)}
      <div className="outreach-entity-footer"><span>{row.prospect_count || 0} audience {(row.prospect_count || 0) === 1 ? 'entry' : 'entries'}</span><span>{row.message_count || 0} {(row.message_count || 0) === 1 ? 'message' : 'messages'}</span>{row.audiences?.length ? <span>{row.audiences.map(audience => audience.name).join(' · ')}</span> : null}</div>
    </div>);
  return <>
    <HeaderFilters container={filterContainer}><div className="outreach-filters">
      <Select aria-label="Filter by audience" value={audienceFilter} onValueChange={onAudienceFilterChange} options={[{ value: 'all', label: 'All audiences' }, ...(selectableAudiences || data.audiences || []).map(audience => ({ value: audience.id, label: audience.status === 'archived' ? `${audience.name} (archived)` : audience.name }))]} />
      <Select aria-label="Filter by review status" value={reviewFilter} onValueChange={setReviewFilter} options={[{ value: 'all', label: 'All statuses' }, { value: 'pending', label: 'Pending review' }, { value: 'qualified', label: statusLabel('qualified') }, { value: 'rejected', label: statusLabel('rejected') }]} />
      {isPeople ? <button type="button" className="graph-button" onClick={onAddProspect}><Plus size={14} />Add to audience</button> : null}
    </div></HeaderFilters>
    <div className="outreach-section-meta"><span>{total} {isPeople ? 'people' : total === 1 ? 'organization' : 'organizations'}</span></div>
    {total ? <div className="outreach-directory">{discoveries.map(renderDiscovery)}{filtered.map(row => <article className={`outreach-entity outreach-entity-compact${selectedSlug === row.page_slug ? ' selected' : ''}`} key={row.page_slug}>
      <div className="outreach-entity-compact-copy"><button type="button" className="outreach-entity-open outreach-person-link" aria-expanded={selectedSlug === row.page_slug} onClick={event => { opener.current = event.currentTarget; onOpenSidecar({ status: 'overlay', kind: 'outreach-entity', entityType: type, slug: row.page_slug, title: row.page?.title || row.page_slug }); }}>{row.page?.title || row.page_slug}</button>
      {isPeople ? <p className="meta">{row.organization_slugs?.map(slug => { const org = row.organizations?.find(item => item?.slug === slug); const affiliation = data.affiliations?.find(item => item.person_slug === row.page_slug && item.organization_slug === slug && item.status !== 'ended'); return [affiliation?.role, org?.title || slug].filter(Boolean).join(' · '); }).join('; ') || 'No organization linked'}</p> : null}{isPeople ? <ContactChannels channels={row.contact_channels} /> : null}</div>
      <div className="outreach-entity-compact-review">{isPeople ? entries(row).length ? entries(row).map(prospect => <div className="outreach-entity-review-row" key={prospect.id} title={prospect.audience_name}><span className={`outreach-status ${prospect.status}`}>{statusLabel(prospect.status)}</span>{renderProspectActions(prospect)}</div>) : <span className="outreach-status">Not in an audience</span> : organizationReview(row)}</div>
    </article>)}</div> : <div className="outreach-empty">{isPeople ? <Users size={24} /> : <Building2 size={24} />}<h2>{hasRecords ? 'No matches' : `No ${type} yet`}</h2><p>{hasRecords ? 'Try another audience, subsegment, or review status.' : `Add ${isPeople ? 'a person' : 'an organization'} from your Brain to track them here.`}</p></div>}
    {selectedSlug && sidecarContainer && rows.find(row => row.page_slug === selectedSlug) ? createPortal(details(rows.find(row => row.page_slug === selectedSlug)), sidecarContainer) : null}
  </>;
}

function ContactChannels({ channels = [] }) {
  return channels.length ? <div className="outreach-contact-channels">{channels.map(contact => <a key={`${contact.channel}:${contact.value}`} href={contact.url} target={contact.channel === 'email' ? undefined : '_blank'} rel="noopener noreferrer" title={contact.value}>{contact.label}<ExternalLink size={11} /></a>)}</div> : <span className="meta outreach-contact-missing">Contact route needs research</span>;
}

function PageLink({ page, slug, onOpenPage }) {
  return page ? <button type="button" className="outreach-person-link" onClick={() => onOpenPage?.(slug)}>{page.title || slug}</button> : <span className="meta">Page unavailable: {slug}</span>;
}

function PagePicker({ type, selected, onSelect, disabled }) {
  const [pages, setPages] = useState([]);
  const [query, setQuery] = useState('');
  const [state, setState] = useState('loading');
  const [error, setError] = useState('');
  async function load() {
    setState('loading'); setError('');
    try { const next = await request(`/entities/candidates?type=${type}`); setPages(next.pages || next[type] || next.candidates || []); setState('ready'); }
    catch (cause) { setState('error'); setError(cause.message); }
  }
  useEffect(() => { load(); }, [type]);
  const matches = pages.filter(page => `${page.title} ${page.summary || ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="outreach-field"><span>{type === 'people' ? 'Person' : 'Organization'}</span>{selected ? <div className="outreach-selected-person"><strong>{selected.title || selected.slug}</strong><button type="button" className="graph-button" disabled={disabled} onClick={() => onSelect(null)}>Change</button></div> : <>
    <input type="search" aria-label={`Find ${type} in your Brain`} placeholder={`Search ${type} in your Brain`} value={query} disabled={disabled} onChange={event => setQuery(event.target.value)} />
    <div className="outreach-person-results" aria-label={`${type} results`} aria-busy={state === 'loading'}>{state === 'loading' ? <p className="meta">Loading…</p> : state === 'error' ? <div role="alert"><p>{error}</p><button type="button" className="graph-button" onClick={load}>Retry</button></div> : matches.length ? <>{matches.slice(0, 40).map(page => <button type="button" key={page.slug} disabled={disabled} onClick={() => onSelect(page)}><strong>{page.title}</strong>{page.summary ? <span>{page.summary}</span> : null}</button>)}{matches.length > 40 ? <p className="meta">Keep typing to narrow {matches.length} results.</p> : null}</> : <p className="meta">No matching pages. Add the {type === 'people' ? 'person' : 'organization'} to your Brain first.</p>}</div>
  </>}</div>;
}

export function OutreachEnrollmentEditor({ type, onClose, onSaved, opener }) {
  const [page, setPage] = useState(null);
  const { saving, error, submit, savingRef } = useSubmit(onSaved);
  return <Editor title={type === 'people' ? 'Add person' : 'Add organization'} description="Choose an existing Brain page to include in outreach." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); if (page) submit('/entities/enroll', { page_slug: page.slug }); }}>
      <PagePicker type={type} selected={page} onSelect={setPage} disabled={saving} />
      <EditorFooter saving={saving} error={error} disabled={!page} label="Add to outreach" />
    </form>
  </Editor>;
}

export function OutreachAffiliationEditor({ person, data, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(null);
  const [organization, setOrganization] = useState(null);
  const [role, setRole] = useState('');
  const [source, setSource] = useState('');
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const affiliations = (data.affiliations || []).filter(row => row.person_slug === person.page_slug);
  function edit(row) {
    setCurrent(row); setOrganization(data.organizations?.find(org => org.page_slug === row.organization_slug)?.page || { slug: row.organization_slug, title: row.organization_slug }); setRole(row.role || ''); setSource(row.source_url || '');
  }
  function selectOrganization(page) {
    const existing = page && affiliations.find(row => row.organization_slug === page.slug);
    if (existing) edit(existing);
    else { setCurrent(null); setOrganization(page); setRole(''); setSource(''); }
  }
  const reload = () => reloadLatest('affiliations', current.id, edit, onReloaded);
  return <Editor title="Manage organizations" description={person.page?.title || person.page_slug} onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); if (organization) submit('/affiliations', { person_slug: person.page_slug, organization_slug: organization.slug, role, source_url: source, status: 'active', ...(current ? { expected_revision: current.revision } : {}) }); }}>
      {affiliations.length ? <div className="outreach-affiliation-choices"><span className="meta">Saved affiliations</span>{affiliations.map(row => <button type="button" className="graph-button" key={row.id} disabled={saving || conflict} onClick={() => edit(row)}>{data.organizations?.find(org => org.page_slug === row.organization_slug)?.page?.title || row.organization_slug}{row.role ? ` · ${row.role}` : ''}{row.status === 'ended' ? ' · Former' : ''}</button>)}</div> : null}
      <PagePicker type="organizations" selected={organization} onSelect={selectOrganization} disabled={saving || conflict} />
      <Field label="Role (optional)"><input value={role} maxLength={200} disabled={saving || conflict} onChange={event => setRole(event.target.value)} /></Field>
      <Field label="Source link"><input type="url" required placeholder="https://" value={source} maxLength={2000} disabled={saving || conflict} onChange={event => setSource(event.target.value)} /></Field>
      {current?.status !== 'ended' && current ? <button type="button" className="outreach-text-button" disabled={saving || conflict} onClick={() => submit('/affiliations', { person_slug: person.page_slug, organization_slug: current.organization_slug, role: current.role, source_url: current.source_url, status: 'ended', expected_revision: current.revision })}>End this affiliation</button> : null}
      <EditorFooter saving={saving} error={error} conflict={conflict} onReload={current ? reload : undefined} notice={notice} disabled={!organization || !safeUrl(source)} label={current?.status === 'ended' ? 'Restore affiliation' : current ? 'Save affiliation' : 'Link organization'} />
    </form>
  </Editor>;
}
