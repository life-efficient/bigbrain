import path from 'node:path';
import { load as loadYaml, JSON_SCHEMA as YAML_JSON_SCHEMA } from 'js-yaml';

import { parseTimeline } from './timeline.js';

const TIMELINE_BOUNDARY_PATTERN = /\n---\n(?=\s*##\s+(?:Timeline|History)\b)|\n<!--\s*timeline\s*-->\s*/gi;
const TIMELINE_HEADING_PATTERN = /^##\s+(?:Timeline|History)\s*$/gim;

export function slugFromPath(brainDir, fullPath) {
  const relative = toPosix(path.relative(brainDir, fullPath));
  return relative.replace(/\.md$/i, '');
}

export function fullPathFromSlug(brainDir, slug) {
  return path.join(brainDir, `${slug}.md`);
}

export function inferTypeFromSlug(slug) {
  return slug.split('/')[0] || 'unknown';
}

export function parseMarkdownPage(markdown, slug) {
  const { frontmatter, body, hasFrontmatter } = parseFrontmatter(markdown);
  const boundaryMatches = [...body.matchAll(TIMELINE_BOUNDARY_PATTERN)];
  const separatorIndex = boundaryMatches[0]?.index ?? -1;
  const separator = boundaryMatches[0]?.[0] || '';
  const hasSeparator = separatorIndex >= 0;
  const compiledTruth = hasSeparator ? body.slice(0, separatorIndex).trim() : body.trim();
  const timeline = hasSeparator ? body.slice(separatorIndex + separator.length).trim() : '';
  const title = extractTitle(frontmatter, body, slug);
  const parsedTimeline = parseTimeline(timeline);
  return {
    slug,
    type: inferTypeFromSlug(slug),
    title,
    frontmatter,
    hasFrontmatter,
    hasSeparator,
    bodyContentMarkdown: body,
    compiledTruth,
    timeline,
    timeline_entries: parsedTimeline.entries,
    timeline_clean: parsedTimeline.clean,
    timelineBoundaryCount: boundaryMatches.length,
    timelineHeadingCount: body.match(TIMELINE_HEADING_PATTERN)?.length || 0,
    bodyMarkdown: markdown,
    bodyText: stripMarkdown(body),
    // `summary` is deliberately a first-class metadata field.  It is not
    // inferred from the body: a preview extracted from prose is useful as a
    // legacy fallback for search, but it is not the page's authored takeaway.
    summary: normalizeSummary(frontmatter.summary),
    legacySummary: extractSummary(compiledTruth),
  };
}

export function replaceTimelineSection(markdown, timelineBlock) {
  const { body, bodyStart } = splitMarkdownFrontmatter(markdown);
  const boundaryMatches = [...body.matchAll(TIMELINE_BOUNDARY_PATTERN)];
  const match = boundaryMatches[0];
  if (!match) throw new Error('Cannot replace timeline without a timeline boundary.');
  const separatorEnd = match.index + match[0].length;
  const prefix = markdown.slice(0, bodyStart + separatorEnd).replace(/\n+$/, '\n');
  return `${prefix}\n${String(timelineBlock || '').trim()}\n`;
}

export function extractLinks(markdown, currentSlug) {
  const links = [];
  const currentDir = path.posix.dirname(currentSlug);
  for (const match of markdown.matchAll(/\[([^\]]+)\]\((<[^<>\n]*>(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^\n]*?\)))?|[^)]+)\)/g)) {
    const [, label, target] = match;
    const resolved = resolveLinkTarget(target, currentDir);
    if (!resolved) continue;
    links.push({ linkText: label.trim(), targetRaw: target.trim(), toSlug: resolved.toSlug, kind: resolved.kind });
  }
  for (const match of markdown.matchAll(/\[\[([^[\]]+)\]\]/g)) {
    const target = match[1].trim().split('|')[0].trim();
    const resolved = resolveWikiTarget(target);
    if (!resolved) continue;
    links.push({ linkText: target, targetRaw: target, toSlug: resolved, kind: 'wikilink' });
  }
  const { frontmatter } = parseFrontmatter(markdown);
  const references = currentSlug.startsWith('deal_introductions/')
    ? [frontmatter.deal, ...(Array.isArray(frontmatter.parties) ? frontmatter.parties : [])]
    : currentSlug.startsWith('tasks/')
      ? [...(Array.isArray(frontmatter.source) ? frontmatter.source : []), ...(Array.isArray(frontmatter.waiting_on) ? frontmatter.waiting_on : [])]
      : [];
  for (const reference of references) {
    if (typeof reference !== 'string' || !/^(?:deals|deal_introductions|people|organizations|meetings|projects)\/[A-Za-z0-9][A-Za-z0-9_/-]*$/.test(reference)) continue;
    links.push({ linkText: reference, targetRaw: reference, toSlug: reference, kind: 'metadata' });
  }
  return dedupeLinks(links);
}

export function rewriteSlugLinksToRelative(markdown, currentSlug) {
  const currentDir = path.posix.dirname(currentSlug);
  return markdown
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label, target) => {
      const trimmed = target.trim();
      if (!looksCanonicalSlug(trimmed)) return full;
      return `[${label}](${relativeMarkdownTarget(currentDir, trimmed)})`;
    })
    .replace(/\[\[([^[\]]+)\]\]/g, (full, target) => {
      const trimmed = target.trim().split('|')[0].trim();
      if (!looksCanonicalSlug(trimmed)) return full;
      return `[${trimmed}](${relativeMarkdownTarget(currentDir, trimmed)})`;
    });
}

export function relativeMarkdownTarget(fromDir, targetSlug) {
  const relative = path.posix.relative(fromDir, `${targetSlug}.md`);
  return relative.startsWith('.') ? relative : `./${relative}`;
}

export function resolveMarkdownLink(currentSlug, target) {
  const resolved = resolveLinkTarget(target, path.posix.dirname(currentSlug));
  if (!resolved || resolved.kind !== 'markdown') return null;
  return resolved.toSlug;
}

function parseFrontmatter(markdown) {
  if (!markdown.startsWith('---\n')) return { frontmatter: {}, body: markdown, hasFrontmatter: false };
  const end = markdown.indexOf('\n---\n', 4);
  if (end < 0) return { frontmatter: {}, body: markdown, hasFrontmatter: false };
  return {
    frontmatter: parseSimpleYaml(markdown.slice(4, end)),
    body: markdown.slice(end + 5),
    hasFrontmatter: true,
  };
}

function splitMarkdownFrontmatter(markdown) {
  if (!markdown.startsWith('---\n')) return { body: markdown, bodyStart: 0 };
  const end = markdown.indexOf('\n---\n', 4);
  if (end < 0) return { body: markdown, bodyStart: 0 };
  return { body: markdown.slice(end + 5), bodyStart: end + 5 };
}

function parseSimpleYaml(raw) {
  const result = {};
  let scalarListKey = null;
  const lines = raw.split('\n');
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const listItem = trimmed.match(/^-\s+(.+)$/)?.[1]?.trim();
    if (scalarListKey && listItem && !/^[^'\"]+:\s*/.test(listItem)) {
      if (!Array.isArray(result[scalarListKey])) result[scalarListKey] = [];
      result[scalarListKey].push(parseYamlValue(listItem));
      continue;
    }
    scalarListKey = null;
    const index = trimmed.indexOf(':');
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (/^[>|][+-]?[1-9]?$/.test(value)) {
      const block = [line];
      while (lineIndex + 1 < lines.length && (!lines[lineIndex + 1].trim() || /^\s/.test(lines[lineIndex + 1]))) {
        block.push(lines[++lineIndex]);
      }
      result[key] = loadYaml(block.join('\n') + '\n', { schema: YAML_JSON_SCHEMA })[key];
    } else result[key] = parseYamlValue(value);
    if (!value) scalarListKey = key;
  }
  return result;
}

function parseYamlValue(value) {
  if (!value) return '';
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { /* Keep legacy quoted text fallback. */ }
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) return value.slice(1, -1);
  if (value === 'true') return true;
  if (value === 'false') return false;
  // Preserve dates, padded identifiers, and quoted values as strings. Only
  // finite decimal scalars that can be represented without integer loss are numbers.
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number))) return number;
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Preserve the existing compact YAML-like list syntax for values such as
      // [people, active], which are not valid JSON without quoted strings.
    }
    try {
      const parsed = loadYaml(value, { schema: YAML_JSON_SCHEMA });
      if (Array.isArray(parsed)) return parsed;
    } catch { /* Preserve legacy malformed compact-list fallback. */ }
    return value.slice(1, -1).split(',').map((item) => item.trim()).filter(Boolean);
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function extractTitle(frontmatter, body, slug) {
  if (typeof frontmatter.title === 'string' && frontmatter.title.trim()) return frontmatter.title.trim();
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading) return heading[1].trim();
  return slug.split('/').pop()?.replace(/-/g, ' ') || slug;
}

function extractSummary(compiledTruth) {
  return compiledTruth.split('\n').map((line) => line.trim()).find(Boolean) || '';
}

function normalizeSummary(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function stripMarkdown(value) {
  return value
    .replace(/^---[\s\S]*?---\n/, '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\[\[([^[\]]+)\]\]/g, '$1')
    .replace(/[`*_>#-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveLinkTarget(target, currentDir) {
  let trimmed = target?.trim();
  // CommonMark angle-wrapped destinations may contain spaces or parentheses.
  // Unwrap before scheme/anchor classification, retaining optional link titles
  // only in targetRaw, never as part of an internal path.
  const angleDestination = trimmed?.match(/^<([^<>\n]*)>(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^\n]*\)))?$/);
  if (angleDestination) trimmed = angleDestination[1];
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed)) return null;
  const withoutAnchor = trimmed.split('#')[0].trim();
  if (!withoutAnchor) return null;
  // Decode filename spaces and Unicode once, retaining encoded URI delimiters.
  // A malformed escape must not prevent the rest of a page from being indexed.
  let decoded = withoutAnchor;
  try { decoded = decodeURI(withoutAnchor); } catch { /* Keep the literal target. */ }
  if (looksCanonicalSlug(withoutAnchor.replace(/%[a-f0-9]{2}/gi, 'x'))) {
    const normalized = normalizeSlug(decoded);
    if (isAssetPath(normalized)) return { kind: 'asset', toSlug: normalized };
    return { kind: 'markdown', toSlug: stripMarkdownExtension(normalized) };
  }
  const resolved = path.posix.normalize(path.posix.join(currentDir, decoded));
  const normalized = stripLeadingCurrentDir(resolved);
  if (isAssetPath(normalized)) return { kind: 'asset', toSlug: normalized };
  return { kind: 'markdown', toSlug: stripMarkdownExtension(normalized) };
}

function resolveWikiTarget(target) {
  if (!looksCanonicalSlug(target)) return null;
  return stripMarkdownExtension(normalizeSlug(target));
}

function looksCanonicalSlug(value) {
  return /^[a-z0-9_-]+\/[a-z0-9_./-]+$/i.test(value) && !value.startsWith('../');
}

function normalizeSlug(value) {
  return value.replace(/^\/+/, '');
}

function stripLeadingCurrentDir(value) {
  return value.replace(/^\.\/+/, '');
}

function stripMarkdownExtension(value) {
  return value.replace(/\.md$/i, '');
}

function isAssetPath(value) {
  return /\.[a-z0-9]+$/i.test(value) && !/\.md$/i.test(value);
}

function dedupeLinks(links) {
  const seen = new Set();
  return links.filter((link) => {
    const key = `${link.kind}:${link.toSlug}:${link.linkText}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}
