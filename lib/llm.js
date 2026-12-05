// dsh-workflow-runner —— DeepSeek chat-completion helper。
//
// 设计原则：尽可能复用 dsh 宿主侧的 LLM 路由；只有当 ctx.llm 不可用时才直接 fetch。
// 真实在线运行时（dsh web / desktop）：ctx.llm.resolveCallConfig() 给出 baseURL + 路由
// 字段，由 llm-deepseek-api-key 行负责注入 Authorization；这里走 raw fetch 即可。
// 独立运行模式（lib/standalone.js）：没 ctx，自己读 key 调同一端点。
//
// 历史管理由 lib/runtime.js 持有；本模块无状态。
'use strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
const COMPLETIONS_PATH = '/v1/chat/completions';

/**
 * 读取 DeepSeek API key（dsh 官方 + 用户级 .credentials.yaml 优先）。
 * 路径规则与 dsh-usage-dashboard/lib/balance.js 保持一致。
 *
 * @param {{credsOverride?: string|null}} [opts]
 * @returns {string|null}
 */
export function readConfiguredKey(opts = {}) {
  if (opts.credsOverride) return opts.credsOverride.trim();
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  const dirs = [process.env.DSH_HOME, path.join(HOME, '.dsh')].filter(Boolean);
  for (const d of dirs) {
    try {
      const t = fs.readFileSync(path.join(d, '.credentials.yaml'), 'utf8');
      const m = t.match(/DEEPSEEK_API_KEY["']?\s*:\s*["']?([A-Za-z0-9_-]{10,})["']?/);
      if (m) return m[1];
    } catch (_) { /* 文件不存在则跳 */ }
  }
  return null;
}

/**
 * Synchronous resolvers and standalone callers get a config immediately.
 * A host with an asynchronous resolver returns a promise for the same config.
 */
export function resolveEndpoint(ctx, model, provider) {
  const requested = { model: model || DEFAULT_MODEL };
  if (provider) requested.provider = provider;
  const credentials = ctx?.credentials;
  const baseUrl = credentials?.baseUrl || credentials?.endpoint || credentials?.apiBase || DEFAULT_BASE_URL;
  const fallback = { baseUrl: baseUrl.replace(/\/+$/, ''), model: requested.model };
  if (!ctx?.llm?.resolveCallConfig) return fallback;
  const normalize = (cfg) => ({
    baseUrl: (cfg?.baseUrl || cfg?.endpoint || cfg?.apiBase || fallback.baseUrl).replace(/\/+$/, ''),
    model: cfg?.model || requested.model,
    headers: cfg?.headers,
    apiKey: cfg?.apiKey,
  });
  try {
    const cfg = ctx.llm.resolveCallConfig(requested, undefined);
    return cfg && typeof cfg.then === 'function'
      ? Promise.resolve(cfg).then(normalize, () => fallback)
      : normalize(cfg);
  } catch (_) {
    return fallback;
  }
}

/**
 * Execute one DeepSeek chat-completion request.
 *
 * @param {object} args
 * @param {Array<{role:'system'|'user'|'assistant', content:string}>} args.messages
 * @param {string} [args.model] - model id, default 'deepseek-chat'
 * @param {string} [args.provider] - optional host provider override
 * @param {HeadersInit} [args.headers] - additional request headers
 * @param {number} [args.temperature]
 * @param {number} [args.maxTokens]
 * @param {string} [args.apiKey] - override; if null/undefined we'll read it
 * @param {string} [args.baseUrl] - override; default https://api.deepseek.com
 * @param {number} [args.timeoutMs] - default 300000 (5 minutes for long agent asks)
 * @param {object} [ctx] - cordis plugin context (optional, for route and credentials)
 * @returns {Promise<{content: string, usage: object, raw: object}>}
 */
export async function chat(args, ctx) {
  const endpoint = await resolveEndpoint(ctx, args.model, args.provider);
  const credentials = ctx?.credentials;
  const baseUrl = (args.baseUrl || endpoint.baseUrl).replace(/\/+$/, '');
  const url = baseUrl.endsWith('/chat/completions') ? baseUrl
    : baseUrl.endsWith('/v1') ? baseUrl + '/chat/completions' : baseUrl + COMPLETIONS_PATH;
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const config of [credentials, endpoint, args]) {
    for (const [name, value] of new Headers(config?.headers)) headers.set(name, value);
    if (config?.apiKey) headers.set('authorization', 'Bearer ' + config.apiKey);
  }
  if (!headers.get('authorization') && !headers.get('x-api-key')) {
    const apiKey = credentials?.DEEPSEEK_API_KEY
      || await credentials?.get?.('DEEPSEEK_API_KEY') || readConfiguredKey();
    if (!apiKey) {
      const err = new Error('DeepSeek API key not configured (set DEEPSEEK_API_KEY or add to $DSH_HOME/.credentials.yaml)');
      err.code = 'NO_API_KEY';
      throw err;
    }
    headers.set('authorization', 'Bearer ' + apiKey);
  }
  const body = {
    model: endpoint.model,
    messages: args.messages,
    stream: false,
  };
  if (typeof args.temperature === 'number') body.temperature = args.temperature;
  if (typeof args.maxTokens === 'number') body.max_tokens = args.maxTokens;
  if (args.responseFormat && typeof args.responseFormat === 'object') {
    body.response_format = args.responseFormat;
  }

  const controller = new AbortController();
  const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 300_000;
  const t = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(t);
    if (err && err.name === 'AbortError') {
      const e = new Error('chat completion timed out after ' + timeoutMs + 'ms');
      e.code = 'TIMEOUT';
      throw e;
    }
    throw err;
  }
  clearTimeout(t);

  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    const e = new Error(`chat completion returned non-JSON (${res.status}): ${text.slice(0, 500)}`);
    e.code = 'BAD_RESPONSE';
    throw e;
  }
  if (!res.ok) {
    const msg = (parsed && parsed.error && parsed.error.message) || `HTTP ${res.status}`;
    const e = new Error(msg);
    e.code = 'HTTP_' + res.status;
    e.status = res.status;
    e.raw = parsed;
    // The provider's own cooldown, when it says one. The concurrency
    // governor uses it: a 429 with a Retry-After freezes new dispatches for
    // that long, instead of guessing.
    const retryAfter = res.headers?.get?.('retry-after');
    if (retryAfter !== undefined && retryAfter !== null && retryAfter !== '') {
      e.retryAfterMs = parseRetryAfter(retryAfter);
    }
    throw e;
  }
  const choice = (parsed.choices || [])[0];
  return {
    content: choice ? (choice.message && choice.message.content) || '' : '',
    usage: parsed.usage || {},
    raw: parsed,
  };
}

/**
 * A `Retry-After` header, in milliseconds.
 *
 * The header is either a number of SECONDS or an HTTP date. Both appear in
 * the wild, so both are read; anything unparseable yields undefined, which
 * the governor reads as "the provider did not say".
 *
 * @param {string} value
 * @returns {number|undefined}
 */
function parseRetryAfter(value) {
  const text = String(value).trim();
  if (text === '') return undefined;
  // A number of seconds.
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.max(0, seconds * 1000);
  }
  // An HTTP date.
  const when = Date.parse(text);
  if (Number.isNaN(when)) return undefined;
  return Math.max(0, when - Date.now());
}
