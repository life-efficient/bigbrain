export function buildFullDocumentEmbeddingInput(page) {
  const title = String(page?.title || page?.slug || '').trim();
  const aliases = normalizeEmbeddingAliases(page?.frontmatter?.aliases);
  const body = normalizeEmbeddingBody(page?.bodyContentMarkdown);
  return [
    `Title: ${title || 'Untitled'}`,
    aliases.length > 0 ? `Aliases: ${aliases.join(', ')}` : null,
    `Content:\n${body || title || page?.slug || 'Untitled'}`,
  ].filter(Boolean).join('\n\n');
}

function normalizeEmbeddingAliases(value) {
  const aliases = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return [...new Set(aliases.map((alias) => String(alias).trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

function normalizeEmbeddingBody(value) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*<!--\s*bigbrain:timeline\b[\s\S]*?-->[ \t]*(?:\n|$)/gim, '')
    .trim();
}

// UTF-8 bytes conservatively bound the token count, even for dense scripts.
// Leave room for contextual headings and keep every passage independently usable.
function* splitBytes(text, budget) {
  let part = '';
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > budget) {
      const boundary = Math.max(part.lastIndexOf('\n'), part.lastIndexOf(' '));
      const cut = boundary > part.length / 2 ? boundary + 1 : part.length;
      yield part.slice(0, cut);
      part = part.slice(cut);
      bytes = Buffer.byteLength(part);
    }
    bytes += size;
    part += character;
  }
  if (part) yield part;
}

function sections(markdown) {
  const result = [];
  const headings = [];
  let lines = [];
  let fence;
  function flush() {
    const text = lines.join('\n').trim();
    if (text) result.push({ label: headings.filter(Boolean).join(' / ') || 'Overview', text });
    lines = [];
  }
  for (const line of markdown.split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/u)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && marker.startsWith(fence) && line.trim() === marker) fence = undefined;
    const heading = !fence && line.match(/^ {0,3}(#{1,6})\s+(.+)/u);
    if (heading) {
      flush();
      headings.length = heading[1].length - 1;
      headings.push(heading[2].trim());
    }
    lines.push(line);
  }
  flush();
  return result;
}

export function buildEmbeddingTree(page) {
  const full = buildFullDocumentEmbeddingInput(page);
  const large = Buffer.byteLength(full) > 8000;
  const body = normalizeEmbeddingBody(page.compiledTruth ?? page.bodyContentMarkdown);
  const blocks = sections(body);
  const title = 'Title: ' + (page.title || page.slug);
  const summary = normalizeEmbeddingBody(page.summary);
  const outline = blocks.map(({ label }) => label).join('\n');
  const root = large
    ? [title, normalizeEmbeddingAliases(page.frontmatter?.aliases).join(', '), summary, outline, body].filter(Boolean).join('\n\n')
    : full;
  const rows = [{ kind: large ? 'overview' : 'full_document', key: large ? 'overview' : 'full',
    text: large ? splitBytes(root, 8000).next().value : root }];
  const add = (kind, label, content) => {
    const prefix = splitBytes(title + '\n' + label, 600).next().value;
    for (const part of splitBytes(content, 3400)) {
      if (!part.trim()) continue;
      rows.push({ kind, text: prefix + '\n\n' + part });
    }
  };
  if (summary) add('page_summary', 'Summary', summary);
  if (large || Buffer.byteLength(full) > 1500 || blocks.length > 1 || page.timeline_entries?.length >= 3) {
    for (const block of blocks) {
      if (!large && !block.text.includes('\n') && /^#/.test(block.text)) continue;
      add('section', block.label, block.text);
    }
    const timeline = normalizeEmbeddingBody(page.timeline).replace(/^##\s+(Timeline|History)\s*\n/i, '');
    for (const entry of timeline.split(/\n(?=[-*]\s+)/)) add('timeline_entry', 'Timeline', entry);
  }
  return rows;
}
