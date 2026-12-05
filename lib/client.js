// dsh-workflow-runner —— 浏览器半边：注册 3 个 cordis slot。
//
// 设计原则：本插件的"工作台"主体在 server 自挂的 /workflow 页里（同源 iframe / new-window）；
// 三个 slot 仅暴露入口与状态徽章，避免在 React renderless slot 内跑副作用带来的壳子冲突。
//
// 注册的 slot：
//   1) conversation.composer.dock（button）  —— 点击 → window.open('/workflow/?from=dsh')
//                                            打开工作台（编辑器 + 实时面板）
//   2) conversation.chat.turnTail（card）    —— 显示当前活跃 run 的状态徽章，可点击放大看产物
//   3) shell.overlay（dot）                  —— 右上角浮动小圆点，活动 run 时呼吸，否则静默
//
// 所有组件都是无 hooks 的 React 纯函数，与 dsh 壳子的 React 实例共存。
// 实时数据通过 fetch('/workflow/api/state') 拉一次（不开轮询；过时的"看 monitor"链接即可）。
//
'use strict';
(function register() {
  const TRIGGER_LABEL = () => '▶ Workflow';
  const BADGE_POLL_MS = 1500;

  /**
   * The dashboard lives at the host-configured editor URL, defaulting to
   * /workflow/. Force a trailing slash on the path while keeping any query
   * string, hash or origin the host supplied.
   */
  function getDashboardPath() {
    const configured = (typeof window !== 'undefined' && window.__DSH_CONFIG__
      && window.__DSH_CONFIG__.workflowEditorUrl) || '/workflow/';
    const hashIndex = configured.indexOf('#');
    const hash = hashIndex >= 0 ? configured.slice(hashIndex) : '';
    const beforeHash = hashIndex >= 0 ? configured.slice(0, hashIndex) : configured;
    const queryIndex = beforeHash.indexOf('?');
    const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
    const base = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    return (base.endsWith('/') ? base : base + '/') + query + hash;
  }

  /** Append ?from=dsh (or &from=dsh) before any hash. */
  function withFromDsh(path) {
    const hashIndex = path.indexOf('#');
    const hash = hashIndex >= 0 ? path.slice(hashIndex) : '';
    const beforeHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
    const sep = beforeHash.includes('?') ? '&' : '?';
    return beforeHash + sep + 'from=dsh' + hash;
  }

  /** API endpoint under the dashboard path, ignoring a configured query/hash. */
  function dashboardEndpoint(suffix) {
    const path = getDashboardPath();
    const hashIndex = path.indexOf('#');
    const beforeHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
    const queryIndex = beforeHash.indexOf('?');
    return (queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash) + suffix;
  }

  function describeRun(active) {
    const run = (active && active.run) || {};
    const phase = active && active.snapshot && active.snapshot.currentPhase;
    const status = run.status || 'running';
    return phase ? `${phase} (${status})` : status;
  }

  /** Returns the most recent active run (status starting/running), or null. */
  async function fetchActive() {
    try {
      const r = await fetch(dashboardEndpoint('api/list'));
      if (!r.ok) return null;
      const j = await r.json();
      const runs = (j.runs || []).filter((x) => x.status === 'starting' || x.status === 'running');
      if (runs.length === 0) return null;
      runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      const run = runs[0];
      const det = await fetch(dashboardEndpoint('api/state?runId=') + encodeURIComponent(run.runId));
      if (!det.ok) return { run, snapshot: null };
      const snap = await det.json();
      return { run, snapshot: snap };
    } catch (_) { return null; }
  }

  /** Trigger button: opens editor+viewer in a new window. */
  function TriggerButton(_props) {
    let react = null;
    try {
      react = require_or_react_shim();
    } catch (_) {}
    const open = () => {
      const dash = getDashboardPath();
      try { window.open(withFromDsh(dash), '_blank', 'noopener,noreferrer'); }
      catch (_) { /* window.open blocked — fall back to in-shell navigation */ location.href = dash; }
    };
    if (!react) {
      const btn = document.createElement('button');
      btn.textContent = '▶ Workflow';
      btn.style.cssText = 'margin:0 4px;padding:4px 10px;border-radius:6px;border:1px solid var(--line,#2a2f39);background:var(--panel-2,#1f232c);color:var(--text,#e6e6ea);cursor:pointer';
      btn.addEventListener('click', open);
      return btn;
    }
    return react.createElement('button', { onClick: open, title: 'Open workflow runner', style: { margin: '0 4px', padding: '4px 10px', borderRadius: '6px', border: '1px solid var(--line)', background: 'var(--panel-2)', color: 'var(--text)', cursor: 'pointer', font: 'inherit' } }, '▶ Workflow');
  }

  /**
   * Tail card: passive summary of the most recent run.
   * Pure-function: renders "● Workflow: phase X (running)" + an Open monitor button.
   * No hooks — so it can't poll live. The host app can trigger re-render via state change
   * on conversation turn end (which is when this slot re-renders).
   */
  function WorkflowTail(_props) {
    let react = null;
    try { react = require_or_react_shim(); } catch (_) {}
    const openMonitor = () => {
      const dash = getDashboardPath();
      try { window.open(withFromDsh(dash), '_blank'); } catch (_) {}
    };
    const hydrate = (el) => {
      if (!el || el.dataset.wfrFetched === '1') return;
      el.dataset.wfrFetched = '1';
      fetchActive().then((active) => {
        const label = el.querySelector('[data-wfr-tail-label]');
        if (!label) return;
        if (active) {
          label.textContent = '● Workflow: ' + describeRun(active);
          label.style.color = 'var(--accent,#6ea8ff)';
          el.title = 'Run ' + ((active.run && active.run.runId) || '') +
            (active.snapshot && active.snapshot.currentPhase ? ' · phase ' + active.snapshot.currentPhase : '');
        } else {
          el.title = 'No active workflow run';
        }
      });
    };
    if (!react) {
      const card = document.createElement('div');
      card.style.cssText = 'background:var(--panel,#171a21);border:1px solid var(--line,#2a2f39);border-radius:8px;padding:8px 10px;color:var(--text,#e6e6ea);display:flex;gap:8px;align-items:center';
      const label = document.createElement('span');
      label.dataset.wfrTailLabel = '1';
      label.textContent = '● Workflow ran — ';
      const link = document.createElement('a');
      link.textContent = 'Open monitor';
      link.href = '#';
      link.style.cssText = 'color:var(--accent,#6ea8ff);text-decoration:none';
      link.addEventListener('click', (e) => { e.preventDefault(); openMonitor(); });
      card.appendChild(label);
      card.appendChild(link);
      hydrate(card);
      return card;
    }
    return react.createElement('div', {
      ref: hydrate,
      style: {
        background: 'var(--panel,#171a21)', border: '1px solid var(--line,#2a2f39)',
        borderRadius: '8px', padding: '10px 12px', margin: '6px 0',
        display: 'flex', gap: '8px', alignItems: 'center',
        color: 'var(--text,#e6e6ea)',
      },
    },
      react.createElement('span', {
        'data-wfr-tail-label': '1',
        style: { color: 'var(--muted,#9aa3b2)' },
      }, '● Workflow run'),
      react.createElement('a', {
        href: '#', onClick: (e) => { if (e && e.preventDefault) e.preventDefault(); openMonitor(); },
        style: { color: 'var(--accent,#6ea8ff)', textDecoration: 'none', marginLeft: 'auto' },
      }, 'Open monitor'),
    );
  }

  /**
   * Floating dot: small ● indicator top-right of viewport. Pure-function-ish: hides itself on mount
   * and only inserts itself into the DOM tree reactively via shell.overlay slot rendering.
   * No hooks; the actual visibility is rendered once based on host props + a single fetch on mount.
   */
  function FloatingDot(props) {
    let react = null;
    try { react = require_or_react_shim(); } catch (_) {}
    const openMonitor = () => {
      const dash = getDashboardPath();
      try { window.open(withFromDsh(dash), '_blank'); } catch (_) {}
    };
    const hydrate = (el) => {
      if (!el || el.dataset.wfrFetched === '1') return;
      el.dataset.wfrFetched = '1';
      fetchActive().then((active) => {
        const dot = el.querySelector('[data-wfr-dot]');
        const label = el.querySelector('[data-wfr-label]');
        if (!dot) return;
        if (active) {
          dot.style.background = 'var(--accent,#6ea8ff)';
          dot.style.boxShadow = '0 0 0 3px rgba(110,168,255,0.25)';
          if (label) label.textContent = 'Workflow · ' + describeRun(active);
          el.title = 'Run ' + ((active.run && active.run.runId) || '') +
            (active.snapshot && active.snapshot.currentPhase ? ' · phase ' + active.snapshot.currentPhase : '');
        } else {
          el.title = 'No active workflow run';
        }
      });
    };
    if (!react) {
      const wrap = document.createElement('div');
      wrap.dataset.wfrOverlay = 'true';
      wrap.title = 'dsh-workflow-runner floating monitor';
      wrap.style.cssText = 'position:fixed;top:60px;right:20px;z-index:9999;background:var(--panel-2,#1f232c);border:1px solid var(--line,#2a2f39);border-radius:999px;padding:4px 10px;cursor:pointer;display:flex;align-items:center;gap:6px;box-shadow:0 6px 18px rgba(0,0,0,0.4);color:var(--muted,#9aa3b2);font:12px system-ui';
      const dot = document.createElement('span');
      dot.dataset.wfrDot = '1';
      dot.style.cssText = 'display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--muted,#9aa3b2)';
      const label = document.createElement('span');
      label.dataset.wfrLabel = '1';
      label.textContent = 'Workflow';
      wrap.appendChild(dot);
      wrap.appendChild(label);
      wrap.addEventListener('click', openMonitor);
      hydrate(wrap);
      return wrap;
    }
    return react.createElement('div', {
      ref: hydrate,
      'data-wfr-overlay': 'true',
      title: 'dsh-workflow-runner floating monitor',
      onClick: openMonitor,
      style: {
        position: 'fixed', top: '60px', right: '20px', zIndex: 9999,
        background: 'var(--panel-2,#1f232c)', border: '1px solid var(--line,#2a2f39)',
        borderRadius: '999px', padding: '4px 10px', cursor: 'pointer',
        display: 'flex', alignItems: 'center', gap: '6px',
        boxShadow: '0 6px 18px rgba(0,0,0,0.4)',
        color: 'var(--muted,#9aa3b2)', font: '12px system-ui',
      },
    },
      react.createElement('span', {
        'data-wfr-dot': '1',
        style: {
          display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%',
          background: 'var(--muted,#9aa3b2)',
        },
      }),
      react.createElement('span', { 'data-wfr-label': '1' }, 'Workflow'),
    );
  }

  /** tries require('react') when the host exposes it; falls back to null. */
  function require_or_react_shim() {
    try {
      const m = { exports: {} };
      // emulate `require('react')`: use webpack-ish wrapper
      const req = globalThis.require || (globalThis.__non_webpack_require__ || function (id) { return globalThis[id]; });
      // The host exposes React via factory require() in dsh plugins; in browser cordis
      // contexts the factory gets `require` as an arg, so this branch runs at runtime
      // only when that require is available. As a fallback, we sniff `globalThis.React`
      // and wrap it.
      let react = null;
      try { react = req.call ? req('react') : (globalThis.React || null); }
      catch (_) { react = globalThis.React || null; }
      if (react && react.createElement) return react;
    } catch (_) { /* ignore */ }
    // Fallback mini-react shim using plain DOM for the trigger button only.
    // This branch only renders the trigger button in non-React environments.
    return null;
  }

  // ---- module registration (per usage-dashboard pattern) ----

  const factory = (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const react = require('react');

    /**
     * @typedef {object} HostCtx
     * @property {object} slots
     * @property {Function} slots.inject
     * @property {Function} slots.register
     */

    /** @param {HostCtx} ctx */
    function apply(ctx) {
      // 1) Composer dock button
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        key: 'dsh-workflow-runner-trigger',
        order: 60,
        label: TRIGGER_LABEL,
      }, TriggerButton));

      // 2) Tail card under each assistant turn
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        key: 'dsh-workflow-runner-card',
        order: 50,
        label: () => 'Workflow run',
      }, () => react.createElement(WorkflowTail, null)));

      // 3) Floating overlay (top-right)
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        key: 'dsh-workflow-runner-monitor',
        order: 9999,
        label: () => 'Workflow runner',
      }, () => react.createElement(FloatingDot, null)));

      // 4) Slash command view: claim the slot for our /workflow command.
      // The host's commandview slot is shared per-key; we register a
      // hidden component (returns null) so the host's own result row is
      // the only thing the user sees, and that row already contains the
      // editor URL the server returned.
      const HiddenWorkflowCommand = () => null;
      ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
        name: 'conversation.chat.commandview',
        key: 'dsh-workflow-runner-command',
      }, HiddenWorkflowCommand));

      // 5) v0.7.0: Settings → Plugins card. Register a React component
      // for the dsh-workflow-runner namespace. dsh pairs this with the
      // server-side installSection() call (lib/plugin.js); the host
      // renders the form using the Config schema, and the form's
      // onChange routes through the legacy.update() channel which
      // fires our setSource() callback. We only show a tiny "open
      // editor" link here — the actual config UI is host-rendered
      // from the schema, and the running editor is a richer place to
      // tweak things in real time.
      const OpenEditorLink = () => react.createElement(
        'a',
        {
          href: getDashboardPath(),
          target: '_blank',
          rel: 'noopener',
          style: { color: 'var(--accent)', textDecoration: 'underline', font: 'inherit' },
        },
        'Open workflow editor ↗',
      );
      ctx.slots.inject('settings.plugin.item', () => ctx.slots.register({
        name: 'settings.plugin.item',
        key: 'dsh-workflow-runner-settings',
        namespace: 'dsh-workflow-runner',
      }, OpenEditorLink));
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    return module.exports;
  };

  window.__ModuleLoader__.load({ id: 'dsh-workflow-runner', factory });
  window.__ModuleLoader__.load({ id: 'dsh-workflow-runner-client', factory });
})();
