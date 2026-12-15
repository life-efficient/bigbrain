import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  deletePageIndex,
  indexedSlugs,
  listPageSlugs,
  openDatabase,
  replaceLinksForPage,
  replacePageIndex,
  snapshotSqliteLinks,
  snapshotSqliteSearchIndex,
} from './db.js';
import { isAttachmentSidecarPath, isExcludedPath, matchesIncludeGlobs, shouldSkipSystemPath } from './file-selection.js';
import { isBrainProfileDocument } from './brain-profile.js';
import { planEmbeddings, generateEmbeddings, commitEmbeddings } from './embedding-index.js';
import { withDatabaseTransaction } from './database-transaction.js';
import { withWriterLock } from './content-writer.js';
import { embedTexts } from './openai.js';
import { extractLinks, parseMarkdownPage, slugFromPath } from './markdown.js';
import { latestTimelineDate } from './timeline.js';

export async function syncBrain({ config, apiKey = process.env.OPENAI_API_KEY, embedder = embedTexts, changedPaths = null } = {}) {
  const db = await openDatabase(config);
  try {
    const { pages, totals } = await withWriterLock(config, () => indexPages(db, config, changedPaths), 'index');
    return await refreshEmbeddings({ db, config, pages, totals, apiKey, embedder, partial: changedPaths !== null });
  } finally {
    await db.close?.();
  }
}

async function indexPages(db, config, changedPaths) {
  const partial = changedPaths !== null;
  const selected = partial ? await selectChangedPaths(config, changedPaths) : null;
  const files = selected ? selected.files : await collectMarkdownFiles(config);
  const knownSlugs = new Set();
  const pages = [];
  for (const fullPath of files) {
    const slug = slugFromPath(config.brainDir, fullPath);
    const fileStat = await fs.stat(fullPath);
    const raw = await fs.readFile(fullPath, 'utf8');
    if (slug === 'BRAIN' && isBrainProfileDocument(raw)) continue;
    const parsed = parseMarkdownPage(raw, slug);
    parsed.pageKind = isAttachmentSidecarPath(relativePath(config.brainDir, fullPath)) ? 'attachment' : 'canonical';
    parsed.path = fullPath;
    parsed.updatedAt = latestTimelineDate(parsed.timeline_entries) || fileStat.mtime.toISOString();
    parsed.contentHash = sha256(raw);
    parsed.links = extractLinks(raw, slug);
    knownSlugs.add(slug);
    pages.push(parsed);
  }
  if (partial) {
    // A one-page change only needs its outgoing destinations and the set of
    // changed paths. Keep the link edges of unaffected source pages intact.
    const destinations = new Set(pages.flatMap(page => page.links.map(link => link.toSlug)));
    for (const slug of selected.slugs) destinations.delete(slug);
    for (const slug of await indexedSlugs(db, destinations)) knownSlugs.add(slug);
    const totals = await withDatabaseTransaction(db, async tx => {
      for (const slug of selected.slugs) {
        if (!knownSlugs.has(slug)) await deletePageIndex(tx, slug);
      }
      for (const page of pages) {
        await replacePageIndex(tx, page);
        await replaceLinksForPage(tx, page.slug, page.links, knownSlugs);
      }
      for (const slug of selected.slugs) {
        if (tx.backend === 'postgres') await tx.query('UPDATE links SET is_resolved=$1 WHERE to_slug=$2', [knownSlugs.has(slug), slug]);
        else tx.raw.prepare('UPDATE links SET is_resolved=? WHERE to_slug=?').run(Number(knownSlugs.has(slug)), slug);
      }
      const sql = 'SELECT (SELECT count(*) FROM pages) AS pages, (SELECT count(*) FROM links) AS links';
      const counts = tx.backend === 'postgres' ? (await tx.query(sql)).rows[0] : tx.raw.prepare(sql).get();
      return { pages: Number(counts.pages), links: Number(counts.links) };
    });
    return { pages, totals };
  }
  for (const slug of await listPageSlugs(db)) if (!knownSlugs.has(slug)) await deletePageIndex(db, slug);
  const searchIndexSnapshot = await snapshotSqliteSearchIndex(db);
  const linkSnapshot = snapshotSqliteLinks(db);
  for (const [i, page] of pages.entries()) {
    await replacePageIndex(db, page, { searchIndexSnapshot });
    await replaceLinksForPage(db, page.slug, page.links, knownSlugs, { linkSnapshot });
    if (i % 25 === 24) await yieldToEventLoop();
  }
  return { pages, totals: { pages: pages.length, links: pages.reduce((sum, page) => sum + page.links.length, 0) } };
}

async function selectChangedPaths(config, paths) {
  if (!Array.isArray(paths)) throw new TypeError('changedPaths must be an array of Markdown paths.');
  const files = [];
  const slugs = new Set();
  for (const name of new Set(paths)) {
    const full = path.resolve(config.brainDir, name);
    const relative = relativePath(config.brainDir, full);
    if (!relative.endsWith('.md') || relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('Invalid changed page path.');
    const slug = slugFromPath(config.brainDir, full);
    if (slugs.has(slug)) continue;
    slugs.add(slug);
    if (shouldSkipSystemPath(relative) || !matchesIncludeGlobs(relative, config.includeGlobs)
      || (!isAttachmentSidecarPath(relative) && isExcludedPath(full, relative, config.excludeGlobs, config.tasksFile))) continue;
    let current = config.brainDir;
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      const stat = await fs.lstat(current).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat || stat.isSymbolicLink()) break;
      if (current === full && stat.isFile()) files.push(full);
    }
  }
  return { files, slugs };
}

async function refreshEmbeddings({ db, config, pages, totals, apiKey, embedder, partial }) {
  const embeddingSelection = {
    pages_scanned: pages.length,
    pages_unchanged: 0,
    pages_missing_embeddings: 0,
    pages_model_changed: 0,
    pages_content_changed: 0,
    pages_selected_for_embedding: 0,
  };
  const pagesNeedingEmbeddings = [];
  for (const page of pages) {
    const refresh = await planEmbeddings(db, page, config.openaiEmbeddingModel);
    await commitEmbeddings(db, refresh);
    if (!refresh.pending.length) {
      embeddingSelection.pages_unchanged += 1;
      continue;
    }
    if (refresh.reason === 'missing') embeddingSelection.pages_missing_embeddings += 1;
    if (refresh.reason === 'model_changed') embeddingSelection.pages_model_changed += 1;
    if (refresh.reason === 'content_changed') embeddingSelection.pages_content_changed += 1;
    pagesNeedingEmbeddings.push(refresh);
  }
  embeddingSelection.pages_selected_for_embedding = pagesNeedingEmbeddings.length;
  const embeddingsNeeded = pagesNeedingEmbeddings.reduce((sum, plan) => sum + plan.pending.length, 0);
  const maxEmbeddingPagesPerSync = Number.isInteger(config.maxEmbeddingPagesPerSync) && config.maxEmbeddingPagesPerSync > 0
    ? config.maxEmbeddingPagesPerSync
    : Number.POSITIVE_INFINITY;
  const inputLimit = config.maxEmbeddingInputsPerSync ?? 4000;
  const planSummary = { inputs: embeddingsNeeded, utf8_bytes: 0, by_kind: {} };
  for (const { pending } of pagesNeedingEmbeddings) {
    for (const { kind, text } of pending) {
      planSummary.by_kind[kind] = (planSummary.by_kind[kind] ?? 0) + 1;
      planSummary.utf8_bytes += Buffer.byteLength(text);
    }
  }
  const exceedsLimit = pagesNeedingEmbeddings.length > maxEmbeddingPagesPerSync || embeddingsNeeded > inputLimit;
  const embeddingBatchGuardTriggered = Boolean(apiKey && exceedsLimit);
  const warnings = [];
  if (exceedsLimit) {
    warnings.push(`Skipped embedding generation: ${pagesNeedingEmbeddings.length} page(s) and ${embeddingsNeeded} input(s) planned. Limits are max_embedding_pages_per_sync=${maxEmbeddingPagesPerSync} and max_embedding_inputs_per_sync=${inputLimit}.`);
  }
  const pagesAttemptedForEmbedding = apiKey && !embeddingBatchGuardTriggered ? pagesNeedingEmbeddings : [];

  let embeddingsGenerated = 0;
  const embeddingFailures = [];

  for (const plan of pagesAttemptedForEmbedding) {
    try {
      await generateEmbeddings(plan, embedder, apiKey);
      await commitEmbeddings(db, plan, { includeGenerated: true });
      embeddingsGenerated += plan.pending.length;
    } catch (error) {
      embeddingFailures.push({
        page_slug: plan.page.slug,
        embedding_count: plan.pending.length,
        chunk_count: plan.pending.length,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Do not retain every generated vector until the end of a backfill.
      for (const row of plan.pending) delete row.vector;
    }
  }

  const pagesWithFailedEmbeddings = embeddingFailures.length;
  const pagesWithGeneratedEmbeddings = pagesAttemptedForEmbedding.length - pagesWithFailedEmbeddings;
  const outstandingPagesNeedingEmbeddings = apiKey && !embeddingBatchGuardTriggered
    ? pagesWithFailedEmbeddings
    : pagesNeedingEmbeddings.length;
  const outstandingEmbeddings = apiKey && !embeddingBatchGuardTriggered
    ? embeddingsNeeded - embeddingsGenerated
    : embeddingsNeeded;

  return {
    partial,
    indexed_pages: pages.length,
    indexed_links: pages.reduce((sum, page) => sum + page.links.length, 0),
    embeddings_generated: pagesWithGeneratedEmbeddings,
    embedding_chunks_generated: embeddingsGenerated,
    embedding_pages_failed: pagesWithFailedEmbeddings,
    embedding_failures: embeddingFailures,
    warnings,
    used_embedding_model: apiKey ? config.openaiEmbeddingModel : null,
    embedding_selection: embeddingSelection,
    embedding_plan: planSummary,
    embedding_guard: {
      max_embedding_inputs_per_sync: inputLimit,
      max_embedding_pages_per_sync: Number.isFinite(maxEmbeddingPagesPerSync) ? maxEmbeddingPagesPerSync : null,
      triggered: embeddingBatchGuardTriggered,
      skipped_pages: embeddingBatchGuardTriggered ? pagesNeedingEmbeddings.length : 0,
      skipped_embeddings: embeddingBatchGuardTriggered ? embeddingsNeeded : 0,
      skipped_chunks: embeddingBatchGuardTriggered ? embeddingsNeeded : 0,
    },
    index_totals_after_sync: totals,
    outstanding_work: {
      pages_needing_embeddings: outstandingPagesNeedingEmbeddings,
      embeddings_pending: outstandingEmbeddings,
      embedding_chunks_pending: outstandingEmbeddings,
      pages_with_embedding_failures: pagesWithFailedEmbeddings,
      links_pending_indexing: 0,
    },
    run_work: {
      pages_embedded: pagesWithGeneratedEmbeddings,
      embeddings_created: embeddingsGenerated,
      embedding_chunks_created: embeddingsGenerated,
      pages_embedding_failed: pagesWithFailedEmbeddings,
      pages_embedding_skipped_by_guard: embeddingBatchGuardTriggered ? pagesNeedingEmbeddings.length : 0,
    },
  };
}

export { buildFullDocumentEmbeddingInput } from './embedding-payload.js';

async function collectMarkdownFiles(config) {
  const files = [];
  const brainDir = path.resolve(config.brainDir);
  const legacyTasksFile = config.tasksFile ? path.resolve(config.tasksFile) : null;

  await walk(brainDir, async (fullPath, relative) => {
    const normalizedRelative = relative.split(path.sep).join('/');
    if (!normalizedRelative.endsWith('.md')) return;
    if (!matchesIncludeGlobs(normalizedRelative, config.includeGlobs)) return;
    if (!isAttachmentSidecarPath(normalizedRelative)
      && isExcludedPath(fullPath, normalizedRelative, config.excludeGlobs, legacyTasksFile)) return;
    files.push(fullPath);
  });
  return files;
}

function relativePath(root, fullPath) {
  return path.relative(root, fullPath).split(path.sep).join('/');
}

async function walk(rootDir, onFile, relativeDir = '') {
  const current = relativeDir ? path.join(rootDir, relativeDir) : rootDir;
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const relative = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (shouldSkipSystemPath(relative)) continue;
      await walk(rootDir, onFile, relative);
      continue;
    }
    if (entry.isFile()) await onFile(path.join(rootDir, relative), relative);
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
