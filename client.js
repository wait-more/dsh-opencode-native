/* dsh-opencode-native — only a small read-only row badge.
 *
 * Does NOT register a model seat, settings page, composer control, or any
 * ACP route. DSH native model selector and dsh-model-fold keep the composer.
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-native',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const DATA_URL = '/plugin/dsh-opencode-native/sessions';
    const LABEL = 'OpenCode 原生会话';
    let openCodeIds = new Set();
    let lastFetch = 0;
    let inflight = null;
    const listeners = new Set();

    async function refresh() {
      if (inflight) return inflight;
      lastFetch = Date.now();
      inflight = fetch(DATA_URL, { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' })
        .then((response) => response.ok ? response.json() : null)
        .then((data) => {
          if (!data || !Array.isArray(data.sessionIds)) return;
          openCodeIds = new Set(data.sessionIds.map(String));
          for (const listener of [...listeners]) listener();
        })
        .catch(() => {})
        .finally(() => { inflight = null; });
      return inflight;
    }

    /** Dedicated OC badge: two overlapping session cards, matching the bundle icon. */
    function OpenCodeRowIcon({ sessionId }) {
      const [, force] = React.useState(0);
      React.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        if (Date.now() - lastFetch > 12000) void refresh();
        return () => { listeners.delete(listener); };
      }, []);
      if (!openCodeIds.has(String(sessionId))) return null;
      return h('span', {
        role: 'img',
        'aria-label': LABEL,
        title: LABEL,
        'data-opencode-native-badge': '',
        style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 15, height: 15, flex: 'none', verticalAlign: 'middle' },
      }, h('svg', { width: 15, height: 15, viewBox: '0 0 36 36', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 4, y: 4, width: 19, height: 18, rx: 5, fill: '#14b8a6' }),
        h('rect', { x: 13, y: 14, width: 19, height: 18, rx: 5, fill: '#8b5cf6' }),
        h('path', { d: 'M18.3 20.1l3.1 3.1-3.1 3.1M23.7 26.3h3.6', fill: 'none', stroke: '#ffffff', strokeWidth: 2.1, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      ));
    }

    const inject = ['slots'];
    function apply(ctx) {
      ctx.effect(() => {
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 15000);
        return () => { clearInterval(timer); listeners.clear(); };
      }, 'opencode-native: session badge data');
      ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register(
        { name: 'sidebar.session.row.trailing', id: 'opencode-native.row-badge', order: 20 },
        OpenCodeRowIcon,
      ));
    }
    return { inject, apply };
  },
});
