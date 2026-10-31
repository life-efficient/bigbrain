import { createPortal } from 'react-dom';
import React, { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { RotateCcw, X } from 'lucide-react';

const API = '/api/overlays/outreach';

export async function request(path = '', input) {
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

export function useSubmit(onSaved) {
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

export function Editor({ title, description, saving, savingRef, onClose, opener, children }) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !savingRef.current) onClose(); }}>
    <Dialog.Portal container={document.querySelector('.page-shell') || document.body}>
      <Dialog.Overlay className="outreach-modal-backdrop" />
      <Dialog.Content className="outreach-modal" onPointerDownOutside={event => event.preventDefault()} onEscapeKeyDown={event => { if (savingRef.current || document.querySelector('.outreach-modal [role="listbox"][data-state="open"]')) event.preventDefault(); }} onCloseAutoFocus={event => { event.preventDefault(); requestAnimationFrame(() => { const target = opener.current?.isConnected ? opener.current : document.querySelector('.outreach-tabs [aria-selected="true"]'); target?.focus(); }); }}>
        <div className="outreach-modal-head"><Dialog.Title>{title}</Dialog.Title><Dialog.Close className="graph-button outreach-icon-button" disabled={saving} aria-label="Close dialog"><X size={18} /></Dialog.Close></div>
        <Dialog.Description className="outreach-modal-description">{description}</Dialog.Description>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
export function EditorFooter({ saving, error, disabled, label, conflict = false, onReload, notice }) {
  return <>{error ? <p className="outreach-inline-error" role="alert">{error}</p> : null}
    {conflict && onReload ? <div className="outreach-conflict"><p>Your draft is kept. Reloading replaces it with the latest saved version.</p><button type="button" className="graph-button" disabled={saving} onClick={onReload}><RotateCcw size={14} />Reload latest</button></div> : null}
    {notice ? <p className="meta" role="status">{notice}</p> : null}
    <div className="outreach-modal-footer"><Dialog.Close asChild><button type="button" className="graph-button" disabled={saving}>Cancel</button></Dialog.Close><button type="submit" className="graph-button primary" disabled={saving || disabled || conflict}>{saving ? 'Saving…' : label}</button></div></>;
}

export function Field({ label, children }) { return <label className="outreach-field"><span>{label}</span>{children}</label>; }
export function safeUrl(value) { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; } }
export function formatDate(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'date unavailable' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }

export function HeaderFilters({ container, children }) {
  return container ? createPortal(children, container) : null;
}
