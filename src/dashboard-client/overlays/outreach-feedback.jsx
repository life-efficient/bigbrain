import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { MessageSquare, X } from 'lucide-react';
import { IconButton } from '../components/icon-button.jsx';
import { request } from './outreach-controls.jsx';

const FeedbackContext = createContext(null);

export function OutreachFeedbackProvider({ annotations = [], records = {}, onUpdated, children }) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState(null);
  const [body, setBody] = useState('');
  const [pendingSelection, setPendingSelection] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const input = useRef(null);
  function recordLabel(annotation) {
    const collection = records[{ audience: 'audiences', prospect: 'prospects', template: 'templates', message: 'messages' }[annotation.target_type]] || [];
    const record = collection.find(item => item.id === annotation.target_id);
    return record?.name || record?.person?.title || record?.page_slug || 'Unavailable record';
  }
  function annotate(value) {
    if (saving.current) return;
    if (selection && body.trim()) { setPendingSelection(value); setOpen(true); return; }
    startSelection(value);
  }
  function startSelection(value) {
    setPendingSelection(null);
    setSelection({ ...value, id: crypto.randomUUID() }); setBody(''); setError(''); setOpen(true);
    requestAnimationFrame(() => input.current?.focus());
  }
  function cancel() {
    if (saving.current) return;
    setSelection(null); setBody(''); setPendingSelection(null); setError(''); setOpen(false);
  }
  async function save(event) {
    event.preventDefault();
    if (saving.current || !selection || !body.trim()) return;
    saving.current = true; setBusy(true); setError('');
    try {
      const { label, ...payload } = selection;
      onUpdated(await request('/annotations', { ...payload, body }));
      setSelection(null); setBody(''); setPendingSelection(null);
    } catch (cause) { setError(cause.message); }
    finally { saving.current = false; setBusy(false); }
  }
  async function changeStatus(annotation) {
    if (saving.current) return;
    saving.current = true; setBusy(true); setError('');
    try { onUpdated(await request('/annotations/status', { id: annotation.id, expected_revision: annotation.revision, status: annotation.status === 'resolved' ? 'active' : 'resolved' })); }
    catch (cause) { setError(cause.message); }
    finally { saving.current = false; setBusy(false); }
  }
  return <FeedbackContext.Provider value={{ annotate, annotations, show: () => setOpen(true) }}>
    <div className={`outreach-workspace${open ? ' has-feedback' : ''}`}><div className="outreach-workspace-main">{children}</div>
      {open ? <aside className="outreach-feedback-panel" aria-label="Outreach feedback"><div className="outreach-card-heading"><h2>Feedback</h2><button type="button" className="graph-button outreach-icon-button" aria-label="Close feedback" disabled={busy} onClick={() => setOpen(false)}><X size={16} /></button></div>
        {error ? <p role="alert" className="outreach-inline-error">{error}</p> : null}
        {pendingSelection ? <div className="outreach-conflict"><p>You have unsaved feedback. Keep it or replace it with the new selection?</p><div className="outreach-template-actions"><button type="button" className="graph-button" onClick={() => setPendingSelection(null)}>Keep feedback</button><button type="button" className="graph-button" onClick={() => startSelection(pendingSelection)}>Discard and annotate</button></div></div> : null}
        {selection ? <form onSubmit={save} className="outreach-editor-form" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } }}><p className="meta">{selection.label}</p><blockquote>{selection.quote}</blockquote><label className="outreach-field"><span>Feedback</span><textarea ref={input} rows={4} required maxLength={8000} value={body} disabled={busy} onChange={event => setBody(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); save(event); } }} /><span className="meta">Enter to save · Shift+Enter for a new line · Esc to cancel</span></label><div className="outreach-template-actions"><button type="button" className="graph-button" disabled={busy} onClick={cancel}>Cancel</button><button className="graph-button primary" disabled={busy || !body.trim()}>{busy ? 'Saving…' : 'Save feedback'}</button></div></form> : <p className="meta">Select text in a profile, template or message to add feedback.</p>}
        <div className="outreach-feedback-list">{[...annotations].reverse().map(annotation => <article key={annotation.id} className="outreach-feedback-item"><div className="outreach-card-heading"><strong>{annotation.target_type === 'prospect' ? 'Profile' : annotation.target_type === 'audience' ? 'Audience' : annotation.target_type === 'template' ? 'Template' : 'Message'}</strong><span className="meta">{annotation.status === 'resolved' ? 'Resolved' : 'Active'}</span></div><p className="meta">{recordLabel(annotation)}</p><blockquote>{annotation.quote}</blockquote><p>{annotation.body}</p><div className="outreach-card-heading"><span className="meta">v{annotation.target_revision} · {new Date(annotation.created_at).toLocaleDateString()}</span><button type="button" className="outreach-text-button" disabled={busy} onClick={() => changeStatus(annotation)}>{annotation.status === 'resolved' ? 'Reopen' : 'Resolve'}</button></div></article>)}</div>
        {!annotations.length && !selection ? <p className="meta">No feedback yet.</p> : null}
      </aside> : null}
    </div>
  </FeedbackContext.Provider>;
}

export function FeedbackButton() {
  const context = useContext(FeedbackContext);
  return <button type="button" className="graph-button" onClick={context.show}><MessageSquare size={15} />Feedback{context.annotations.filter(item => item.status === 'active').length ? ` (${context.annotations.filter(item => item.status === 'active').length})` : ''}</button>;
}

export function AnnotatedText({ text = '', type, record, field, label, className = '' }) {
  const context = useContext(FeedbackContext);
  const element = useRef(null);
  const [selectedRange, setSelectedRange] = useState(null);
  useEffect(() => {
    const dismiss = event => { if (event.key === 'Escape') setSelectedRange(null); };
    const clear = () => { const selection = window.getSelection(); if (!selection || selection.isCollapsed || !element.current?.contains(selection.anchorNode) || !element.current?.contains(selection.focusNode)) setSelectedRange(null); };
    const scroll = () => setSelectedRange(null);
    window.addEventListener('keydown', dismiss);
    document.addEventListener('selectionchange', clear);
    window.addEventListener('scroll', scroll, true);
    return () => { window.removeEventListener('keydown', dismiss); document.removeEventListener('selectionchange', clear); window.removeEventListener('scroll', scroll, true); };
  }, []);
  const annotations = context.annotations.filter(item => item.target_type === type && item.target_id === record.id && item.field === field);
  function begin(start, end) {
    context.annotate({ target_type: type, target_id: record.id, expected_revision: record.revision, field, source_text: text, quote: text.slice(start, end), start, end, label });
  }
  function capture() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !element.current) return;
    const range = selection.getRangeAt(0);
    if (!element.current.contains(range.startContainer) || !element.current.contains(range.endContainer)) return;
    const before = range.cloneRange(); before.selectNodeContents(element.current); before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length;
    const end = start + range.toString().length;
    if (text.slice(start, end).trim()) {
      const rect = range.getBoundingClientRect();
      setSelectedRange({ start, end, left: Math.min(window.innerWidth - 44, Math.max(8, rect.right - 28)), top: Math.max(8, rect.top - 36) });
    }
  }
  return <div className="outreach-annotatable"><p ref={element} className={className} onMouseUp={capture} onKeyUp={event => { if (event.key === 'Shift') capture(); }} tabIndex={0} aria-label={label}>{text}</p>{selectedRange ? <IconButton className="outreach-selection-comment" style={{ position: 'fixed', left: selectedRange.left, top: selectedRange.top, zIndex: 250, width: 30, height: 30 }} aria-label="Comment on selected text" title="Comment" onMouseDown={event => event.preventDefault()} onClick={() => { begin(selectedRange.start, selectedRange.end); setSelectedRange(null); }}><MessageSquare size={15} /></IconButton> : null}<div className="outreach-annotation-actions"><button type="button" className="outreach-text-button" disabled={!text} onClick={() => begin(0, text.length)}><MessageSquare size={12} />Add feedback</button>{annotations.length ? <button type="button" className="outreach-text-button" onClick={context.show}>{annotations.length} {annotations.length === 1 ? 'note' : 'notes'}{annotations.some(item => item.source_text !== text) ? ' · earlier text' : ''}</button> : null}</div></div>;
}

export function ApplicableFeedback({ items = [], defaultOpen = false, label = 'Writing feedback' }) {
  const active = items.filter(item => item.status !== 'resolved');
  if (!active.length) return null;
  return <details className="outreach-review-history" open={defaultOpen || undefined}><summary>{label} · {active.length}</summary>{active.map(item => <div key={item.id}><blockquote>{item.quote}</blockquote><p className="meta">{item.body}</p></div>)}</details>;
}
