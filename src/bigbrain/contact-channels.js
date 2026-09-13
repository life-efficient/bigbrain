import { z } from 'zod';

export const CONTACT_CHANNEL_FIELD = 'contact_channels';
export const CONTACT_CHANNEL_STATUSES = Object.freeze(['current', 'uncertain', 'stale', 'do_not_use']);
export const CONTACT_CHANNEL_CONFIDENCES = Object.freeze(['high', 'medium', 'low']);

const contactChannelSchema = z.object({
  type: z.string().trim().min(1).max(64),
  value: z.string().trim().min(1).max(2000),
  label: z.string().trim().min(1).max(120).optional(),
  scope: z.string().trim().min(1).max(64).optional(),
  status: z.enum(CONTACT_CHANNEL_STATUSES).optional(),
  confidence: z.enum(CONTACT_CHANNEL_CONFIDENCES).optional(),
  observed_at: z.string().trim().min(1).max(80).optional(),
  evidence_ref: z.string().trim().min(1).max(1000).optional(),
}).strict();

const contactChannelsSchema = z.array(contactChannelSchema).max(50);

export function normalizeContactChannel(value, { requireCurrent = false } = {}) {
  const parsed = contactChannelSchema.parse(value);
  const normalized = {
    type: parsed.type.toLowerCase(),
    value: parsed.value,
  };
  for (const key of ['label', 'scope', 'status', 'confidence', 'observed_at', 'evidence_ref']) {
    if (parsed[key] !== undefined) normalized[key] = parsed[key];
  }
  if (requireCurrent && normalized.status === 'do_not_use') {
    throw new Error('A contact channel being added must not have status do_not_use.');
  }
  return normalized;
}

export function normalizeContactChannels(value) {
  if (!Array.isArray(value)) throw new Error('contact_channels must be an array.');
  return contactChannelsSchema.parse(value).map((channel) => normalizeContactChannel(channel));
}

export function contactChannelIdentityKey(channel) {
  const normalized = normalizeContactChannel(channel);
  return `${normalized.type}:${normalizeContactChannelValue(normalized.type, normalized.value)}`;
}

export function upsertContactChannel(existing, incoming) {
  const current = normalizeContactChannels(existing ?? []);
  const next = normalizeContactChannel(incoming, { requireCurrent: true });
  const key = contactChannelIdentityKey(next);
  const index = current.findIndex((channel) => contactChannelIdentityKey(channel) === key);
  if (index < 0) return { changed: true, channels: [...current, next], channel: next };

  const merged = { ...current[index] };
  for (const field of ['label', 'scope', 'status', 'confidence', 'observed_at', 'evidence_ref']) {
    const observationIsNewer = field === 'observed_at'
      && next[field] !== undefined
      && merged[field] !== undefined
      && Number.isFinite(Date.parse(next[field]))
      && Number.isFinite(Date.parse(merged[field]))
      && Date.parse(next[field]) > Date.parse(merged[field]);
    if (next[field] !== undefined && (merged[field] === undefined || field === 'evidence_ref' || observationIsNewer)) {
      merged[field] = next[field];
    }
  }
  const channels = [...current];
  channels[index] = merged;
  return {
    changed: JSON.stringify(merged) !== JSON.stringify(current[index]),
    channels,
    channel: merged,
  };
}

function normalizeContactChannelValue(type, value) {
  const text = String(value).trim();
  if (type === 'email' || type === 'linkedin') return text.toLowerCase().replace(/\/+$/, '');
  if (type === 'phone' || type === 'whatsapp') return text.replace(/[^\d+]/g, '');
  return text.replace(/\s+/g, ' ').toLowerCase();
}
