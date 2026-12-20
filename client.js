/* dsh-opencode-native — sidebar badge + new-session OpenCode option.
 *
 * The New Session row control is only an intent switch for a blank native
 * Session. No OpenCode session is created until the first message is actually
 * sent by the Host chat provider. DSH owns the native model picker and draft.
 */
window.__ModuleLoader__.load({
  id: 'dsh-opencode-native',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const DATA_URL = '/plugin/dsh-opencode-native/sessions';
    const INTENT_URL = '/plugin/dsh-opencode-native/new-session-intent';
    const LABEL = 'OpenCode 原生会话';
    let openCodeIds = new Set();
    let lastFetch = 0;
    let inflight = null;
    let loaded = false;
    const listeners = new Set();

    async function refresh() {
      if (inflight) return inflight;
      lastFetch = Date.now();
      inflight = fetch(DATA_URL, { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' })
        .then((response) => response.ok ? response.json() : null)
        .then((data) => {
          if (!data || !Array.isArray(data.sessionIds)) return;
          openCodeIds = new Set(data.sessionIds.map(String));
          loaded = true;
          for (const listener of [...listeners]) listener();
        })
        .catch(() => {})
        .finally(() => { inflight = null; });
      return inflight;
    }

    function OpenCodeIcon({ size = 15 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' } },
        h('rect', { x: 4, y: 4, width: 19, height: 18, rx: 5, fill: '#14b8a6' }),
        h('rect', { x: 13, y: 14, width: 19, height: 18, rx: 5, fill: '#8b5cf6' }),
        h('path', { d: 'M18.3 20.1l3.1 3.1-3.1 3.1M23.7 26.3h3.6', fill: 'none', stroke: '#ffffff', strokeWidth: 2.1, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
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
      }, h(OpenCodeIcon));
    }

    /** Compact intent option in the official right-aligned New Session options group. */
    function OpenCodeNewSessionOption(props) {
      const { sessionId, useSession, useProjection } = props;
      const blank = useSession((snapshot) => snapshot.blank);
      const running = useSession((snapshot) => snapshot.running);
      const attempted = useSession((snapshot) => snapshot.promptAttempted);
      const pending = useSession((snapshot) => snapshot.pendingSubmissions.length);
      const subagent = useSession((snapshot) => snapshot.subagent !== null);
      const modelSelection = useProjection('modelSelection');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [hovered, setHovered] = React.useState(false);
      const [, force] = React.useState(0);
      const mapped = openCodeIds.has(String(sessionId));
      const visible = loaded && blank && !running && !attempted && pending === 0 && !subagent && !mapped;
      React.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        if (Date.now() - lastFetch > 12000) void refresh();
        return () => { listeners.delete(listener); };
      }, []);
      if (!visible) return null;
      const selection = modelSelection && (modelSelection.next || modelSelection.lastUsed);
      const enabled = Boolean(selection && selection.provider === 'acp-opencode');
      async function toggle() {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const response = await fetch(INTENT_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: String(sessionId), enabled: !enabled }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || data.ok !== true) throw new Error((data && data.error) || `HTTP ${response.status}`);
          await refresh();
          force((value) => value + 1);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy(false);
        }
      }
      const title = enabled ? '取消创建为 OpenCode 会话' : '发送第一条消息时创建并绑定到 OpenCode 会话';
      return h('div', {
        'data-opencode-native-new-session': enabled ? 'on' : 'off',
        style: { minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
      },
        h('button', {
          type: 'button',
          'aria-pressed': enabled,
          'aria-label': '创建为 OpenCode 会话',
          title,
          disabled: busy,
          onClick: toggle,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onFocus: () => setHovered(true),
          onBlur: () => setHovered(false),
          style: {
            display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 4, boxSizing: 'content-box', height: 28, padding: '0 8px',
            border: 'none', borderRadius: 'var(--dsw-radius-sm, 8px)',
            background: hovered && !busy ? 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12))' : 'transparent',
            color: enabled ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-secondary, rgba(128,128,128,.86))',
            fontFamily: 'inherit', fontSize: 13, fontWeight: 500, lineHeight: '20px', cursor: busy ? 'progress' : 'pointer',
            opacity: busy ? 0.55 : 1, whiteSpace: 'nowrap', userSelect: 'none', transition: 'background .12s ease, color .12s ease',
          },
        },
          h('span', { style: { display: 'inline-flex', opacity: enabled ? 1 : 0.72, transition: 'opacity .12s ease' } }, h(OpenCodeIcon, { size: 15 })),
          h('span', null, 'OpenCode 会话'),
          enabled ? h('span', { 'aria-hidden': 'true', style: { fontSize: 11, lineHeight: '20px', marginLeft: 1, opacity: 0.8 } }, '✓') : null,
        ),
        error ? h('span', { role: 'alert', style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, inherit)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, error) : null,
      );
    }

    const inject = ['slots'];
    function apply(ctx) {
      ctx.effect(() => {
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 15000);
        return () => { clearInterval(timer); listeners.clear(); };
      }, 'opencode-native: session badge and new-session data');
      ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register(
        { name: 'sidebar.session.row.trailing', id: 'opencode-native.row-badge', order: 20 },
        OpenCodeRowIcon,
      ));
      ctx.slots.inject('conversation.hero.options', () => ctx.slots.register(
        { name: 'conversation.hero.options', id: 'opencode-native.new-session', order: 20, label: () => 'OpenCode 会话' },
        OpenCodeNewSessionOption,
      ));
    }
    return { inject, apply };
  },
});
