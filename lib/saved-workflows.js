'use strict';
import { promises as fsPromises } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';

export function sendJson(res, code, payload) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export function sendText(res, code, type, body) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const LIMIT = 256 * 1024;
    req.on('data', (c) => {
      total += c.length;
      if (total > LIMIT) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Decide where saved workflow files live. Plugin Config can override via
 * workflowsDir; default = $DSH_HOME/workflows/. The dir is created on
 * first save / list.
 *
 * @param {object} [config]
 * @returns {string}
 */
export function resolveWorkflowsDir(config) {
  if (config && typeof config.workflowsDir === 'string' && config.workflowsDir) {
    return resolvePath(config.workflowsDir);
  }
  const home = process.env.DSH_HOME || process.env.HOME || process.env.USERPROFILE || '.';
  return resolvePath(join(home, 'workflows'));
}

/**
 * Parse the JSDoc-style dsh-workflow frontmatter at the top of a saved
 * script. Returns { name, description, whenToUse, args } or null if no
 * frontmatter is present.
 *
 * @param {string} source
 * @returns {{ name: string|null, description: string|null, whenToUse: string|null, args: Record<string, object> }|null}
 */
export function parseFrontmatter(source) {
  const m = source.match(/^\s*\/\*\*\s*dsh-workflow\s*([\s\S]*?)\*\//);
  if (!m) return null;
  const body = m[1];
  const result = { name: null, description: null, whenToUse: null, args: {} };
  const fieldRe = /@(\w+)\s+([^\n@]+)/g;
  let fm;
  while ((fm = fieldRe.exec(body)) !== null) {
    const key = fm[1];
    const val = fm[2].trim();
    if (key === 'name') result.name = val;
    else if (key === 'description') result.description = val;
    else if (key === 'whenToUse') result.whenToUse = val;
    else if (key === 'arg') {
      // @arg name {type=default} description
      const am = val.match(/^(\S+)\s+\{([^}]*)\}(.*)$/);
      if (am) {
        const argName = am[1];
        const typeStr = am[2].trim();
        const desc = am[3].trim();
        const tm = typeStr.match(/^(\w+)(?:=(.+))?$/);
        if (tm) {
          let def;
          if (tm[2] !== undefined) {
            try { def = JSON.parse(tm[2]); } catch (_) { def = tm[2]; }
          }
          result.args[argName] = { type: tm[1], default: def, description: desc };
        }
      }
    }
  }
  return result;
}

/**
 * Render a saved workflow file: frontmatter (JSDoc-style) + script body.
 * Round-trips through parseFrontmatter on read.
 *
 * @param {string} name
 * @param {string} script
 * @param {string|null} description
 * @param {string|null} whenToUse
 * @param {Record<string, object>|null} args
 * @returns {string}
 */
export function renderSavedWorkflowSource(name, script, description, whenToUse, args) {
  const argLines = [];
  if (args && typeof args === 'object') {
    for (const [an, av] of Object.entries(args)) {
      if (!av || typeof av !== 'object') continue;
      const t = String(av.type || 'string');
      const def = av.default !== undefined ? `=${JSON.stringify(av.default)}` : '';
      const desc = av.description ? ` ${av.description}` : '';
      argLines.push(` * @arg ${an} {${t}${def}}${desc}`);
    }
  }
  const desc = description ? ` * @description ${description}\n` : '';
  const when = whenToUse ? ` * @whenToUse ${whenToUse}\n` : '';
  const fm = [
    `/** dsh-workflow`,
    ` * @name ${name}`,
    desc,
    when,
    ...argLines,
    ` */`,
    '',
  ].filter(Boolean).join('\n');
  return fm + (script.startsWith("'use strict'") || script.startsWith('"use strict"')
    ? script
    : `'use strict';\n` + script);
}

/**
 * List saved workflows in `dir`. Returns an array of metadata objects.
 *
 * @param {string} dir
 * @returns {Promise<Array<object>>}
 */
export async function listSavedWorkflows(dir) {
  let entries;
  try { entries = await fsPromises.readdir(dir, { withFileTypes: true }); }
  catch (_) { return []; }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.mjs')) continue;
    const name = ent.name.slice(0, -'.mjs'.length);
    const full = join(dir, ent.name);
    let content = '';
    try { content = await readFile(full, 'utf8'); } catch (_) { continue; }
    const meta = parseFrontmatter(content) || {};
    out.push({
      name,
      description: meta.description,
      whenToUse: meta.whenToUse,
      args: meta.args || {},
      path: full,
      size: content.length,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Extract the literal first argument of every `world.run(...)` call in a
 * script source, deduped. Static analysis only — dynamic strings (template
 * literals with `${}`, variables) come through as the literal text up to the
 * first interpolation, which is "good enough" for the confirm modal: it lists
 * *what the script is clearly going to call*, and dynamic strings still appear
 * (so the user sees something like "node" and is not surprised). The runtime
 * is the safety net; this is the warning.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function extractWorldRunCommands(source) {
  const re = /world\.run\s*\(\s*["']([^"']+)["']/g;
  const seen = new Set();
  let m;
  while ((m = re.exec(source)) !== null) seen.add(m[1]);
  return Array.from(seen);
}
