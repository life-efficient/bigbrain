import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { initializeBrainHome, loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { metricGlossary } from './eval-metrics.js';
import {
  DEFAULT_RANKING_POLICY,
  RANKING_EXPERIMENT_POLICIES,
  RETRIEVAL_ABLATION_ARMS,
  normalizeRankingExperimentPolicy,
  normalizeRetrievalAblationArm,
  searchBrain,
} from './search.js';
import { syncBrain } from './sync.js';

const DEFAULT_LIMIT = 5;
const DEFAULT_MODE = 'conservative';
const DEFAULT_REPLAY_K = 3;
export const DEFAULT_RETRIEVAL_ABLATION_ARMS = Object.freeze(Object.keys(RETRIEVAL_ABLATION_ARMS));
export const DEFAULT_RANKING_EXPERIMENT_POLICIES = Object.freeze(Object.keys(RANKING_EXPERIMENT_POLICIES));
const QUALITY_FAMILIES = Object.freeze([
  'title-substring',
  'generic-to-named',
  'alias-synonym',
  'multi-chunk-dilution',
  'short-vs-rich',
  'graph-relationship',
  'hard-negative',
]);

const DEFAULT_GATES = Object.freeze({
  'title-substring': { hit_at_1_rate: 0.95 },
  'multi-chunk-dilution': { hit_at_3_rate: 1 },
  'alias-synonym': { hit_at_1_rate: 0.98 },
});

const SOFT_GATES = Object.freeze({
  'generic-to-named': { hit_at_3_rate: 0.8 },
  'short-vs-rich': { hit_at_3_rate: 0.8 },
  'graph-relationship': { hit_at_3_rate: 0.8 },
  'hard-negative': { negative_clean_rate: 0.8 },
});

const FIXTURE_PAGES = [
  {
    path: 'people/aurora-vale.md',
    markdown: `---
title: Aurora Vale
aliases: [AV Lead]
---
# Aurora Vale

Aurora Vale owns the Lumen Orchard partner process.
`,
  },
  {
    path: 'projects/lumen-orchard.md',
    markdown: `---
title: Lumen Orchard
aliases: Light Grove
---
# Lumen Orchard

Lumen Orchard is the canonical operating project for the partner launch.
Aurora Vale is the project owner.
`,
  },
  {
    path: 'deals/lumen-orchard-process-status.md',
    markdown: `---
title: Lumen Orchard Process Status
---
# Lumen Orchard Process Status

The current state with Aurora Vale and Rowan Pike is a monthly preparation cycle before a broader partner process.
Next step is to review buyer priorities and confirm the next check-in.
`,
  },
  {
    path: 'people/rowan-pike.md',
    markdown: `---
title: Rowan Pike
---
# Rowan Pike

Rowan Pike is involved in the Lumen Orchard process discussions.
`,
  },
  {
    path: 'projects/cinder-canvas.md',
    markdown: `---
title: Cinder Canvas
---
# Cinder Canvas

Cinder Canvas is the canonical operating project page for the app workstream.
`,
  },
  {
    path: 'concepts/cinder-proposal-notes.md',
    markdown: `---
title: Cinder Proposal Notes
---
# Cinder Proposal Notes

Notes from proposal drafting for the Cinder Canvas app.
`,
  },
  {
    path: 'tasks/current-priorities.md',
    markdown: `---
title: Current Priorities
---
# Current Priorities

Next on my TODO list is to review the buyer priorities, tighten the website copy, and follow up on the app proposal.
`,
  },
  {
    path: 'organizations/ember-ai.md',
    markdown: `---
title: Ember AI
---
# Ember AI

I mention Ember AI recently in advisory discussions as a reference point for AI implementation services.
`,
  },
  {
    path: 'projects/seed-stage-advisory.md',
    markdown: `---
title: Seed-Stage Advisory
---
# Seed-Stage Advisory

Seed-stage companies I have advised include software, education, and workflow startups at the early operating stage.
`,
  },
  {
    path: 'concepts/solarium.md',
    markdown: `---
title: Solarium
aliases: [Sun Room]
---
# Solarium

Canonical concept page for the sun room.
`,
  },
  {
    path: 'notes/room-naming-mention.md',
    markdown: `---
title: Room Naming Mention
---
# Room Naming Mention

A passing note about room naming without canonical concept evidence.
`,
  },
  {
    path: 'projects/long-mosaic.md',
    markdown: `---
title: Long Mosaic
---
# Long Mosaic

Long Mosaic is the canonical source for the multi-chunk dilution target.

## Notes

The durable retrieval phrase is prism ledger route.

${Array.from({ length: 24 }, (_, index) => `Background paragraph ${index + 1} repeats ordinary planning text without the target phrase.`).join('\n\n')}
`,
  },
  {
    path: 'projects/short-mosaic-summary.md',
    markdown: `---
title: Short Mosaic Summary
---
# Short Mosaic Summary

Brief note that references Long Mosaic without carrying the prism ledger route evidence.
`,
  },
  {
    path: 'people/harbor-contact.md',
    markdown: `---
title: Harbor Contact
---
# Harbor Contact

The Harbor Contact page links to [Lumen Orchard](../projects/lumen-orchard.md) as the related project.
`,
  },
  {
    path: 'notes/decoy-prism-ledger.md',
    markdown: `---
title: Decoy Prism Ledger
---
# Decoy Prism Ledger

This note mentions prism ledger route as an unrelated negative example.
`,
  },
];

const FIXTURE_CASES = [
  { id: 'title-substring-person', family: 'title-substring', query: 'Aurora Vale', expected_slug: 'people/aurora-vale' },
  { id: 'title-substring-project', family: 'title-substring', query: 'Lumen Orchard', expected_slug: 'projects/lumen-orchard' },
  { id: 'generic-to-named-current-state', family: 'generic-to-named', query: 'Aurora Rowan current state', expected_slug: 'deals/lumen-orchard-process-status' },
  { id: 'generic-to-named-todo', family: 'generic-to-named', query: "What's next on my TODO list?", expected_slug: 'tasks/current-priorities' },
  { id: 'alias-synonym-inline-array', family: 'alias-synonym', query: 'Sun Room', expected_slug: 'concepts/solarium' },
  { id: 'alias-synonym-string', family: 'alias-synonym', query: 'Light Grove', expected_slug: 'projects/lumen-orchard' },
  { id: 'multi-chunk-dilution', family: 'multi-chunk-dilution', query: 'prism ledger route', expected_slug: 'projects/long-mosaic', acceptable_slugs: ['notes/decoy-prism-ledger'] },
  { id: 'short-vs-rich', family: 'short-vs-rich', query: 'canonical operating project for Cinder Canvas app', expected_slug: 'projects/cinder-canvas' },
  { id: 'graph-relationship', family: 'graph-relationship', query: 'Harbor Contact related project', expected_slug: 'people/harbor-contact', acceptable_slugs: ['projects/lumen-orchard'] },
  { id: 'hard-negative', family: 'hard-negative', query: 'prism ledger route unrelated negative', expected_slug: 'notes/decoy-prism-ledger', forbidden_slugs: ['projects/long-mosaic'] },
  { id: 'recent-mention', family: 'generic-to-named', query: 'what did i mention recently about ember ai?', expected_slug: 'organizations/ember-ai' },
  { id: 'advisory-history', family: 'generic-to-named', query: 'What seed-stage companies have I advised?', expected_slug: 'projects/seed-stage-advisory' },
];

export function defaultPrivateRetrievalEvalCasesPath(env = process.env) {
  return path.join(path.resolve(env.HOME || os.homedir()), '.config', 'bigbrain', 'evals', 'retrieval-cases.jsonl');
}

export async function maybeLoadDefaultPrivateRetrievalEvalCases(env = process.env) {
  const filePath = defaultPrivateRetrievalEvalCasesPath(env);
  try {
    return { path: filePath, cases: await loadRetrievalEvalCases(filePath) };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function runRetrievalEval({
  mode = DEFAULT_MODE,
  arm = null,
  rankingPolicy = DEFAULT_RANKING_POLICY,
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases = FIXTURE_CASES,
  pages = FIXTURE_PAGES,
  failOnRegression = true,
  redact = false,
} = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bigbrain-eval-retrieval-'));
  try {
    const brainHome = path.join(rootDir, 'brain-home');
    const init = await initializeBrainHome(brainHome, {
      env: {
        ...process.env,
        BIGBRAIN_POINTER_PATH: path.join(rootDir, 'pointer'),
        BIGBRAIN_STATE_ROOT: path.join(rootDir, 'state-root'),
      },
    });
    for (const page of pages) {
      const fullPath = path.join(brainHome, page.path);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, page.markdown, 'utf8');
    }

    const config = await loadConfig({ configPath: init.configPath });
    await syncBrain({ config, apiKey: null });
    return await runRetrievalEvalOnConfig({
      config,
      mode,
      arm,
      rankingPolicy,
      limit,
      apiKey,
      cases,
      caseSource: 'fixture',
      failOnRegression,
      redact,
    });
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

export async function runRetrievalEvalOnConfig({
  config,
  mode = DEFAULT_MODE,
  arm = null,
  rankingPolicy = DEFAULT_RANKING_POLICY,
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases,
  caseSource = 'external',
  failOnRegression = false,
  redact = false,
}) {
  const normalizedCases = validateRetrievalEvalCases(cases);
  const normalizedArm = normalizeRetrievalAblationArm(arm);
  const normalizedRankingPolicy = normalizeRankingExperimentPolicy(rankingPolicy);
  if (normalizedArm && RETRIEVAL_ABLATION_ARMS[normalizedArm].semantic && !apiKey) {
    throw new Error(`Retrieval ablation arm ${normalizedArm} requires configured OpenAI API access.`);
  }
  const db = await openDatabase(config);
  try {
    const results = [];
    for (const testCase of normalizedCases) {
      const started = performance.now();
      const search = await searchBrain({
        db,
        config,
        query: testCase.query,
        limit,
        mode,
        apiKey,
        explain: true,
        ablationArm: normalizedArm,
        strictRetrieval: Boolean(normalizedArm && RETRIEVAL_ABLATION_ARMS[normalizedArm].semantic),
        rankingPolicy: normalizedRankingPolicy,
      });
      const latencyMs = Math.round(performance.now() - started);
      results.push(scoreRetrievalEvalCase({ testCase, search, latencyMs, redact }));
    }
    return buildEvalReport({
      mode,
      arm: normalizedArm,
      rankingPolicy: normalizedRankingPolicy,
      limit,
      results,
      caseSource,
      failOnRegression,
      redact,
    });
  } finally {
    await db.close?.();
  }
}

export async function loadRetrievalEvalCases(filePath) {
  const resolved = path.resolve(filePath);
  const raw = await fs.readFile(resolved, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`Retrieval eval cases file is empty: ${filePath}`);
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      return validateRetrievalEvalCases(Array.isArray(parsed) ? parsed : parsed.cases);
    } catch (error) {
      if (!trimmed.includes('\n')) throw error;
    }
  }
  return validateRetrievalEvalCases(trimmed
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => JSON.parse(line)));
}

export async function exportRetrievalEvalBaseline({
  config,
  mode = DEFAULT_MODE,
  arm = null,
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases,
  caseSource = 'external',
  redact = false,
} = {}) {
  const report = await runRetrievalEvalOnConfig({ config, mode, arm, limit, apiKey, cases, caseSource, redact });
  const exportedAt = new Date().toISOString();
  return report.results.map((result) => ({
    schema_version: 1,
    exported_at: exportedAt,
    suite: 'retrieval',
    mode,
    arm: report.arm,
    limit,
    case_source: report.case_source,
    case_id: result.id,
    family: result.family,
    query: result.query,
    expected_slug: result.expected_slug,
    relevant_slugs: result.relevant_slugs,
    forbidden_slugs: result.forbidden_slugs,
    supporting_slugs: result.supporting_slugs,
    distractor_slugs: result.distractor_slugs,
    required_source_groups: result.required_source_groups,
    result_slugs: result.result_slugs,
    context_expected: result.context_expected,
    ranking_policy: report.ranking_policy,
    top_slug: result.top_slug,
    latency_ms: result.latency_ms,
  }));
}

export function renderRetrievalEvalBaselineNdjson(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

export async function replayRetrievalEvalBaseline({
  config,
  baselinePath,
  mode = null,
  arm = null,
  limit = null,
  apiKey = null,
  redact = false,
} = {}) {
  const baseline = await loadBaselineRows(baselinePath);
  const cases = baseline.map((row) => ({
    id: row.case_id,
    family: row.family,
    query: row.query,
    expected_slug: row.expected_slug,
    relevant_slugs: row.relevant_slugs,
    forbidden_slugs: row.forbidden_slugs,
    supporting_slugs: row.supporting_slugs,
    distractor_slugs: row.distractor_slugs,
    required_source_groups: row.required_source_groups,
  }));
  const effectiveMode = mode || baseline[0]?.mode || DEFAULT_MODE;
  const effectiveArm = normalizeRetrievalAblationArm(arm || baseline[0]?.arm || null);
  const effectiveLimit = limit || baseline[0]?.limit || DEFAULT_LIMIT;
  const current = await runRetrievalEvalOnConfig({
    config,
    mode: effectiveMode,
    arm: effectiveArm,
    limit: effectiveLimit,
    apiKey,
    cases,
    caseSource: 'replay',
    redact,
  });
  const currentById = new Map(current.results.map((result) => [result.id, result]));
  const comparisons = baseline.map((row) => {
    const result = currentById.get(row.case_id);
    const baselineSlugs = redact ? (row.result_slugs ?? []).map(redactSlug) : row.result_slugs ?? [];
    const baselineTop = (redact ? redactSlug(row.top_slug) : row.top_slug) ?? baselineSlugs[0] ?? null;
    const currentSlugs = result?.result_slugs ?? [];
    const k = Math.min(DEFAULT_REPLAY_K, Math.max(baselineSlugs.length, currentSlugs.length, DEFAULT_REPLAY_K));
    return {
      case_id: row.case_id,
      family: row.family ?? 'default',
      baseline_top_slug: baselineTop,
      baseline_context_expected: row.context_expected ?? null,
      current_context_expected: result?.context_expected ?? null,
      current_top_slug: result?.top_slug ?? null,
      top1_stable: baselineTop === (result?.top_slug ?? null),
      jaccard_at_k: jaccardAtK(baselineSlugs, currentSlugs, k),
      baseline_latency_ms: row.latency_ms ?? null,
      current_latency_ms: result?.latency_ms ?? null,
      latency_delta_ms: Number.isFinite(row.latency_ms) && Number.isFinite(result?.latency_ms)
        ? result.latency_ms - row.latency_ms
        : null,
      moved: baselineTop !== (result?.top_slug ?? null),
    };
  });
  const latencyDeltas = comparisons.map((row) => row.latency_delta_ms).filter(Number.isFinite);
  return {
    schema_version: 1,
    baseline_path: redact ? null : path.resolve(baselinePath),
    mode: effectiveMode,
    arm: effectiveArm,
    limit: effectiveLimit,
    case_count: comparisons.length,
    metrics: {
      mean_jaccard_at_k: mean(comparisons.map((row) => row.jaccard_at_k)),
      top1_stability_rate: rate(comparisons, (row) => row.top1_stable),
      mean_latency_delta_ms: latencyDeltas.length ? mean(latencyDeltas) : null,
    },
    moved_queries: comparisons.filter((row) => row.moved),
    comparisons,
    _meta: {
      metric_glossary: metricGlossary(['jaccard_at_k', 'top1_stability', 'mean_latency_delta_ms']),
    },
  };
}

export async function compareRetrievalEvalModes({
  config,
  modes = ['conservative', 'balanced', 'tokenmax'],
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases,
  caseSource = 'external',
  failOnRegression = false,
  redact = false,
} = {}) {
  const reports = [];
  for (const mode of modes) {
    reports.push(await runRetrievalEvalOnConfig({
      config,
      mode,
      limit,
      apiKey,
      cases,
      caseSource,
      failOnRegression,
      redact,
    }));
  }
  return {
    schema_version: 1,
    suite: 'retrieval',
    limit,
    case_source: caseSource,
    modes: Object.fromEntries(reports.map((report) => [report.mode, {
      metrics: report.metrics,
      confidence_intervals: endpointHitConfidenceIntervals(report),
      family_metrics: report.family_metrics,
      gates: report.gates,
      warnings: report.warnings,
    }])),
    reports,
    _meta: {
      metric_glossary: metricGlossary(),
    },
  };
}

export async function compareRetrievalEvalArms({
  config,
  arms = DEFAULT_RETRIEVAL_ABLATION_ARMS,
  mode = 'balanced',
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases,
  caseSource = 'external',
  failOnRegression = false,
  redact = false,
  referenceArm = null,
} = {}) {
  const normalizedArms = [...new Set(arms.map(normalizeRetrievalAblationArm))];
  if (!normalizedArms.length) throw new Error('Retrieval arm comparison requires at least one arm.');
  const normalizedReferenceArm = referenceArm
    ? normalizeRetrievalAblationArm(referenceArm)
    : normalizedArms.includes('hybrid-fusion') ? 'hybrid-fusion' : normalizedArms[0];
  if (!normalizedArms.includes(normalizedReferenceArm)) {
    throw new Error(`Retrieval comparison reference arm ${normalizedReferenceArm} is not present in the requested arms.`);
  }
  const reports = [];
  for (const arm of normalizedArms) {
    reports.push(await runRetrievalEvalOnConfig({
      config,
      mode,
      arm,
      limit,
      apiKey,
      cases,
      caseSource,
      failOnRegression,
      redact,
    }));
  }
  const referenceReport = reports.find((report) => report.arm === normalizedReferenceArm);
  return {
    schema_version: 1,
    suite: 'retrieval',
    dimension: 'arm',
    mode,
    limit,
    case_source: caseSource,
    reference_arm: normalizedReferenceArm,
    arms: Object.fromEntries(reports.map((report) => [report.arm, {
      metrics: report.metrics,
      confidence_intervals: endpointHitConfidenceIntervals(report),
      family_metrics: report.family_metrics,
      gates: report.gates,
      warnings: report.warnings,
    }])),
    paired_comparisons: Object.fromEntries(reports
      .filter((report) => report.arm !== normalizedReferenceArm)
      .map((report) => [report.arm, pairedEndpointHitComparison({ referenceReport, candidateReport: report })])),
    reports,
    _meta: {
      metric_glossary: metricGlossary(),
    },
  };
}

export async function compareRetrievalEvalPolicies({
  config,
  policies = DEFAULT_RANKING_EXPERIMENT_POLICIES,
  arm = 'hybrid-fusion',
  mode = 'balanced',
  limit = DEFAULT_LIMIT,
  apiKey = null,
  cases,
  caseSource = 'external',
  failOnRegression = false,
  redact = false,
  referencePolicy = 'baseline',
} = {}) {
  const normalizedPolicies = [...new Set(policies.map(normalizeRankingExperimentPolicy))];
  if (!normalizedPolicies.length) throw new Error('Retrieval policy comparison requires at least one policy.');
  const normalizedReferencePolicy = normalizeRankingExperimentPolicy(referencePolicy);
  if (!normalizedPolicies.includes(normalizedReferencePolicy)) {
    throw new Error(`Retrieval comparison reference policy ${normalizedReferencePolicy} is not present in the requested policies.`);
  }
  const reports = [];
  for (const rankingPolicy of normalizedPolicies) {
    reports.push(await runRetrievalEvalOnConfig({
      config,
      mode,
      arm,
      rankingPolicy,
      limit,
      apiKey,
      cases,
      caseSource,
      failOnRegression,
      redact,
    }));
  }
  const referenceReport = reports.find((report) => report.ranking_policy === normalizedReferencePolicy);
  return {
    schema_version: 1,
    suite: 'retrieval',
    dimension: 'policy',
    mode,
    arm,
    limit,
    case_source: caseSource,
    reference_policy: normalizedReferencePolicy,
    policies: Object.fromEntries(reports.map((report) => [report.ranking_policy, {
      metrics: report.metrics,
      confidence_intervals: endpointHitConfidenceIntervals(report),
      family_metrics: report.family_metrics,
      gates: report.gates,
      warnings: report.warnings,
    }])),
    paired_comparisons: Object.fromEntries(reports
      .filter((report) => report.ranking_policy !== normalizedReferencePolicy)
      .map((report) => {
        const comparison = pairedEndpointHitComparison({ referenceReport, candidateReport: report });
        return [report.ranking_policy, {
          reference_policy: normalizedReferencePolicy,
          candidate_policy: report.ranking_policy,
          case_count: comparison.case_count,
          endpoint_hit_at_1: comparison.endpoint_hit_at_1,
          endpoint_hit_at_5: comparison.endpoint_hit_at_5,
        }];
      })),
    reports,
    _meta: {
      metric_glossary: metricGlossary(),
    },
  };
}

function endpointHitConfidenceIntervals(report) {
  return {
    endpoint_hit_at_1_rate: wilson95ConfidenceInterval(report.metrics.endpoint_hit_at_1, report.case_count),
    endpoint_hit_at_3_rate: wilson95ConfidenceInterval(report.metrics.endpoint_hit_at_3, report.case_count),
    endpoint_hit_at_5_rate: wilson95ConfidenceInterval(report.metrics.endpoint_hit_at_5, report.case_count),
  };
}

export function wilson95ConfidenceInterval(successes, total) {
  const count = Number(successes);
  const sampleSize = Number(total);
  if (!Number.isInteger(count) || !Number.isInteger(sampleSize) || count < 0 || sampleSize < 0 || count > sampleSize) {
    throw new Error('Wilson interval requires integer successes between zero and the integer sample size.');
  }
  if (sampleSize === 0) {
    return { method: 'wilson', confidence_level: 0.95, lower: null, upper: null };
  }
  const z = 1.959963984540054;
  const zSquared = z ** 2;
  const proportion = count / sampleSize;
  const denominator = 1 + (zSquared / sampleSize);
  const center = (proportion + (zSquared / (2 * sampleSize))) / denominator;
  const margin = (z / denominator) * Math.sqrt(
    (proportion * (1 - proportion) / sampleSize) + (zSquared / (4 * sampleSize ** 2)),
  );
  return {
    method: 'wilson',
    confidence_level: 0.95,
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
  };
}

export function pairedEndpointHitComparison({ referenceReport, candidateReport }) {
  const referenceById = new Map(referenceReport.results.map((result) => [result.id, result]));
  const candidateIds = new Set(candidateReport.results.map((result) => result.id));
  if (referenceById.size !== candidateIds.size || [...referenceById.keys()].some((id) => !candidateIds.has(id))) {
    throw new Error('Paired retrieval comparison requires identical case ids in both reports.');
  }
  return {
    reference_arm: referenceReport.arm,
    candidate_arm: candidateReport.arm,
    case_count: candidateReport.results.length,
    endpoint_hit_at_1: pairedBinaryMetric(referenceById, candidateReport.results, 'endpoint_hit_at_1'),
    endpoint_hit_at_5: pairedBinaryMetric(referenceById, candidateReport.results, 'endpoint_hit_at_5'),
  };
}

function pairedBinaryMetric(referenceById, candidateResults, field) {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const candidate of candidateResults) {
    const reference = referenceById.get(candidate.id);
    const referenceHit = Boolean(reference[field]);
    const candidateHit = Boolean(candidate[field]);
    if (candidateHit && !referenceHit) wins += 1;
    else if (!candidateHit && referenceHit) losses += 1;
    else ties += 1;
  }
  const total = candidateResults.length;
  return {
    wins,
    losses,
    ties,
    delta: total ? (wins - losses) / total : 0,
    exact_two_sided_mcnemar_p_value: exactTwoSidedMcNemarPValue(wins, losses),
  };
}

export function exactTwoSidedMcNemarPValue(wins, losses) {
  const positive = Number(wins);
  const negative = Number(losses);
  if (!Number.isInteger(positive) || !Number.isInteger(negative) || positive < 0 || negative < 0) {
    throw new Error('Exact McNemar calculation requires non-negative integer discordant counts.');
  }
  const discordant = positive + negative;
  if (discordant === 0) return 1;
  const tailEnd = Math.min(positive, negative);
  let logProbability = -discordant * Math.log(2);
  let tailProbability = Math.exp(logProbability);
  for (let value = 1; value <= tailEnd; value += 1) {
    logProbability += Math.log(discordant - value + 1) - Math.log(value);
    tailProbability += Math.exp(logProbability);
  }
  return Math.min(1, 2 * tailProbability);
}

export function renderRetrievalEvalText(report) {
  const label = report.arm
    ? `${report.arm}, policy ${report.ranking_policy}, mode ${report.mode}`
    : report.mode;
  const lines = [
    `Retrieval eval (${label}, limit ${report.limit})`,
    `Cases: ${report.case_count}`,
    `Hit@1: ${report.metrics.hit_at_1}/${report.case_count} (${formatPct(report.metrics.hit_at_1_rate)})`,
    `Hit@3: ${report.metrics.hit_at_3}/${report.case_count} (${formatPct(report.metrics.hit_at_3_rate)})`,
    `Hit@5: ${report.metrics.hit_at_5}/${report.case_count} (${formatPct(report.metrics.hit_at_5_rate)})`,
    `MRR: ${formatNumber(report.metrics.mrr)}`,
    `Context: ${report.metrics.context_full_count} complete expected sources, ${report.metrics.context_passage_count} expected excerpts, ${report.metrics.context_empty_count} empty across ${report.metrics.context_case_count} assessed cases`,
    `Evidence checks: ${report.metrics.evidence_case_count ? formatPct(report.metrics.evidence_pass_rate) : 'n/a'} (${report.metrics.evidence_case_count} labeled cases)`,
    `Recall@k: ${formatPct(report.metrics.recall_at_k)}`,
    `Negative clean: ${report.metrics.negative_case_count ? `${report.metrics.negative_clean}/${report.metrics.negative_case_count} (${formatPct(report.metrics.negative_clean_rate)})` : 'n/a'}`,
    `Gates: ${report.gates.passed ? 'PASS' : 'FAIL'} (${report.gates.failures.length} failure(s), ${report.gates.warnings.length} warning(s))`,
    '',
  ];
  for (const [family, metrics] of Object.entries(report.family_metrics)) {
    lines.push(`${family}: Hit@1 ${formatPct(metrics.hit_at_1_rate)}, Hit@3 ${formatPct(metrics.hit_at_3_rate)}, MRR ${formatNumber(metrics.mrr)}`);
  }
  lines.push('');
  for (const result of report.results) {
    const status = result.passed ? 'PASS' : 'FAIL';
    const rank = result.rank === null ? 'missing' : `rank ${result.rank}`;
    lines.push(`${status} ${result.id}: expected ${result.expected_slug}, got ${result.top_slug ?? 'none'} (${rank})`);
  }
  if (report.gates.failures.length) {
    lines.push('', 'Gate failures:', ...report.gates.failures.map((failure) => `- ${failure.family} ${failure.metric}: ${formatNumber(failure.actual)} < ${formatNumber(failure.expected)}`));
  }
  if (report.gates.warnings.length) {
    lines.push('', 'Gate warnings:', ...report.gates.warnings.map((warning) => `- ${warning.family} ${warning.metric}: ${formatNumber(warning.actual)} < ${formatNumber(warning.expected)}`));
  }
  return lines.join('\n');
}

export function renderRetrievalReplayText(report) {
  const label = report.arm ? `${report.arm}, mode ${report.mode}` : report.mode;
  return [
    `Retrieval replay (${label}, limit ${report.limit})`,
    `Cases: ${report.case_count}`,
    `Mean Jaccard@${DEFAULT_REPLAY_K}: ${formatNumber(report.metrics.mean_jaccard_at_k)}`,
    `Top-1 stability: ${formatPct(report.metrics.top1_stability_rate)}`,
    `Mean latency delta: ${report.metrics.mean_latency_delta_ms === null ? 'n/a' : `${formatNumber(report.metrics.mean_latency_delta_ms)}ms`}`,
    `Moved queries: ${report.moved_queries.length}`,
    ...report.moved_queries.map((row) => `- ${row.case_id}: ${row.baseline_top_slug ?? 'none'} -> ${row.current_top_slug ?? 'none'}`),
  ].join('\n');
}

export function renderRetrievalCompareText(report, { markdown = false } = {}) {
  const variants = report.policies ?? report.arms ?? report.modes;
  const dimension = report.policies ? 'Policy' : report.arms ? 'Arm' : 'Mode';
  const rows = Object.entries(variants).map(([name, value]) => ({
    name,
    hit1: value.metrics.hit_at_1_rate,
    hit3: value.metrics.hit_at_3_rate,
    hit5: value.metrics.hit_at_5_rate,
    mrr: value.metrics.mrr,
    recall: value.metrics.recall_at_k,
    gates: value.gates.passed ? 'PASS' : 'FAIL',
  }));
  if (markdown) {
    return [
      `| ${dimension} | Hit@1 | Hit@3 | Hit@5 | MRR | Recall@k | Gates |`,
      '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
      ...rows.map((row) => `| ${row.name} | ${formatPct(row.hit1)} | ${formatPct(row.hit3)} | ${formatPct(row.hit5)} | ${formatNumber(row.mrr)} | ${formatPct(row.recall)} | ${row.gates} |`),
    ].join('\n');
  }
  return [
    `Retrieval compare by ${dimension.toLowerCase()} (limit ${report.limit})`,
    ...rows.map((row) => `${row.name}: Hit@1 ${formatPct(row.hit1)}, Hit@3 ${formatPct(row.hit3)}, Hit@5 ${formatPct(row.hit5)}, MRR ${formatNumber(row.mrr)}, Recall@k ${formatPct(row.recall)}, Gates ${row.gates}`),
  ].join('\n');
}

// Rank-only records cannot tell us what the AI actually received. Evaluate
// literal evidence in the delivered context only, never in diagnostic snippets.
function scoreContext(testCase, context) {
  const observed = typeof context?.context === 'string' && Array.isArray(context.included_pages);
  const text = observed ? normalizeEvidence(context.context) : '';
  const included = new Set(text ? context.included_pages : []);
  const expected = included.has(testCase.expected_slug);
  const excerpt = context?.passages?.some(p => p.slug === testCase.expected_slug);
  const required = testCase.required_evidence ?? [];
  const forbidden = testCase.forbidden_evidence ?? [];
  const groups = testCase.required_source_groups;
  const supporting = testCase.supporting_slugs;
  const missing = required.filter(label => !text.includes(label)).length;
  const violations = forbidden.filter(label => text.includes(label)).length;
  const requiredSources = groups.filter(group => group.some(slug => included.has(slug))).length;
  return {
    context_expected: observed ? expected : null,
    context_expected_kind: expected ? (excerpt ? 'passage' : 'full') : null,
    context_empty: observed ? !text : null,
    context_supporting_recall: observed && supporting.length
      ? supporting.filter(slug => included.has(slug)).length / supporting.length : null,
    context_source_group_recall: observed && groups.length ? requiredSources / groups.length : null,
    evidence_missing: observed && required.length ? missing : null,
    evidence_violations: observed && forbidden.length ? violations : null,
    evidence_passed: observed && (required.length || forbidden.length)
      ? expected && !missing && !violations && requiredSources === groups.length : null,
  };
}

function normalizeEvidence(text) {
  return text.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

function evidenceLabels(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(label => typeof label !== 'string' || !label.trim())) {
    throw new Error(field + ' must be an array of nonempty strings.');
  }
  return [...new Set(value.map(normalizeEvidence))];
}

export function scoreRetrievalEvalCase({ testCase, search, latencyMs, redact = false }) {
  const slugs = search.fused.map((row) => row.slug);
  const relevantSlugs = testCase.relevant_slugs.length ? testCase.relevant_slugs : [testCase.expected_slug].filter(Boolean);
  const ranks = relevantSlugs
    .map((slug) => slugs.indexOf(slug))
    .filter((rank) => rank >= 0);
  const bestRank = ranks.length ? Math.min(...ranks) : -1;
  const forbiddenHits = testCase.forbidden_slugs.filter((slug) => slugs.includes(slug));
  const negativeClean = testCase.forbidden_slugs.length ? forbiddenHits.length === 0 : null;
  const recallHits = relevantSlugs.filter((slug) => slugs.includes(slug)).length;
  const expectedRank = slugs.indexOf(testCase.expected_slug);
  const supportingHits = testCase.supporting_slugs.filter((slug) => slugs.includes(slug));
  const supportingRecall = testCase.supporting_slugs.length
    ? supportingHits.length / testCase.supporting_slugs.length
    : null;
  const distractorHits = testCase.distractor_slugs.filter((slug) => slugs.includes(slug));
  const distractorRanks = distractorHits.map((slug) => slugs.indexOf(slug));
  const distractorClean = testCase.distractor_slugs.length ? distractorHits.length === 0 : null;
  const expectedOutranksDistractors = distractorRanks.length
    ? expectedRank >= 0 && distractorRanks.every((rank) => expectedRank < rank)
    : null;
  const satisfiedSourceGroups = testCase.required_source_groups
    .filter((group) => group.some((slug) => slugs.includes(slug)));
  const missingSourceGroups = testCase.required_source_groups
    .filter((group) => !group.some((slug) => slugs.includes(slug)));
  const requiredSourceGroupRecall = testCase.required_source_groups.length
    ? satisfiedSourceGroups.length / testCase.required_source_groups.length
    : null;
  const sourceGroupsSatisfied = requiredSourceGroupRecall === null || requiredSourceGroupRecall === 1;
  const query = redact ? null : testCase.query;
  const context = scoreContext(testCase, search.retrieval_context);
  return {
    id: testCase.id,
    family: testCase.family,
    query,
    expected_slug: redact ? redactSlug(testCase.expected_slug) : testCase.expected_slug,
    acceptable_slugs: redact ? testCase.acceptable_slugs.map(redactSlug) : testCase.acceptable_slugs,
    relevant_slugs: redact ? relevantSlugs.map(redactSlug) : relevantSlugs,
    forbidden_slugs: redact ? testCase.forbidden_slugs.map(redactSlug) : testCase.forbidden_slugs,
    forbidden_hits: redact ? forbiddenHits.map(redactSlug) : forbiddenHits,
    supporting_slugs: redact ? testCase.supporting_slugs.map(redactSlug) : testCase.supporting_slugs,
    supporting_hits: redact ? supportingHits.map(redactSlug) : supportingHits,
    distractor_slugs: redact ? testCase.distractor_slugs.map(redactSlug) : testCase.distractor_slugs,
    distractor_hits: redact ? distractorHits.map(redactSlug) : distractorHits,
    required_source_groups: redact ? redactSlugGroups(testCase.required_source_groups) : testCase.required_source_groups,
    satisfied_source_groups: redact ? redactSlugGroups(satisfiedSourceGroups) : satisfiedSourceGroups,
    missing_source_groups: redact ? redactSlugGroups(missingSourceGroups) : missingSourceGroups,
    top_slug: redact ? redactSlug(slugs[0] ?? null) : slugs[0] ?? null,
    rank: bestRank >= 0 ? bestRank + 1 : null,
    reciprocal_rank: bestRank >= 0 ? 1 / (bestRank + 1) : 0,
    hit_at_1: bestRank === 0,
    hit_at_3: bestRank >= 0 && bestRank < 3,
    hit_at_5: bestRank >= 0 && bestRank < 5,
    recall_at_k: relevantSlugs.length ? recallHits / relevantSlugs.length : 0,
    endpoint_rank: bestRank >= 0 ? bestRank + 1 : null,
    endpoint_reciprocal_rank: bestRank >= 0 ? 1 / (bestRank + 1) : 0,
    endpoint_hit_at_1: bestRank === 0,
    endpoint_hit_at_3: bestRank >= 0 && bestRank < 3,
    endpoint_hit_at_5: bestRank >= 0 && bestRank < 5,
    endpoint_recall_at_k: relevantSlugs.length ? recallHits / relevantSlugs.length : 0,
    expected_rank: expectedRank >= 0 ? expectedRank + 1 : null,
    expected_reciprocal_rank: expectedRank >= 0 ? 1 / (expectedRank + 1) : 0,
    expected_hit_at_1: expectedRank === 0,
    expected_hit_at_3: expectedRank >= 0 && expectedRank < 3,
    expected_hit_at_5: expectedRank >= 0 && expectedRank < 5,
    supporting_recall_at_k: supportingRecall,
    distractor_clean: distractorClean,
    expected_outranks_distractors: expectedOutranksDistractors,
    required_source_group_recall: requiredSourceGroupRecall,
    negative_clean: negativeClean,
    ...context,
    passed: bestRank >= 0 && negativeClean !== false && sourceGroupsSatisfied && context.evidence_passed !== false,
    result_slugs: redact ? slugs.map(redactSlug) : slugs,
    latency_ms: latencyMs,
    warnings: redact ? (search.warnings ?? []).map(() => 'Search warning (redacted)') : search.warnings,
  };
}

function buildEvalReport({
  mode,
  arm = null,
  rankingPolicy = DEFAULT_RANKING_POLICY,
  limit,
  results,
  caseSource = 'fixture',
  failOnRegression = false,
  redact = false,
}) {
  const metrics = summarizeRetrievalEvalResults(results);
  const familyMetrics = summarizeFamilies(results);
  const gates = evaluateGates({ familyMetrics, failOnRegression });
  const warnings = [
    ...new Set(results.flatMap((result) => result.warnings ?? [])),
    ...gates.warnings.map((warning) => `soft gate warning: ${warning.family} ${warning.metric} ${formatNumber(warning.actual)} < ${formatNumber(warning.expected)}`),
  ];
  return {
    schema_version: 2,
    suite: 'retrieval',
    mode,
    arm,
    ranking_policy: rankingPolicy,
    limit,
    case_source: caseSource,
    case_count: results.length,
    families: QUALITY_FAMILIES,
    metrics,
    family_metrics: familyMetrics,
    gates,
    warnings,
    redacted: redact,
    results,
    _meta: {
      metric_glossary: metricGlossary(['hit_at_1', 'hit_at_3', 'hit_at_5', 'mrr', 'recall_at_k', 'negative_clean_rate', 'context_expected_rate', 'evidence_pass_rate', 'latency_ms_p95']),
    },
  };
}

export function summarizeRetrievalEvalResults(results) {
  const times = results.map(r => r.latency_ms).filter(Number.isFinite).sort((a,b) => a - b);
  const percentile = p => times.length ? times[Math.ceil(times.length * p) - 1] : null;
  const observed = results.filter(row => typeof row.context_expected === 'boolean');
  const evidence = observed.filter(row => typeof row.evidence_passed === 'boolean');
  const optionalMean = key => {
    const values = observed.map(row => row[key]).filter(Number.isFinite);
    return values.length ? mean(values) : null;
  };
  const hitAt1 = results.filter((result) => result.hit_at_1).length;
  const hitAt3 = results.filter((result) => result.hit_at_3).length;
  const hitAt5 = results.filter((result) => result.hit_at_5).length;
  const negativeCases = results.filter((result) => result.negative_clean !== null);
  const negativeClean = negativeCases.filter((result) => result.negative_clean).length;
  const supportingCases = results.filter((result) => result.supporting_recall_at_k !== null);
  const distractorCases = results.filter((result) => result.distractor_clean !== null);
  const expectedVsDistractorCases = results.filter((result) => result.expected_outranks_distractors !== null);
  const sourceGroupCases = results.filter((result) => result.required_source_group_recall !== null);
  const sourceGroupsSatisfied = sourceGroupCases.filter((result) => result.required_source_group_recall === 1).length;
  const expectedHitAt1 = results.filter((result) => result.expected_hit_at_1).length;
  const expectedHitAt3 = results.filter((result) => result.expected_hit_at_3).length;
  const expectedHitAt5 = results.filter((result) => result.expected_hit_at_5).length;
  return {
    context_case_count: observed.length,
    context_expected_rate: observed.length ? rate(observed, row => row.context_expected) : null,
    context_empty_count: observed.filter(row => row.context_empty).length,
    context_empty_rate: observed.length ? rate(observed, row => row.context_empty) : null,
    context_passage_count: observed.filter(row => row.context_expected_kind === 'passage').length,
    context_full_count: observed.filter(row => row.context_expected_kind === 'full').length,
    context_supporting_recall: optionalMean('context_supporting_recall'),
    context_source_group_recall: optionalMean('context_source_group_recall'),
    evidence_case_count: evidence.length,
    evidence_pass_rate: evidence.length ? rate(evidence, row => row.evidence_passed) : null,
    hit_at_1: hitAt1,
    hit_at_1_rate: rate(results, (result) => result.hit_at_1),
    hit_at_3: hitAt3,
    hit_at_3_rate: rate(results, (result) => result.hit_at_3),
    hit_at_5: hitAt5,
    hit_at_5_rate: rate(results, (result) => result.hit_at_5),
    mrr: mean(results.map((result) => result.reciprocal_rank)),
    recall_at_k: mean(results.map((result) => result.recall_at_k)),
    endpoint_hit_at_1: hitAt1,
    endpoint_hit_at_1_rate: rate(results, (result) => result.endpoint_hit_at_1),
    endpoint_hit_at_3: hitAt3,
    endpoint_hit_at_3_rate: rate(results, (result) => result.endpoint_hit_at_3),
    endpoint_hit_at_5: hitAt5,
    endpoint_hit_at_5_rate: rate(results, (result) => result.endpoint_hit_at_5),
    endpoint_mrr: mean(results.map((result) => result.endpoint_reciprocal_rank)),
    endpoint_recall_at_k: mean(results.map((result) => result.endpoint_recall_at_k)),
    expected_hit_at_1: expectedHitAt1,
    expected_hit_at_1_rate: rate(results, (result) => result.expected_hit_at_1),
    expected_hit_at_3: expectedHitAt3,
    expected_hit_at_3_rate: rate(results, (result) => result.expected_hit_at_3),
    expected_hit_at_5: expectedHitAt5,
    expected_hit_at_5_rate: rate(results, (result) => result.expected_hit_at_5),
    expected_mrr: mean(results.map((result) => result.expected_reciprocal_rank)),
    supporting_case_count: supportingCases.length,
    supporting_recall_at_k: supportingCases.length
      ? mean(supportingCases.map((result) => result.supporting_recall_at_k))
      : null,
    distractor_case_count: distractorCases.length,
    distractor_clean: distractorCases.filter((result) => result.distractor_clean).length,
    distractor_clean_rate: distractorCases.length
      ? rate(distractorCases, (result) => result.distractor_clean)
      : null,
    expected_vs_distractor_case_count: expectedVsDistractorCases.length,
    expected_outranks_distractors_rate: expectedVsDistractorCases.length
      ? rate(expectedVsDistractorCases, (result) => result.expected_outranks_distractors)
      : null,
    required_source_group_case_count: sourceGroupCases.length,
    required_source_group_recall: sourceGroupCases.length
      ? mean(sourceGroupCases.map((result) => result.required_source_group_recall))
      : null,
    required_source_groups_satisfied: sourceGroupsSatisfied,
    required_source_groups_satisfied_rate: sourceGroupCases.length
      ? sourceGroupsSatisfied / sourceGroupCases.length
      : null,
    negative_case_count: negativeCases.length,
    negative_clean: negativeClean,
    negative_clean_rate: negativeCases.length ? negativeClean / negativeCases.length : 1,
    latency_ms_avg: times.length ? mean(times) : null,
    latency_ms_p50: percentile(0.5),
    latency_ms_p95: percentile(0.95),
  };
}

function summarizeFamilies(results) {
  const grouped = new Map();
  for (const result of results) {
    const family = result.family || 'default';
    if (!grouped.has(family)) grouped.set(family, []);
    grouped.get(family).push(result);
  }
  return Object.fromEntries([...grouped.entries()].map(([family, rows]) => [family, {
    case_count: rows.length,
    ...summarizeRetrievalEvalResults(rows),
  }]));
}

function evaluateGates({ familyMetrics, failOnRegression }) {
  const hardFailures = gateFailures(familyMetrics, DEFAULT_GATES);
  for (const [family, metrics] of Object.entries(familyMetrics)) {
    if (metrics.evidence_case_count && metrics.evidence_pass_rate < 1) {
      hardFailures.push({ family, metric: 'evidence_pass_rate', expected: 1, actual: metrics.evidence_pass_rate });
    }
  }
  const softFailures = gateFailures(familyMetrics, SOFT_GATES);
  const promotedSoftFailures = failOnRegression ? softFailures : [];
  return {
    passed: hardFailures.length === 0 && promotedSoftFailures.length === 0,
    hard_failures: hardFailures,
    soft_failures: softFailures,
    failures: [...hardFailures, ...promotedSoftFailures],
    warnings: failOnRegression ? [] : softFailures,
  };
}

function gateFailures(familyMetrics, gates) {
  const failures = [];
  for (const [family, requirements] of Object.entries(gates)) {
    const metrics = familyMetrics[family];
    if (!metrics) continue;
    for (const [metric, expected] of Object.entries(requirements)) {
      const actual = metrics[metric] ?? 0;
      if (actual < expected) failures.push({ family, metric, expected, actual });
    }
  }
  return failures;
}

export function validateRetrievalEvalCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('Retrieval eval requires at least one case.');
  const ids = new Set();
  return cases.map((testCase, index) => {
    if (!testCase || typeof testCase !== 'object') throw new Error(`Invalid retrieval eval case at index ${index}.`);
    const id = typeof testCase.id === 'string' && testCase.id.trim() ? testCase.id.trim() : `case-${index + 1}`;
    if (ids.has(id)) throw new Error(`Duplicate retrieval eval case id: ${id}.`);
    ids.add(id);
    const query = requireCaseString(testCase.query, `case ${id} query`);
    const expectedSlug = optionalCaseString(testCase.expected_slug);
    const acceptableSlugs = uniqueStrings(testCase.acceptable_slugs);
    const relevantSlugs = uniqueStrings(testCase.relevant_slugs);
    const finalRelevantSlugs = relevantSlugs.length
      ? relevantSlugs
      : [expectedSlug, ...acceptableSlugs].filter(Boolean);
    if (!expectedSlug && finalRelevantSlugs.length === 0) {
      throw new Error(`Missing case ${id} expected_slug or relevant_slugs.`);
    }
    const forbiddenSlugs = uniqueStrings(testCase.forbidden_slugs);
    const overlap = finalRelevantSlugs.filter((slug) => forbiddenSlugs.includes(slug));
    if (overlap.length) throw new Error(`Retrieval eval case ${id} marks slug(s) as both relevant and forbidden: ${overlap.join(', ')}.`);
    const supportingSlugs = uniqueStrings(testCase.supporting_slugs);
    const distractorSlugs = uniqueStrings(testCase.distractor_slugs);
    const endpointSlugs = uniqueStrings([expectedSlug, ...finalRelevantSlugs].filter(Boolean));
    assertDisjointCaseLabels(id, 'endpoint', endpointSlugs, 'supporting', supportingSlugs);
    assertDisjointCaseLabels(id, 'endpoint', endpointSlugs, 'distractor', distractorSlugs);
    assertDisjointCaseLabels(id, 'supporting', supportingSlugs, 'distractor', distractorSlugs);
    assertDisjointCaseLabels(id, 'supporting', supportingSlugs, 'forbidden', forbiddenSlugs);
    assertDisjointCaseLabels(id, 'distractor', distractorSlugs, 'forbidden', forbiddenSlugs);
    const requiredSourceGroups = slugGroups(testCase.required_source_groups, id);
    const required = evidenceLabels(testCase.required_evidence, 'required_evidence');
    const forbidden = evidenceLabels(testCase.forbidden_evidence, 'forbidden_evidence');
    if (required.some(label => forbidden.some(banned => label.includes(banned)))) {
      throw new Error('Required evidence contains forbidden evidence.');
    }
    const family = optionalCaseString(testCase.family) || 'default';
    return {
      id,
      family,
      query,
      expected_slug: expectedSlug || finalRelevantSlugs[0],
      acceptable_slugs: acceptableSlugs,
      relevant_slugs: finalRelevantSlugs,
      forbidden_slugs: forbiddenSlugs,
      supporting_slugs: supportingSlugs,
      distractor_slugs: distractorSlugs,
      required_source_groups: requiredSourceGroups,
      required_evidence: required,
      forbidden_evidence: forbidden,
      notes: optionalCaseString(testCase.notes) || null,
      metadata: testCase.metadata && typeof testCase.metadata === 'object' ? testCase.metadata : {},
    };
  });
}

async function loadBaselineRows(filePath) {
  const raw = await fs.readFile(path.resolve(filePath), 'utf8');
  const rows = raw.trim()
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => JSON.parse(line));
  if (!rows.length) throw new Error(`Retrieval replay baseline is empty: ${filePath}`);
  return rows;
}

function requireCaseString(value, label) {
  const string = optionalCaseString(value);
  if (!string) throw new Error(`Missing ${label}.`);
  return string;
}

function optionalCaseString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function stringArray(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : [];
}

function uniqueStrings(value) {
  return [...new Set(stringArray(value))];
}

function slugGroups(value, caseId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Retrieval eval case ${caseId} required_source_groups must be an array.`);
  return value.map((group, index) => {
    const normalized = uniqueStrings(group);
    if (!normalized.length) {
      throw new Error(`Retrieval eval case ${caseId} required_source_groups[${index}] must contain at least one slug.`);
    }
    return normalized;
  });
}

function assertDisjointCaseLabels(caseId, leftLabel, left, rightLabel, right) {
  const overlap = left.filter((slug) => right.includes(slug));
  if (overlap.length) {
    throw new Error(`Retrieval eval case ${caseId} marks slug(s) as both ${leftLabel} and ${rightLabel}: ${overlap.join(', ')}.`);
  }
}

function redactSlugGroups(groups) {
  return groups.map((group) => group.map(redactSlug));
}

function jaccardAtK(left, right, k) {
  const leftSet = new Set(left.slice(0, k));
  const rightSet = new Set(right.slice(0, k));
  const union = new Set([...leftSet, ...rightSet]);
  if (union.size === 0) return 1;
  let intersection = 0;
  for (const slug of leftSet) {
    if (rightSet.has(slug)) intersection += 1;
  }
  return intersection / union.size;
}

function mean(values) {
  const finite = values.filter(Number.isFinite);
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : 0;
}

function rate(rows, predicate) {
  return rows.length ? rows.filter(predicate).length / rows.length : 0;
}

function redactSlug(slug) {
  if (!slug) return null;
  let hash = 0;
  for (const char of slug) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return `slug-${Math.abs(hash).toString(16)}`;
}

function formatPct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(3) : 'n/a';
}
