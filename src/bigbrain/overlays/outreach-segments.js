const MAX_DIMENSIONS = 20;
const MAX_VALUES = 100;
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

export const outreachSegmentsSchema = {
  type: 'object',
  maxProperties: MAX_DIMENSIONS,
  additionalProperties: { type: 'array', maxItems: MAX_VALUES, items: { type: 'string', minLength: 1, maxLength: 160 } },
};

export function normalizeOutreachSegments(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('Provide subsegments as a map of dimensions to value lists.');
  const entries = Object.entries(input);
  if (entries.length > MAX_DIMENSIONS) throw invalid('Provide up to 20 subsegment dimensions.');
  return Object.fromEntries(entries.map(([dimension, values]) => {
    if (!/^[a-zA-Z][a-zA-Z0-9 _-]{0,59}$/.test(dimension) || ['constructor', 'prototype'].includes(dimension) || dimension !== dimension.trim()) {
      throw invalid('Use a dimension name of up to 60 letters, digits, spaces, underscores or hyphens, starting with a letter.');
    }
    if (!Array.isArray(values) || values.length > MAX_VALUES || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 160)) {
      throw invalid('Each subsegment dimension must have a list of up to 100 nonempty values.');
    }
    return [dimension, [...new Set(values.map(value => value.trim()))]];
  }).filter(([, values]) => values.length));
}

export function validateOutreachSegmentValues(input, definitions = {}) {
  const values = normalizeOutreachSegments(input);
  for (const [dimension, selected] of Object.entries(values)) {
    if (!Object.hasOwn(definitions, dimension) || selected.some(value => !definitions[dimension].includes(value))) {
      throw invalid(`Choose configured values for the ${dimension} subsegment.`);
    }
  }
  return values;
}

export function matchesOutreachSegments(values = {}, filters = {}) {
  return Object.entries(filters).every(([dimension, selected]) =>
    !selected.length || (Object.hasOwn(values, dimension) && selected.some(value => values[dimension].includes(value))));
}

export function isActiveOutreachAudience(audience) {
  return audience?.status === 'active' || audience?.status === 'priority';
}
