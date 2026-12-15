import fs from 'node:fs/promises';
import path from 'node:path';

import { assertRevision, contentRevision } from './content-writer.js';
import { parseMarkdownPage, slugFromPath } from './markdown.js';
import { assertAllowedPagePath, createBrainPage, normalizePagePath, readBrainPage, updateBrainPage } from './page-ops.js';
import { findActiveMemberByPersonSlug, listActiveMembers, memberMapByPersonSlug, resolveActorMember } from './members.js';
import { timelineText } from './timeline.js';

const TASK_STATUSES = ['open', 'in_progress', 'waiting', 'done', 'archived'];
const TASK_PRIORITIES = ['p0', 'p1', 'p2', 'p3'];
const TASK_READINESS = ['underspecified', 'ready'];
const TASK_EXECUTION_MODES = ['agent', 'user', 'interactive'];
const COMPLETION_HANDOFF_ERROR = 'Completing a task requires a completion handoff: either Next task: tasks/<slug> or No successor task needed: <reason>.';

export async function listTaskPages({ config, db, assignee = null, status = null, priority = null, readiness = null, executionMode = null, actor = null, memberResolution = {} } = {}) {
  const members = await listActiveMembers(db);
  const memberMap = memberMapByPersonSlug(members);
  const assigneeMember = await resolveAssigneeFilter({ db, assignee, actor, memberResolution });
  const hasAssigneeFilter = assignee !== null && assignee !== undefined && String(assignee).trim() !== '';
  const normalizedStatus = status ? normalizeStatus(status) : null;
  const normalizedPriority = priority ? normalizePriority(priority) : null;
  const normalizedReadiness = readiness ? normalizeReadiness(readiness) : null;
  const normalizedExecutionMode = executionMode ? normalizeExecutionMode(executionMode) : null;
  const tasks = await readTaskPages(config, memberMap);
  return tasks
    .filter((task) => !hasAssigneeFilter || task.assignee_slugs.includes(assigneeMember.person_slug))
    .filter((task) => !normalizedStatus || task.status === normalizedStatus)
    .filter((task) => !normalizedPriority || task.priority === normalizedPriority)
    .filter((task) => !normalizedReadiness || task.readiness === normalizedReadiness)
    .filter((task) => !normalizedExecutionMode || task.execution_mode === normalizedExecutionMode)
    .sort(compareTasks);
}

export async function getTaskPage({ config, db, path: taskPath } = {}) {
  const relative = normalizeTaskPagePath(taskPath);
  const page = await readBrainPage({ config, pagePath: relative });
  return decorateTaskPage(page, memberMapByPersonSlug(await listActiveMembers(db)));
}

export async function listTaskSummaries({
  config,
  db,
  assignee = null,
  statuses = ['in_progress', 'open'],
  priority = null,
  readiness = null,
  executionMode = null,
  limit = 20,
  cursor = 0,
  actor = null,
  memberResolution = {},
} = {}) {
  const normalizedStatuses = normalizeStatusList(statuses, ['in_progress', 'open']);
  const tasks = await listTaskPages({
    config,
    db,
    assignee,
    priority,
    readiness,
    executionMode,
    actor,
    memberResolution,
  });
  const matching = tasks
    .filter((task) => normalizedStatuses.includes(task.status))
    .sort(compareSnapshotTasks);
  const page = paginate(matching, { limit, cursor });
  return {
    tasks: page.items.map(compactTaskSummary),
    total: matching.length,
    next_cursor: page.nextCursor,
    generated_at: new Date().toISOString(),
  };
}

export async function auditTaskHygiene({
  config,
  db,
  assignee = null,
  statuses = ['in_progress', 'open', 'waiting'],
  staleDays = 30,
  limit = 50,
  cursor = 0,
  actor = null,
  memberResolution = {},
  now = new Date(),
} = {}) {
  const normalizedStatuses = normalizeStatusList(statuses, ['in_progress', 'open', 'waiting']);
  const normalizedStaleDays = normalizePositiveInteger(staleDays, 30, 3650, 'stale_days');
  const currentTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(currentTime)) throw new Error('now must be a valid date.');
  const tasks = await listTaskPages({
    config,
    db,
    assignee,
    actor,
    memberResolution,
  });
  const findings = tasks
    .filter((task) => normalizedStatuses.includes(task.status))
    .map((task) => hygieneFinding(task, { currentTime, staleDays: normalizedStaleDays }))
    .filter(Boolean)
    .sort((a, b) => hygieneSeverity(b) - hygieneSeverity(a) || compareSnapshotTasks(a, b));
  const page = paginate(findings, { limit, cursor });
  return {
    findings: page.items,
    total: findings.length,
    next_cursor: page.nextCursor,
    stale_days: normalizedStaleDays,
    generated_at: new Date(currentTime).toISOString(),
    mutating: false,
  };
}

export async function createTaskPage({
  config,
  beforeWrite,
  db,
  title,
  body,
  assignees = [],
  status = 'open',
  priority = 'p3',
  readiness = 'underspecified',
  executionMode = 'agent',
  source = [],
  waitingOn = [],
  path: taskPath = null,
  timelineEntry = null,
  timelineEntries = null,
  timelineProvenance = null,
  timelineSignificance = null,
  frontmatterValues = {},
  actor = null,
  memberResolution = {},
} = {}) {
  const normalizedTitle = requireNonEmpty(title, 'title');
  const assigneeSlugs = await normalizeAndValidateAssignees(db, assignees, actor, memberResolution);
  const normalizedStatus = normalizeStatus(status);
  const normalizedPriority = normalizePriority(priority);
  const normalizedReadiness = normalizeReadiness(readiness);
  const normalizedExecutionMode = normalizeExecutionMode(executionMode);
  const sourceSlugs = normalizeSlugList(source);
  const normalizedBody = requireNonEmpty(body, 'body');
  assertCompletionHandoff({
    nextStatus: normalizedStatus,
    previousStatus: null,
    timelineEntry: timelineEntries ?? timelineEntry,
  });
  const slug = taskPath ? normalizeTaskSlug(taskPath) : `tasks/${slugify(normalizedTitle)}`;
  const page = await createBrainPage({
    config,
    beforeWrite,
    pagePath: slug,
    title: normalizedTitle,
    body: normalizedBody,
    timelineEntry: timelineEntry || 'Task created.',
    timelineEntries,
    timelineProvenance,
    timelineSignificance,
    frontmatter: {
      type: 'task',
      status: normalizedStatus,
      priority: normalizedPriority,
      readiness: normalizedReadiness,
      execution_mode: normalizedExecutionMode,
      assignees: assigneeSlugs,
      source: sourceSlugs,
      waiting_on: waitingOn,
      ...frontmatterValues,
    },
  });
  return decorateTaskPage(page, memberMapByPersonSlug(await listActiveMembers(db)));
}

export async function updateTaskPage({
  config,
  beforeWrite,
  expectedRevision,
  title,
  db,
  path: taskPath,
  body = null,
  status = null,
  priority = null,
  readiness = null,
  executionMode = null,
  assignees = null,
  source = null,
  waitingOn = null,
  timelineEntry = null,
  timelineEntries = null,
  timelineProvenance = null,
  timelineSignificance = null,
  frontmatterValues = {},
  actor = null,
  memberResolution = {},
} = {}) {
  const relative = normalizeTaskPagePath(taskPath);
  const existing = await readBrainPage({ config, pagePath: relative });
  assertRevision(expectedRevision, existing.revision);
  const parsed = parseMarkdownPage(existing.markdown, relative.replace(/\.md$/i, ''));
  const previousStatus = normalizeStatus(parsed.frontmatter.status || 'open');
  const statusProvided = status !== null && status !== undefined;
  const normalizedStatus = statusProvided ? normalizeStatus(status) : previousStatus;
  assertCompletionHandoff({
    nextStatus: normalizedStatus,
    previousStatus,
    timelineEntry: timelineEntries ?? timelineEntry,
    isExplicitStatusChange: statusProvided,
  });
  const frontmatterPatch = {
    status: normalizedStatus,
    priority: priority === null || priority === undefined ? normalizePriority(parsed.frontmatter.priority || 'p3') : normalizePriority(priority),
    readiness: readiness === null || readiness === undefined ? normalizeReadiness(parsed.frontmatter.readiness || 'underspecified') : normalizeReadiness(readiness),
    execution_mode: executionMode === null || executionMode === undefined ? normalizeExecutionMode(parsed.frontmatter.execution_mode || 'agent') : normalizeExecutionMode(executionMode),
  };
  if (assignees !== null && assignees !== undefined) {
    frontmatterPatch.assignees = await normalizeAndValidateAssignees(db, assignees, actor, memberResolution);
  } else {
    frontmatterPatch.assignees = normalizeSlugList(parsed.frontmatter.assignees);
  }
  if (source !== null && source !== undefined) {
    frontmatterPatch.source = normalizeSlugList(source);
  } else if (parsed.frontmatter.source !== undefined) {
    frontmatterPatch.source = normalizeSlugList(parsed.frontmatter.source);
  }
  if (waitingOn !== null && waitingOn !== undefined) frontmatterPatch.waiting_on = waitingOn;
  Object.assign(frontmatterPatch, frontmatterValues || {});
  if (title !== undefined) frontmatterPatch.title = requireNonEmpty(title, 'title');

  const nextBody = body === null || body === undefined ? parsed.compiledTruth : requireNonEmpty(body, 'body');
  const page = await updateBrainPage({
    config,
    beforeWrite,
    expectedRevision: existing.revision,
    pagePath: relative,
    compiledTruth: nextBody,
    timelineEntry: timelineEntries ?? timelineEntry ?? 'Task updated.',
    timelineProvenance,
    timelineSignificance,
    frontmatterValues: frontmatterPatch,
  });
  return decorateTaskPage(page, memberMapByPersonSlug(await listActiveMembers(db)));
}

export async function resolveAssigneeFilter({ db, assignee, actor, memberResolution = {} } = {}) {
  const normalized = String(assignee || '').trim();
  if (!normalized || normalized === 'all') return null;
  if (normalized === 'me') {
    const member = await resolveActorMember(db, actor, memberResolution);
    if (!member) throw new Error('The authenticated user is not an active member, so assignee=me cannot be resolved.');
    return member;
  }
  const member = await findActiveMemberByPersonSlug(db, normalized);
  if (!member) throw new Error(`Assignee is not an active member: ${normalized}`);
  return member;
}

async function readTaskPages(config, memberMap) {
  const taskDir = path.join(config.brainDir, 'tasks');
  const files = await listMarkdownFiles(taskDir).catch(error => {
    if (error.code === 'ENOENT' && error.path === taskDir) return [];
    throw error;
  });
  const pages = [];
  for (const fullPath of files) {
    if (isTaskDocumentationFile(fullPath)) continue;
    const raw = await fs.readFile(fullPath, 'utf8');
    const slug = slugFromPath(config.brainDir, fullPath);
    const parsed = parseMarkdownPage(raw, slug);
    const stat = await fs.stat(fullPath);
    pages.push({ ...decorateParsedTask(parsed, memberMap, stat.mtime.toISOString()), revision: contentRevision(raw) });
  }
  return pages;
}

async function listMarkdownFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await listMarkdownFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(fullPath);
  }
  return files;
}

function isTaskDocumentationFile(fullPath) {
  const basename = path.basename(fullPath).toLowerCase();
  return basename === 'readme.md' || basename === 'filing.md';
}

async function normalizeAndValidateAssignees(db, assignees, actor = null, memberResolution = {}) {
  const slugs = normalizeSlugList(assignees);
  if (!slugs.length) return [];
  const validated = [];
  for (const slug of slugs) {
    const member = slug === 'me' ? await resolveActorMember(db, actor, memberResolution) : await findActiveMemberByPersonSlug(db, slug);
    if (!member) throw new Error(`Task assignee is not an active member: ${slug}`);
    validated.push(member.person_slug);
  }
  return Array.from(new Set(validated));
}

function decorateTaskPage(page, memberMap) {
  const parsed = parseMarkdownPage(page.markdown, page.slug);
  return { ...decorateParsedTask(parsed, memberMap, null, page.path), revision: page.revision };
}

function decorateParsedTask(parsed, memberMap, updatedAt = null, pagePath = null) {
  const assigneeSlugs = normalizeSlugList(parsed.frontmatter.assignees);
  const status = normalizeStatus(parsed.frontmatter.status || 'open');
  return {
    path: pagePath || `${parsed.slug}.md`,
    slug: parsed.slug,
    title: parsed.title,
    status,
    readiness: normalizeReadiness(parsed.frontmatter.readiness || 'underspecified'),
    execution_mode: normalizeExecutionMode(parsed.frontmatter.execution_mode || 'agent'),
    completed: status === 'done' || status === 'archived',
    priority: normalizePriority(parsed.frontmatter.priority || 'p3'),
    due: normalizeDateValue(parsed.frontmatter.due),
    assignee_slugs: assigneeSlugs,
    assignees: assigneeSlugs.map((slug) => memberMap.get(slug)).filter(Boolean),
    invalid_assignees: assigneeSlugs.filter((slug) => !memberMap.has(slug)),
    source_slugs: normalizeSlugList(parsed.frontmatter.source),
    waiting_on: normalizeSlugList(parsed.frontmatter.waiting_on),
    body: parsed.compiledTruth,
    timeline: parsed.timeline,
    timeline_entries: parsed.timeline_entries,
    markdown: parsed.bodyContentMarkdown,
    updated_at: updatedAt,
  };
}

function compactTaskSummary(task) {
  const openQuestions = openQuestionsMetadata(task.body);
  return {
    slug: task.slug,
    revision: task.revision,
    title: task.title,
    status: task.status,
    readiness: task.readiness,
    execution_mode: task.execution_mode,
    priority: task.priority,
    due: task.due,
    assignee_slugs: task.assignee_slugs,
    open_questions_state: openQuestions.state,
    open_question_count: openQuestions.count,
    has_substantive_open_questions: openQuestions.state === 'missing'
      ? null
      : openQuestions.state === 'present',
    updated_at: task.updated_at,
  };
}

function openQuestionsMetadata(body) {
  const lines = String(body || '').split('\n');
  const headingIndex = lines.findIndex((line) => /^##\s+Open Questions\s*$/i.test(line.trim()));
  if (headingIndex < 0) return { state: 'missing', count: null };
  const section = [];
  for (const line of lines.slice(headingIndex + 1)) {
    if (/^##\s+/.test(line.trim())) break;
    section.push(line);
  }
  const normalized = section.join('\n')
    .replace(/^\s*[-*]\s*/gm, '')
    .replace(/^\s*\[[ xX]\]\s*/gm, '')
    .trim();
  if (!normalized || /^(?:none|none at present|no open questions|n\/a|not applicable)[.!]?\s*$/i.test(normalized)) {
    return { state: 'none', count: 0 };
  }
  const count = section
    .map((line) => line.replace(/^\s*[-*]\s*/, '').replace(/^\s*\[[ xX]\]\s*/, '').trim())
    .filter(Boolean)
    .length;
  return { state: 'present', count: Math.max(1, count) };
}

function hygieneFinding(task, { currentTime, staleDays }) {
  const signals = [];
  const ageDays = task.updated_at
    ? Math.max(0, Math.floor((currentTime - Date.parse(task.updated_at)) / 86_400_000))
    : null;
  if (task.due && Date.parse(`${task.due}T23:59:59.999Z`) < currentTime) signals.push('overdue');
  if (!task.assignee_slugs.length) signals.push('unassigned');
  if (task.invalid_assignees.length) signals.push('invalid_assignee');
  if (ageDays !== null && ageDays >= staleDays) {
    if (task.status === 'in_progress') signals.push('stale_in_progress');
    if (task.status === 'open') signals.push('backlogged_open');
    if (task.status === 'waiting') signals.push('stale_waiting');
    if (task.readiness === 'underspecified') signals.push('underspecified_backlog');
  }
  if (!signals.length) return null;
  return {
    ...compactTaskSummary(task),
    age_days: ageDays,
    signals,
  };
}

function hygieneSeverity(finding) {
  const weights = {
    overdue: 5,
    invalid_assignee: 4,
    stale_in_progress: 3,
    stale_waiting: 2,
    backlogged_open: 1,
    underspecified_backlog: 1,
    unassigned: 1,
  };
  return finding.signals.reduce((total, signal) => total + (weights[signal] || 0), 0);
}

function normalizeTaskSlug(value) {
  const normalized = normalizeTaskPagePath(value).replace(/\.md$/i, '');
  return normalized;
}

function normalizeTaskPagePath(value) {
  const relative = normalizePagePath(value);
  assertAllowedPagePath(relative);
  if (!relative.startsWith('tasks/')) throw new Error('Task path must live under tasks/.');
  return relative;
}

function normalizeSlugList(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return values
    .map((entry) => String(entry).trim().replace(/^['"]|['"]$/g, '').replace(/\.md$/i, ''))
    .filter(Boolean);
}

function normalizeStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!TASK_STATUSES.includes(normalized)) {
    throw new Error(`Invalid task status: ${value}. Expected one of ${TASK_STATUSES.join(', ')}.`);
  }
  return normalized;
}

function normalizePriority(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!TASK_PRIORITIES.includes(normalized)) {
    throw new Error(`Invalid task priority: ${value}. Expected one of ${TASK_PRIORITIES.join(', ')}.`);
  }
  return normalized;
}

function normalizeReadiness(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!TASK_READINESS.includes(normalized)) {
    throw new Error(`Invalid task readiness: ${value}. Expected one of ${TASK_READINESS.join(', ')}.`);
  }
  return normalized;
}

function normalizeExecutionMode(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!TASK_EXECUTION_MODES.includes(normalized)) {
    throw new Error(`Invalid task execution_mode: ${value}. Expected one of ${TASK_EXECUTION_MODES.join(', ')}.`);
  }
  return normalized;
}

function normalizeStatusList(value, fallback) {
  const values = Array.isArray(value) ? value : value === null || value === undefined ? fallback : [value];
  const normalized = Array.from(new Set(values.map(normalizeStatus)));
  if (!normalized.length) throw new Error('statuses must include at least one task status.');
  return normalized;
}

function normalizePositiveInteger(value, fallback, maximum, fieldName) {
  const normalized = value === null || value === undefined ? fallback : Number(value);
  if (!Number.isInteger(normalized) || normalized < 1 || normalized > maximum) {
    throw new Error(`${fieldName} must be an integer between 1 and ${maximum}.`);
  }
  return normalized;
}

function paginate(items, { limit, cursor }) {
  const normalizedLimit = normalizePositiveInteger(limit, 20, 100, 'limit');
  const normalizedCursor = cursor === null || cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(normalizedCursor) || normalizedCursor < 0) {
    throw new Error('cursor must be a non-negative integer.');
  }
  const selected = items.slice(normalizedCursor, normalizedCursor + normalizedLimit);
  const nextCursor = normalizedCursor + selected.length < items.length
    ? normalizedCursor + selected.length
    : null;
  return { items: selected, nextCursor };
}

function assertCompletionHandoff({
  nextStatus,
  previousStatus = null,
  timelineEntry,
  isExplicitStatusChange = true,
} = {}) {
  if (!isExplicitStatusChange || !isTerminalTaskStatus(nextStatus)) return;
  if (isTerminalTaskStatus(previousStatus)) return;
  const entry = timelineText(timelineEntry);
  if (!hasCompletionHandoff(entry)) throw new Error(COMPLETION_HANDOFF_ERROR);
}

function isTerminalTaskStatus(status) {
  return status === 'done' || status === 'archived';
}

function hasCompletionHandoff(text) {
  const value = String(text || '');
  return /\bNext task:\s+tasks\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\b/i.test(value)
    || /\bNo successor task needed:\s+\S.+/i.test(value);
}

function normalizeDateValue(value) {
  const text = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function compareTasks(a, b) {
  return priorityRank(a.priority) - priorityRank(b.priority)
    || dueSortValue(a.due) - dueSortValue(b.due)
    || String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    || a.slug.localeCompare(b.slug);
}

function compareSnapshotTasks(a, b) {
  return statusRank(a.status) - statusRank(b.status) || compareTasks(a, b);
}

function statusRank(status) {
  return { in_progress: 0, open: 1, waiting: 2, done: 3, archived: 4 }[status] ?? 5;
}

function priorityRank(priority) {
  return { p0: 0, p1: 1, p2: 2, p3: 3 }[priority] ?? 3;
}

function dueSortValue(due) {
  return due ? Date.parse(`${due}T00:00:00Z`) : Number.MAX_SAFE_INTEGER;
}

function slugify(value) {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `task-${Date.now()}`;
}

function requireNonEmpty(value, fieldName) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${fieldName} is required.`);
  return text;
}
