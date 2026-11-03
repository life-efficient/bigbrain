import { createPortal } from 'react-dom';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ExternalLink, FileText, Info, Pause, Pencil, Play, Plus, X } from 'lucide-react';
import { IconButton } from '../components/icon-button.jsx';
import { Select } from '../components/select.jsx';
import { Editor, EditorFooter, HeaderFilters, Field, useSubmit, request, safeUrl } from './outreach-controls.jsx';

import { BrainContext } from './outreach-candidates.jsx';
import { AnnotatedText, ApplicableFeedback } from './outreach-feedback.jsx';

const CHANNELS = [{ value: 'linkedin', label: 'LinkedIn' }, { value: 'x', label: 'X' }, { value: 'email', label: 'Email' }];
const RESPONSE_LABELS = { unchecked: 'Unchecked', no_reply: 'No reply', replied: 'Replied' };
export const channelLabel = channel => CHANNELS.find(item => item.value === channel)?.label || channel;

export function AudienceTemplates({ audience, templates, stats, onEdit, onCreate, onUpdated }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const records = templates.filter(template => template.audience_id === audience.id);
  async function toggle(template) {
    if (savingRef.current) return;
    savingRef.current = true; setBusy(template.id); setError('');
    try { onUpdated(await request('/templates/update', { id: template.id, expected_revision: template.revision, status: template.status === 'paused' ? 'active' : 'paused' })); }
    catch (cause) { setError(cause.message); }
    finally { savingRef.current = false; setBusy(''); }
  }
  return <section className="outreach-templates" aria-label={`Message templates for ${audience.name}`}>
    <div className="outreach-template-heading"><h3>Message templates</h3><button type="button" className="graph-button" onClick={onCreate}><Plus size={14} />New template</button></div>
    {error ? <p className="outreach-inline-error" role="alert">{error}</p> : null}
    {records.length ? records.map(template => {
      const versions = stats.filter(stat => stat.template_id === template.id).sort((a, b) => b.template_revision - a.template_revision);
      if (!versions.some(stat => stat.template_revision === template.revision)) versions.unshift({ template_revision: template.revision, sent: 0, replied: 0, reviewed: 0, unchecked: 0, reply_rate: null });
      return <details className="outreach-template" key={template.id}>
        <summary><span><strong>{template.name}</strong><span className="meta">{channelLabel(template.channel)} · v{template.revision}</span></span><span className={`outreach-status ${template.status}`}>{template.status === 'paused' ? 'Paused' : 'Active'}</span></summary>
        <div className="outreach-template-content"><AnnotatedText type="template" record={template} field="body" text={template.body} label={`Template: ${template.name}`} className="outreach-exact-message" />
          <div className="outreach-template-actions"><button type="button" className="graph-button" disabled={Boolean(busy)} onClick={() => onEdit(template)}><Pencil size={14} />Edit template</button><button type="button" className="graph-button" disabled={Boolean(busy)} onClick={() => toggle(template)}>{template.status === 'paused' ? <Play size={14} /> : <Pause size={14} />}{template.status === 'paused' ? 'Resume' : 'Pause'}</button></div>
          <div className="outreach-stats-wrap"><table className="outreach-template-stats"><caption>Results by version</caption><thead><tr><th>Version</th><th>Sent</th><th>Replies</th><th>Reviewed</th><th>Unchecked</th><th>Reply rate</th></tr></thead><tbody>{versions.map(stat => <tr key={stat.template_revision}><td>v{stat.template_revision}</td><td>{stat.sent}</td><td>{stat.replied}</td><td>{stat.reviewed}</td><td>{stat.unchecked}</td><td>{stat.reply_rate == null ? 'N/A' : `${Math.round(stat.reply_rate * 100)}%`}</td></tr>)}</tbody></table></div>
          <p className="outreach-stats-note">Reply rate is replies ÷ reviewed messages. Unchecked and unavailable checks are excluded.</p>
        </div>
      </details>;
    }) : <p className="meta">No templates yet.</p>}
  </section>;
}

export function TemplateEditor({ audience, audiences = [], templates = [], record, onClose, onSaved, onReloaded, opener }) {
  const createId = useRef(crypto.randomUUID());
  const [sourceAudience, setSourceAudience] = useState('none');
  const [sourceTemplate, setSourceTemplate] = useState('none');
  const [copiedSource, setCopiedSource] = useState(null);
  const [values, setValues] = useState(() => record || { name: '', body: '', channel: 'linkedin', status: 'active' });
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const change = (key, value) => setValues(current => ({ ...current, [key]: value }));
  const reload = () => reloadLatest('templates', record.id, setValues, onReloaded);
  return <Editor title={record ? 'Edit template' : 'New template'} description={audience.name} onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit(record ? '/templates/update' : '/templates', { name: values.name, body: values.body, channel: values.channel, status: values.status, ...(record ? { id: record.id, expected_revision: values.revision } : { id: createId.current, audience_id: audience.id }) }); }}>
      {!record ? <div className="outreach-template-reuse"><Field label="Copy from audience"><Select aria-label="Copy from audience" value={sourceAudience} disabled={saving} onValueChange={value => { setSourceAudience(value); setSourceTemplate('none'); }} options={[{ value: 'none', label: 'Start from scratch' }, ...audiences.filter(item => item.id !== audience.id && templates.some(template => template.audience_id === item.id)).map(item => ({ value: item.id, label: item.name }))]} /></Field>{sourceAudience !== 'none' ? <><Field label="Existing template"><Select aria-label="Existing template" value={sourceTemplate} disabled={saving} onValueChange={setSourceTemplate} options={[{ value: 'none', label: 'Choose a template' }, ...templates.filter(item => item.audience_id === sourceAudience).map(item => ({ value: item.id, label: `${item.name} · ${channelLabel(item.channel)}` }))]} /></Field><button type="button" className="graph-button" disabled={saving || sourceTemplate === 'none'} onClick={() => { const source = templates.find(item => item.id === sourceTemplate); if (source) { setValues(current => ({ ...current, name: source.name, body: source.body, channel: source.channel })); setCopiedSource({ name: source.name, feedback: source.applicable_feedback || [] }); } }}>Copy into this template</button><p className="meta">Creates an independent copy you can adapt for this audience.</p></> : null}</div> : null}
      <ApplicableFeedback defaultOpen items={record?.applicable_feedback || audience.applicable_feedback || []} />
      {copiedSource ? <ApplicableFeedback defaultOpen label={`Source feedback: ${copiedSource.name}`} items={copiedSource.feedback} /> : null}
      <Field label="Template name"><input required maxLength={160} value={values.name} disabled={saving} onChange={event => change('name', event.target.value)} /></Field>
      <Field label="Channel"><Select aria-label="Template channel" value={values.channel} onValueChange={value => change('channel', value)} disabled={saving} options={CHANNELS} /></Field>
      <Field label="Message"><textarea required rows={8} maxLength={16000} value={values.body} disabled={saving} onChange={event => change('body', event.target.value)} /></Field>
      <Field label="Status"><Select aria-label="Template status" value={values.status} onValueChange={value => change('status', value)} disabled={saving} options={[{ value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }]} /></Field>
      <EditorFooter error={error} saving={saving} conflict={conflict} notice={notice} onReload={record ? reload : undefined} label={record ? 'Save template' : 'Create template'} />
    </form>
  </Editor>;
}

export function PrepareMessageEditor({ prospect, templates, messages, onClose, onSaved, onActivity, opener }) {
  const available = templates.filter(template => template.audience_id === prospect.audience_id && template.status === 'active');
  const [channel, setChannel] = useState(available[0]?.channel || 'linkedin');
  const [attempted, setAttempted] = useState(false);
  const sampleId = useRef(crypto.randomUUID());
  const { saving, error, submit, savingRef } = useSubmit(onSaved);
  const matching = available.filter(template => template.channel === channel);
  const existing = messages.filter(message => message.page_slug === prospect.page_slug && message.channel === channel && ['draft', 'sent'].includes(message.status));
  return <Editor title="Prepare message" description={prospect.person?.title || prospect.page_slug} saving={saving} savingRef={savingRef} onClose={onClose} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); setAttempted(true); submit('/messages/sample', { id: sampleId.current, prospect_id: prospect.id, channel }); }}>
      <BrainContext page_slug={prospect.page_slug} /><ApplicableFeedback defaultOpen items={prospect.applicable_feedback || []} />
      <Field label="Channel"><Select aria-label="Message channel" value={channel} onValueChange={setChannel} options={CHANNELS} disabled={saving || attempted} /></Field>
      <p className="meta">{matching.length ? `${matching.length} active ${matching.length === 1 ? 'template' : 'templates'} available. One will be sampled for this draft.` : 'Add an active template for this channel before preparing a message.'}</p>
      {existing.length ? <div className="outreach-conflict"><p>{existing.some(message => message.status === 'sent') ? 'A message has already been recorded for this person on this channel.' : 'A draft already exists for this person on this channel.'}</p><button type="button" className="graph-button" onClick={onActivity}>View messages</button></div> : null}
      <EditorFooter error={error} saving={saving} disabled={!matching.length || Boolean(existing.length)} label="Prepare draft" />
      {error && !existing.length ? <button type="button" className="outreach-text-button" onClick={onActivity}>View messages</button> : null}
    </form>
  </Editor>;
}

export function OutreachMessages({ filterContainer, messages, audiences, onOpenPage, onRecordSent, onReview, onCancel, onUpdated, onOpenSidecar, sidecarPreview, sidecarContainer }) {
  const [filter, setFilter] = useState('all');
  const [audience, setAudience] = useState('all');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState('');
  const opener = useRef(null);
  const selected = sidecarPreview?.kind === 'outreach-message' ? messages.find(message => message.id === sidecarPreview.messageId) : null;
  useEffect(() => { if (selected) document.querySelector('.sidecar-close-button')?.focus(); else opener.current?.focus(); }, [selected?.id]);
  async function approve(message) {
    if (saving.current) return;
    saving.current = true; setBusy(true); setError('');
    try { onUpdated(await request('/messages/approve', { id: message.id, expected_revision: message.revision })); }
    catch (cause) { setError(cause.message); }
    finally { saving.current = false; setBusy(false); }
  }
  const filtered = useMemo(() => messages.filter(message => (
    (audience === 'all' || message.audience_id === audience)
    && (filter === 'all' || (['unchecked', 'no_reply', 'replied'].includes(filter) ? message.status === 'sent' && (message.response_status || 'unchecked') === filter : message.status === filter))
  )).sort((a, b) => String(b.created_at || b.sent_at || '').localeCompare(String(a.created_at || a.sent_at || ''))), [messages, audience, filter]);
  function details(message) {
    const lastReview = message.reviews?.at(-1);
    return <div className="outreach-message-detail"><BrainContext page_slug={message.page_slug} onOpenPage={onOpenPage} />        <div className="outreach-card-heading"><div className="outreach-message-person"><button type="button" className="outreach-person-link" disabled={!message.person} onClick={() => onOpenPage?.(message.page_slug)}>{message.person?.title || message.page_slug}</button><span className="meta">{message.audience_name}</span></div><div className="outreach-review-actions"><span className="outreach-status">{message.status === 'sent' ? 'Sent' : message.status === 'cancelled' ? 'Cancelled' : 'Draft'}</span>{message.status === 'sent' ? <span className={`outreach-status ${message.response_status === 'replied' ? 'qualified' : ''}`}>{message.response_status === 'replied' ? 'Responded' : message.response_status === 'no_reply' ? 'No response' : 'Response unchecked'}</span> : null}</div></div>
        <div className="outreach-prospect-meta"><span>{channelLabel(message.channel)}</span><span>{message.template_name} · v{message.template_revision}</span><span>{message.status === 'sent' ? `Sent ${formatTimestamp(message.sent_at)}` : `Prepared ${formatTimestamp(message.created_at)}`}</span></div>
        <AnnotatedText type="message" record={message} field="message" text={message.message || message.template_body} label={`Message: ${message.person?.title || message.page_slug}`} className="outreach-exact-message" />
        <ApplicableFeedback items={message.applicable_feedback || message.feedback_context || []} />
        {message.status === 'sent' ? <div className="outreach-message-evidence"><div className="outreach-prospect-meta"><MessageLink value={message.recipient_url} label="Recipient" /><MessageLink value={message.thread_url} label="Conversation" />{message.last_checked_at ? <span>Last checked {formatTimestamp(message.last_checked_at)}</span> : null}</div>{lastReview?.outcome === 'unavailable' ? <p className="meta">Last check unavailable{lastReview.notes ? `: ${lastReview.notes}` : ''}</p> : null}</div> : null}
        <details className="outreach-review-history outreach-message-details"><summary>Message details</summary><div>{message.approved_at ? <><h4>Approved {formatTimestamp(message.approved_at)}</h4>{message.approved_message ? <p className="outreach-exact-message">{message.approved_message}</p> : null}</> : null}{message.send_evidence ? <><h4>Send evidence</h4><p className="outreach-exact-message">{message.send_evidence}</p></> : null}<h4>Original template · {message.template_name} v{message.template_revision}</h4><p className="outreach-exact-message">{message.template_body}</p></div></details>
        {message.reviews?.length ? <details className="outreach-review-history"><summary>Response history · {message.reviews.length}</summary>{[...message.reviews].reverse().map((review, index) => <div key={review.id || `${review.checked_at}-${index}`}><div className="outreach-card-heading"><strong>{review.outcome === 'unavailable' ? 'Unavailable' : RESPONSE_LABELS[review.outcome] || review.outcome}</strong><span className="meta">{formatTimestamp(review.checked_at)}</span></div>{review.response_text ? <p className="outreach-exact-message">{review.response_text}</p> : null}{review.response_at ? <span className="meta">Replied {formatTimestamp(review.response_at)}</span> : null}{review.notes ? <p className="meta">{review.notes}</p> : null}<MessageLink value={review.evidence_url} label="Review evidence" /></div>)}</details> : null}
        <div className="outreach-message-actions">{message.status === 'draft' ? <><button type="button" className="graph-button" onClick={() => onCancel(message)}>Cancel draft</button><button type="button" className="graph-button primary" onClick={() => onRecordSent(message)}><Check size={15} />Record sent</button></> : message.status === 'sent' ? <button type="button" className="graph-button" onClick={() => onReview(message)}>Review response</button> : null}</div>
</div>;
  }
  return <>
    <HeaderFilters container={filterContainer}><div className="outreach-filters">
      <Select aria-label="Message audience" value={audience} onValueChange={setAudience} options={[{ value: 'all', label: 'All audiences' }, ...audiences.filter(item => item.status !== 'archived' || messages.some(message => message.audience_id === item.id)).map(item => ({ value: item.id, label: item.status === 'archived' ? `${item.name} (archived)` : item.name }))]} />
      <Select aria-label="Message status" value={filter} onValueChange={setFilter} options={[{ value: 'all', label: 'All messages' }, { value: 'draft', label: 'Drafts' }, { value: 'sent', label: 'Sent' }, { value: 'unchecked', label: 'Awaiting response review' }, { value: 'replied', label: 'Responded' }, { value: 'no_reply', label: 'No response' }, { value: 'cancelled', label: 'Cancelled' }]} />
    </div></HeaderFilters>
    {error ? <p role="alert" className="outreach-inline-error">{error}</p> : null}
    <div className="outreach-section-meta"><span>{filtered.length} {filtered.length === 1 ? 'message' : 'messages'}</span></div>
    {filtered.length ? <div className="outreach-message-list">{filtered.map(message => {
      return <article className="outreach-message-card outreach-message-compact" key={message.id}>
        <div className="outreach-card-heading"><div className="outreach-message-person"><button type="button" className="outreach-person-link" disabled={!message.person} onClick={() => onOpenPage?.(message.page_slug)}>{message.person?.title || message.page_slug}</button><span className="meta">{channelLabel(message.channel)}</span></div>
          <div className="outreach-review-actions outreach-message-summary-actions"><span className="outreach-status">{message.status === 'sent' ? 'Sent' : message.status === 'cancelled' ? 'Cancelled' : message.approval_status === 'approved' ? 'Draft · approved' : 'Draft'}</span><span className={`outreach-status ${message.response_status === 'replied' && message.status === 'sent' ? 'qualified' : ''}`}>{message.status === 'sent' ? RESPONSE_LABELS[message.response_status] || 'Unchecked' : 'No response yet'}</span>
          {message.status === 'draft' && message.approval_status !== 'approved' ? <IconButton size="sm" aria-label={`Approve message for ${message.person?.title || message.page_slug}`} title="Approve draft" disabled={busy} onClick={() => approve(message)}><Check size={13} /></IconButton> : null}
          <IconButton size="sm" aria-label={`Message details for ${message.person?.title || message.page_slug}`} title="Message details" onClick={event => { opener.current = event.currentTarget; onOpenSidecar({ status: 'overlay', kind: 'outreach-message', messageId: message.id, title: message.person?.title || message.page_slug }); }}><Info size={13} /></IconButton></div>
        </div>
        <AnnotatedText type="message" record={message} field="message" text={message.message || message.template_body} label={`Message: ${message.person?.title || message.page_slug}`} className="outreach-exact-message" />
      </article>;
    })}</div> : <div className="outreach-empty"><FileText size={24} /><h2>{messages.length ? 'No matching messages' : 'No messages yet'}</h2><p>{messages.length ? 'Try another audience or status.' : 'Prepare a message from a qualified prospect to start tracking messages.'}</p></div>}
    {selected && sidecarContainer ? createPortal(details(selected), sidecarContainer) : null}
  </>;
}

function MessageLink({ value, label }) {
  const href = safeUrl(value) || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value || '') ? `mailto:${value}` : null);
  return href ? <a className="outreach-evidence-link" href={href} target="_blank" rel="noopener noreferrer">{label}<ExternalLink size={12} /></a> : value ? <span className="meta">{label}: {value}</span> : null;
}

export function SentMessageEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(record);
  const [values, setValues] = useState(() => sentValues(record));
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const change = (key, value) => setValues(state => ({ ...state, [key]: value }));
  const reload = () => reloadLatest('messages', record.id, latest => { setCurrent(latest); setValues(sentValues(latest)); }, onReloaded);
  return <Editor title="Record sent message" description="Record a message that has already been sent." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit('/messages/sent', { id: current.id, expected_revision: current.revision, ...values, sent_at: toIso(values.sent_at) }); }}>
      <p className="meta">{current.person?.title || current.page_slug} · {channelLabel(current.channel)} · {current.template_name} v{current.template_revision}</p>
      {current.status !== 'draft' ? <p className="outreach-inline-error">This message is already {current.status}.</p> : null}
      <ApplicableFeedback defaultOpen items={current.applicable_feedback || current.feedback_context || []} />
      <Field label="Exact message sent"><textarea required rows={7} maxLength={16000} value={values.message} disabled={saving} onChange={event => change('message', event.target.value)} /></Field>
      <Field label={current.channel === 'email' ? 'Recipient email' : 'Recipient profile URL'}><input required type={current.channel === 'email' ? 'email' : 'url'} maxLength={2048} value={values.recipient_url} disabled={saving} onChange={event => change('recipient_url', event.target.value)} /></Field>
      <Field label="Conversation URL (optional)"><input type="url" maxLength={2048} value={values.thread_url} disabled={saving} onChange={event => change('thread_url', event.target.value)} /></Field>
      <Field label="Sent at"><input type="datetime-local" required step="0.001" value={values.sent_at} disabled={saving} onChange={event => change('sent_at', event.target.value)} /></Field>
      <Field label="Send evidence"><textarea required rows={2} maxLength={8000} placeholder="Evidence confirming this exact message was sent to this recipient" value={values.send_evidence} disabled={saving} onChange={event => change('send_evidence', event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} conflict={conflict} notice={notice} onReload={reload} disabled={current.status !== 'draft'} label="Record sent" />
    </form>
  </Editor>;
}

export function ResponseEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(record);
  const [values, setValues] = useState(() => responseValues(record));
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const change = (key, value) => setValues(state => ({ ...state, [key]: value }));
  const reload = () => reloadLatest('messages', record.id, latest => { setCurrent(latest); setValues(responseValues(latest)); }, onReloaded);
  return <Editor title="Review response" description={current.person?.title || current.page_slug} onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit('/messages/review', { id: current.id, expected_revision: current.revision, outcome: values.outcome, checked_at: toIso(values.checked_at), evidence_url: values.evidence_url, notes: values.notes, ...(values.outcome === 'replied' ? { ...(values.response_at ? { response_at: toIso(values.response_at) } : {}), ...(values.response_text ? { response_text: values.response_text } : {}) } : {}) }); }}>
      <p className="meta">{channelLabel(current.channel)} · Sent {formatTimestamp(current.sent_at)} · {RESPONSE_LABELS[current.response_status] || 'Unchecked'}</p>
      <Field label="Outcome"><Select aria-label="Response outcome" value={values.outcome} onValueChange={value => change('outcome', value)} disabled={saving} options={[{ value: 'no_reply', label: 'No reply' }, { value: 'replied', label: 'Replied' }, { value: 'unavailable', label: 'Unable to check' }]} /></Field>
      <Field label="Checked at"><input type="datetime-local" step="0.001" required value={values.checked_at} disabled={saving} onChange={event => change('checked_at', event.target.value)} /></Field>
      {values.outcome === 'replied' ? <><Field label="Replied at (optional)"><input type="datetime-local" step="0.001" value={values.response_at} disabled={saving} onChange={event => change('response_at', event.target.value)} /></Field><Field label="Exact reply (optional)"><textarea rows={4} maxLength={16000} value={values.response_text} disabled={saving} onChange={event => change('response_text', event.target.value)} /></Field></> : null}
      <Field label="Evidence URL"><input type="url" required maxLength={2048} value={values.evidence_url} disabled={saving} onChange={event => change('evidence_url', event.target.value)} /></Field>
      <Field label="Notes (optional)"><textarea rows={2} maxLength={8000} value={values.notes} disabled={saving} onChange={event => change('notes', event.target.value)} /></Field>
      <EditorFooter error={error} saving={saving} conflict={conflict} notice={notice} onReload={reload} disabled={current.status !== 'sent'} label="Save review" />
    </form>
  </Editor>;
}

export function CancelDraftEditor({ record, onClose, onSaved, onReloaded, opener }) {
  const [current, setCurrent] = useState(record);
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest('messages', record.id, setCurrent, onReloaded);
  return <Editor title="Cancel draft" description="The draft stays in message history. You can prepare another message afterwards." onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => { event.preventDefault(); submit('/messages/cancel', { id: current.id, expected_revision: current.revision }); }}><p className="meta">{current.person?.title || current.page_slug} · {channelLabel(current.channel)}</p><p className="outreach-exact-message">{current.message}</p><EditorFooter error={error} saving={saving} conflict={conflict} notice={notice} onReload={reload} disabled={current.status !== 'draft'} label="Cancel draft" /></form>
  </Editor>;
}

function localDate(value = new Date()) { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 23); }
function toIso(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toISOString(); }
function sentValues(record) { return { message: record.message || record.template_body || '', recipient_url: record.recipient_url || '', thread_url: record.thread_url || '', sent_at: localDate(record.sent_at || new Date()), send_evidence: record.send_evidence || '' }; }
function responseValues(record) { return { outcome: record.response_status === 'replied' ? 'replied' : 'no_reply', checked_at: localDate(), response_at: '', response_text: '', evidence_url: record.thread_url || (safeUrl(record.recipient_url) ? record.recipient_url : ''), notes: '' }; }

function formatTimestamp(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }); }
