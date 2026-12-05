import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

// Exercise the editor's pure functions without starting its DOM event handlers.
const editor = readFileSync(new URL('../public/editor.js', import.meta.url), 'utf8');
const functions = ['escapeHtml', 'mdInline'].map(name => {
  const match = editor.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'));
  assert.ok(match, name);
  return match[0];
});
const render = vm.runInNewContext(functions.join('\n') + '\nmdInline');
for (const href of ['javascript:foo', 'DATA:text/html,foo', 'vbscript:foo', 'java\tscript:foo',
  '//other', '/\\other', '/\n/other', 'javascript&#58;foo']) {
  assert.equal(render(`[<label>](${href})`), '&lt;label&gt;', href);
}
for (const href of ['https://example.org', 'http://example.org', 'mailto:a@example.org', '/path', './p', '../p', '#p']) {
  assert.equal(render(`[label](${href})`), `<a href="${href}" target="_blank" rel="noopener">label</a>`);
}
assert.match(render('[label](/?a="x"&b=**y**)'), /href="\/\?a=&quot;x&quot;&amp;b=\*\*y\*\*"/);
assert.match(render('**[label](/path)**'), /^<strong><a .*<\/a><\/strong>$/);
console.log('Markdown links passed');

const home = mkdtempSync(join(tmpdir(), 'dwf-llm-'));
try {
  process.env.HOME = process.env.DSH_HOME = home;
  delete process.env.DEEPSEEK_API_KEY;
  const { chat } = await import('../lib/llm.js');
  const args = { messages: [], model: 'requested' };
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, headers: new Headers(options.headers), body: JSON.parse(options.body) };
    return new Response('{}');
  };
  await assert.rejects(chat(args), { code: 'NO_API_KEY' });
  const ctx = { llm: { async resolveCallConfig(input) {
    assert.deepEqual(input, { model: 'requested' });
    return { endpoint: 'https://host.example/v1/', model: 'resolved',
      headers: { Authorization: 'Custom host', 'X-Route': 'primary' } };
  } } };
  await chat(args, ctx);
  assert.equal(request.url, 'https://host.example/v1/chat/completions');
  assert.equal(request.body.model, 'resolved');
  assert.equal(request.headers.get('authorization'), 'Custom host');
  assert.equal(request.headers.get('x-route'), 'primary');
  assert.equal(request.headers.get('content-type'), 'application/json');
  ctx.llm.resolveCallConfig = () => ({ apiKey: 'host-key', model: 'alias' });
  await chat({ ...args, baseUrl: 'https://override.example' }, ctx);
  assert.equal(request.body.model, 'alias');
  assert.equal(request.url, 'https://override.example/v1/chat/completions');
  assert.equal(request.headers.get('authorization'), 'Bearer host-key');
  await chat(args, { credentials: new Map([['DEEPSEEK_API_KEY', 'service-key']]) });
  assert.equal(request.headers.get('authorization'), 'Bearer service-key');
  process.env.DEEPSEEK_API_KEY = 'standalone-key';
  await chat(args);
  assert.equal(request.headers.get('authorization'), 'Bearer standalone-key');
  console.log('Host routing, credentials and standalone fallback passed');
} finally {
  rmSync(home, { recursive: true, force: true });
}
