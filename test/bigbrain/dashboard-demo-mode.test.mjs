import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
  buildDemoExplorer,
  buildDemoExplorerFile,
  buildDemoDashboard,
  buildDemoGraph,
  buildDemoGraphFlowInputs,
  buildDemoPagePreview,
  buildDemoTaskSections,
  buildDemoTasks,
  demoTitleForNode,
} from '../../src/dashboard-client/demo-mode.js';

test('demo sessions use a self-contained synthetic graph, tasks and file tree', () => {
  const demo = buildDemoDashboard('seed-a');
  const { nodes, edges } = demo.graph;
  const slugs = new Set(nodes.map(node => node.slug));
  assert.equal(slugs.size, nodes.length);
  assert.ok(edges.length > 0);
  assert.ok(edges.every(({ source, target }) => slugs.has(source) && slugs.has(target)));
  assert.ok(nodes.every(node => new RegExp(`^${node.type}/sample-[1-5]$`).test(node.slug)));
  assert.ok(demo.tasks.sections[0].items.every(task => slugs.has(task.slug)));
  assert.deepEqual(new Set(demo.explorer.root.children.flatMap(group => group.children.map(file => file.path))), new Set(nodes.map(node => node.slug + '.md')));
  assert.deepEqual(buildDemoGraph('seed-a'), demo.graph);
  assert.notDeepEqual(buildDemoGraph('seed-b').nodes, demo.graph.nodes);
});

test('demo flow inputs provide safe source channels and sender avatars', () => {
  const inputs = buildDemoGraphFlowInputs([
    { slug: 'sources/one', title: 'Private source one', type: 'sources' },
    { slug: 'sources/two', title: 'Private source two', type: 'sources' },
    { slug: 'sources/three', title: 'Private source three', type: 'sources' },
    { slug: 'sources/four', title: 'Private source four', type: 'sources' },
    { slug: 'sources/five', title: 'Private source five', type: 'sources' },
  ], 'seed-a');

  assert.deepEqual(inputs.map((item) => item.input_source.type).sort(), ['calendar', 'gmail', 'granola', 'slack', 'whatsapp']);
  assert.equal(inputs.every((item) => item.demo_input && item.input_sender?.name), true);
  assert.equal(inputs.every((item) => item.source_message && item.target_count === 1 && item.target_pages?.length === 1), true);
  assert.doesNotMatch(inputs[0].input_sender.name, /Private source|real/i);
  assert.deepEqual(buildDemoGraphFlowInputs([{ slug: 'sources/one' }], 'seed-a'), buildDemoGraphFlowInputs([{ slug: 'sources/one' }], 'seed-a'));
});

test('demo tasks remove assignees and provide safe task copy', () => {
  const tasks = [{ slug: 'tasks/real-task', title: 'Real Task', status: 'in_progress', assignees: [{ name: 'Real Person' }] }];
  const demo = buildDemoTasks(tasks, 'seed-a');
  assert.equal(demo.length, 1);
  assert.notEqual(demo[0].title, tasks[0].title);
  assert.deepEqual(demo[0].assignees, []);
  assert.doesNotMatch(demo[0].markdown, /Real Task|Real Person/);
  assert.equal(buildDemoTaskSections([{ heading: 'Today', items: tasks }], 'seed-a')[0].items[0].title, demo[0].title);
});

test('demo page previews use type-specific synthetic templates without links', () => {
  const preview = buildDemoPagePreview({ slug: 'people/real-person', title: 'Real Person', type: 'people' }, 'seed-a');
  assert.equal(preview.status, 'ready');
  assert.equal(preview.demo, true);
  assert.equal(preview.slug, 'people/real-person');
  assert.notEqual(preview.title, 'Real Person');
  assert.match(preview.summary, /fictional contact/i);
  assert.match(preview.markdown, /Example collaborator/);
  assert.deepEqual(preview.links, { outgoing: [], backlinks: [] });
  assert.doesNotMatch(preview.path, /real-person/);
  assert.equal(demoTitleForNode({ slug: 'people/real-person', type: 'people' }, 'seed-a'), preview.title);
});

test('demo explorer masks file names and file previews', () => {
  const explorer = buildDemoExplorer({
    root: {
      type: 'directory',
      path: '',
      name: 'brain',
      children: [{ type: 'directory', path: 'people', name: 'people', children: [{ type: 'file', path: 'people/real-person.md', name: 'real-person.md', kind: 'markdown' }] }],
    },
    recent: { files: [{ type: 'file', path: 'projects/real-project.md', name: 'real-project.md', kind: 'markdown' }] },
  }, 'seed-a');
  assert.notEqual(explorer.root.children[0].children[0].name, 'real-person.md');
  assert.notEqual(explorer.recent.files[0].name, 'real-project.md');
  const file = buildDemoExplorerFile('people/real-person.md', { kind: 'markdown' }, 'seed-a');
  assert.equal(file.demo, true);
  assert.equal(file.kind, 'markdown');
  assert.doesNotMatch(file.path, /real-person/);
  assert.doesNotMatch(file.text, /real-person|Real Person/i);
  assert.equal(file.blob_url, null);
});

test('dashboard exposes Demo mode as a persistent graph setting and privacy boundary', async () => {
  const main = await fs.readFile(new URL('../../src/dashboard-client/main.jsx', import.meta.url), 'utf8');
  assert.match(main, /saved\.demoMode/);
  assert.match(main, /localStorage\.setItem\('bigbrain:graph-preferences'/);
  assert.match(main, /DropdownMenu\.CheckboxItem[\s\S]*checked=\{demoMode\}/);
  assert.match(main, /if \(demoModeRef\.current\) \{[\s\S]*buildDemoPagePreview/);
  assert.match(main, /!preview\?\.demo/);
  assert.match(main, /buildDemoGraphFlowInputs/);
  assert.match(main, /GraphFlowInputMarkers/);
  assert.match(main, /Slack/);
});

test('Demo mode uses Shift+D while D is reserved for domain filtering', async () => {
  const main = await fs.readFile(new URL('../../src/dashboard-client/main.jsx', import.meta.url), 'utf8');
  assert.match(main, /settings-demo-toggle/);
  assert.match(main, /key === 'd' && event\.shiftKey/);
  assert.match(main, /handleDemoModeChange\(!demoModeRef\.current\)/);
  assert.match(main, /nextGraphDomainFilter\(current, domains\)/);
  assert.doesNotMatch(main, /graph-demo-toggle/);
});

test('Demo mode keeps outbound flow context when the task list is empty', async () => {
  const main = await fs.readFile(new URL('../../src/dashboard-client/main.jsx', import.meta.url), 'utf8');
  assert.match(main, /const graphTaskNodes = useMemo\(\(\) =>/);
  assert.match(main, /node\?\.type === 'tasks'/);
  assert.match(main, /return taskItems\.length \|\| !demoMode \? taskItems : graphTaskNodes/);
});
