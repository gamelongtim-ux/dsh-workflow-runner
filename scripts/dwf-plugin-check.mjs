// The plugin entry must load, and the bundled skill must be there for the
// brief tool to hand out.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');

const savedWorkflows = await import(pathToFileURL(join(repoRoot, 'lib', 'saved-workflows.js')).href);
const rendered = savedWorkflows.renderSavedWorkflowSource(
  'demo',
  'await world.run("node", ["--version"]);\nawait world.run(\'git\', ["status"]);\nawait world.run("node", ["--help"]);',
  'A demo workflow',
  'When checking saved-workflow helpers',
  { target: { type: 'string', default: 'src', description: 'the target directory' } },
);
const meta = savedWorkflows.parseFrontmatter(rendered);
assert.equal(meta.name, 'demo');
assert.equal(meta.description, 'A demo workflow');
assert.equal(meta.whenToUse, 'When checking saved-workflow helpers');
assert.deepEqual(meta.args.target, {
  type: 'string',
  default: 'src',
  description: 'the target directory',
});
assert.equal(savedWorkflows.parseFrontmatter('await world.run("node");'), null);
assert.deepEqual(savedWorkflows.extractWorldRunCommands(rendered), ['node', 'git']);
console.log('saved-workflow helpers ok');

const plugin = await import(pathToFileURL(join(repoRoot, 'lib', 'plugin.js')).href);
const names = Object.keys(plugin).sort();
if (!names.includes('apply')) {
  console.error('no apply export:', names);
  process.exit(1);
}
console.log('plugin exports ok:', names.join(', '));

const standaloneUrl = pathToFileURL(join(repoRoot, 'lib', 'standalone.js')).href;
const standalone = spawnSync(process.execPath, [
  '--input-type=module',
  '-e',
  `process.argv = [process.argv[0], 'standalone-check', '0']; await import(${JSON.stringify(standaloneUrl)}); process.exit(0);`,
], { cwd: repoRoot, encoding: 'utf8', timeout: 10_000 });
if (standalone.status !== 0) {
  console.error('standalone import failed:', standalone.stderr || standalone.stdout);
  process.exit(1);
}
console.log('standalone imports ok');

const skill = readFileSync(join(repoRoot, 'skill', 'dynamic-workflows', 'SKILL.md'), 'utf8');
if (!skill.includes('name: dynamic-workflows')) {
  console.error('the skill has no frontmatter');
  process.exit(1);
}
console.log('the skill is there,', skill.length, 'bytes');

// The graph view is a separate module the editor imports; if it goes missing
// the Graphs tab dies silently, because the import is static and the page
// still loads.
const graphView = await import(pathToFileURL(join(repoRoot, 'public', 'graph-view.js')).href);
if (typeof graphView.renderGraphs !== 'function') {
  console.error('public/graph-view.js does not export renderGraphs');
  process.exit(1);
}
console.log('the graph view is there');
