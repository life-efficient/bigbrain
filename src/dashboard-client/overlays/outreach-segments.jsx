import React, { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { normalizeOutreachSegments } from '../../bigbrain/overlays/outreach-segments.js';
import { IconButton } from '../components/icon-button.jsx';
import { Editor, EditorFooter, Field, useSubmit } from './outreach-controls.jsx';

export { matchesOutreachSegments as matchesSegments } from '../../bigbrain/overlays/outreach-segments.js';

const labelFor = key => key.replace(/[_-]+/g, ' ').replace(/^./, character => character.toUpperCase());

export function segmentRows(segments = {}) {
  return Object.entries(segments).map(([key, values], id) => ({ id, key, options: values.join('\n') }));
}

export function readSegmentRows(rows) {
  const segments = new Map();
  for (const row of rows) {
    const key = row.key.trim();
    const options = [...new Set(row.options.split('\n').map(value => value.trim()).filter(Boolean))];
    if (!key || !options.length) return { error: 'Give each dimension a name and at least one option.' };
    if (segments.has(key)) return { error: 'Each dimension needs a different name.' };
    segments.set(key, options);
  }
  try { return { segments: normalizeOutreachSegments(Object.fromEntries(segments)) }; }
  catch (error) { return { error: error.message }; }
}

export function SegmentDefinitions({ rows, onChange, disabled }) {
  function change(id, patch) {
    onChange(rows.map(row => row.id === id ? { ...row, ...patch } : row));
  }
  return <section className="outreach-segments" aria-label="Audience subsegments">
    <div className="outreach-card-heading"><strong>Subsegments</strong><button type="button" className="graph-button" disabled={disabled} onClick={() => onChange([...rows, { id: Math.max(-1, ...rows.map(row => row.id)) + 1, key: '', options: '' }])}><Plus size={14} />Add dimension</button></div>
    {rows.map((row, index) => <div key={row.id} className="outreach-segment-definition">
      <Field label={`Dimension ${index + 1}`}><input value={row.key} maxLength={60} placeholder="Location, title, or company" disabled={disabled} onChange={event => change(row.id, { key: event.target.value })} /></Field>
      <IconButton size="sm" title="Remove dimension" aria-label={`Remove dimension ${row.key || index + 1}`} disabled={disabled} onClick={() => onChange(rows.filter(item => item.id !== row.id))}><X size={14} /></IconButton>
      <Field label="Options, one per line"><textarea rows={3} value={row.options} disabled={disabled} onChange={event => change(row.id, { options: event.target.value })} /></Field>
    </div>)}
  </section>;
}

export function SegmentChoices({ segments, selected, onChange, disabled, label = 'Subsegments' }) {
  const dimensions = Object.entries(segments || {});
  if (!dimensions.length) return null;
  function toggle(key, option) {
    const current = Object.hasOwn(selected, key) ? selected[key] : [];
    const values = current.includes(option) ? current.filter(value => value !== option) : [...current, option];
    const next = { ...selected };
    if (values.length) next[key] = values;
    else delete next[key];
    onChange(next);
  }
  return <section className="outreach-segments" aria-label={label}>
    {dimensions.map(([key, options]) => <fieldset className="outreach-segment-options" key={key} disabled={disabled}>
      <legend>{labelFor(key)}</legend>
      <div>{options.map(option => <button key={option} className="graph-button" type="button" aria-pressed={Boolean(Object.hasOwn(selected, key) && selected[key].includes(option))} onClick={() => toggle(key, option)}>{option}</button>)}</div>
    </fieldset>)}
  </section>;
}

export function SegmentSummary({ values }) {
  const entries = Object.entries(values || {}).filter(([, options]) => options.length);
  return entries.length ? <dl className="outreach-criteria outreach-segment-summary">
    {entries.map(([key, options]) => <React.Fragment key={key}><dt>{labelFor(key)}</dt><dd>{options.join(' · ')}</dd></React.Fragment>)}
  </dl> : null;
}

export function SegmentAssignmentEditor({ record, segments, collection, onClose, onSaved, onReloaded, opener }) {
  const [revision, setRevision] = useState(record.revision);
  const [selected, setSelected] = useState(record.segment_values || {});
  const { saving, error, submit, savingRef, conflict, reloadLatest, notice } = useSubmit(onSaved);
  const reload = () => reloadLatest(collection, record.id, latest => {
    setRevision(latest.revision);
    setSelected(latest.segment_values || {});
  }, onReloaded);
  return <Editor title="Edit subsegments" description={record.name || record.person?.title || record.page_slug} onClose={onClose} saving={saving} savingRef={savingRef} opener={opener}>
    <form className="outreach-editor-form" onSubmit={event => {
      event.preventDefault();
      const segment_values = Object.fromEntries(Object.entries(segments).map(([key, options]) =>
        [key, (selected[key] || []).filter(value => options.includes(value))]).filter(([, options]) => options.length));
      submit(`/${collection}/segments`, { id: record.id, expected_revision: revision, segment_values });
    }}>
      <SegmentChoices segments={segments} selected={selected} onChange={setSelected} disabled={saving} />
      <EditorFooter error={error} saving={saving} conflict={conflict} onReload={reload} notice={notice} label="Save subsegments" />
    </form>
  </Editor>;
}
