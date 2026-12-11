import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLinks, resolveMarkdownLink } from '../../src/bigbrain/markdown.js';

test('encoded filenames resolve from relative and canonical markdown links', () => {
  for (const target of ['../projects/.raw/Diffusing%20AI%20Overview.md', 'projects/.raw/Diffusing%20AI%20Overview.md']) {
    assert.equal(resolveMarkdownLink('people/kaz-hussain', target), 'projects/.raw/Diffusing AI Overview');
  }
  assert.equal(resolveMarkdownLink('projects/example', './caf%C3%A9.md#summary'), 'projects/café');
  assert.equal(resolveMarkdownLink('projects/example', './100%25.md'), 'projects/100%');
  assert.equal(resolveMarkdownLink('projects/example', './literal%2520.md'), 'projects/literal%20');
  assert.equal(resolveMarkdownLink('projects/example', './invalid%ZZ.md'), 'projects/invalid%ZZ');
  assert.equal(resolveMarkdownLink('projects/example', './reserved%2Fname.md'), 'projects/reserved%2Fname');
});

test('external URI schemes and network references never become Brain links', () => {
  for (const target of ['chatgpt-conversation://conversation-id', 'https://example.com', 'mailto:person@example.com', 'tel:+123', 'obsidian://open', 'custom+app.v1:record', '//example.com/page', '#summary']) {
    assert.equal(resolveMarkdownLink('protocol/health-and-wellness', ` ${target} `), null);
    assert.deepEqual(extractLinks(`[external](${target})`, 'protocol/health-and-wellness'), []);
  }
  assert.equal(resolveMarkdownLink('people/kaz-hussain', '../projects/example.md'), 'projects/example');
});


test('angle-wrapped external destinations stay external including parentheses and titles', () => {
  for (const target of [
    '<https://example.com/report_(2026)>',
    '<https://example.com/page> "A title"',
    "<mailto:person@example.com> 'Contact'",
    '<custom+app.v1:record>', '<//example.com/page>', '<#section>',
  ]) {
    assert.equal(resolveMarkdownLink('articles/example', target), null);
    assert.deepEqual(extractLinks(`[Source](${target})`, 'articles/example'), []);
  }
});

test('angle-wrapped internal links retain genuine targets and raw destination syntax', () => {
  const target = '<../projects/Plan (2026).md#notes> "Plan title"';
  assert.deepEqual(extractLinks(`[Plan](${target}) [Missing](<../people/missing.md>)`, 'articles/example'), [
    { linkText: 'Plan', targetRaw: target, toSlug: 'projects/Plan (2026)', kind: 'markdown' },
    { linkText: 'Missing', targetRaw: '<../people/missing.md>', toSlug: 'people/missing', kind: 'markdown' },
  ]);
  assert.equal(resolveMarkdownLink('articles/example', '<../projects/caf%C3%A9.md>'), 'projects/café');
  assert.deepEqual(extractLinks('[PDF](<./raw/Report (2026).pdf>)', 'articles/example'), [
    { linkText: 'PDF', targetRaw: '<./raw/Report (2026).pdf>', toSlug: 'articles/raw/Report (2026).pdf', kind: 'asset' },
  ]);
});
