import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMarkdownPage } from '../../src/bigbrain/markdown.js';
import { pageSchemaComplianceIssues } from '../../src/bigbrain/page-schema-registry.js';

test('numeric frontmatter satisfies a numeric source schema without changing date or identifier strings', () => {
  const parsed = parseMarkdownPage(`---
duration_seconds: 1593
fraction: 975.07
negative: -4
exponent: 1.5e3
zero: 0
published_date: 2026-09-22
published_period: 2025-10
quoted_count: "1593"
padded_id: 001593
oversize_id: 9007199254740993
overflow: 1e999
---
# Source
`, 'videos/example');
  assert.deepEqual(parsed.frontmatter, {
    duration_seconds: 1593, fraction: 975.07, negative: -4, exponent: 1500,
    zero: 0, published_date: '2026-09-22', published_period: '2025-10',
    quoted_count: '1593', padded_id: '001593', oversize_id: '9007199254740993', overflow: '1e999',
  });
  const result = pageSchemaComplianceIssues({ schemas: { videos: {
    path_prefix: 'videos', fields: { duration_seconds: { type: 'number' } }, additional_properties: true,
  } } }, { pagePath: 'videos/example.md', frontmatter: parsed.frontmatter });
  assert.deepEqual(result.issues, []);
});
