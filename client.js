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
    const PRIORITY_URL = '/plugin/dsh-opencode-native/import-priority';
    const LABEL = 'OpenCode 原生会话';
    let openCodeIds = new Set();
    let pendingSessions = [];
    let failedSessions = [];
    let workspaceOpen = null;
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
          pendingSessions = Array.isArray(data.pending) ? data.pending : [];
          failedSessions = Array.isArray(data.failed) ? data.failed : [];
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

    function pendingWorkspaceName(cwd) {
      const parts = String(cwd || '').split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    }

    function PendingImportRow({ item, openingId, disabled, onPrioritize }) {
      const [hovered, setHovered] = React.useState(false);
      const opening = openingId === item.openCodeSessionId;
      return h('button', {
        type: 'button',
        disabled: disabled,
        title: '加载这个 OpenCode 会话，完成后自动打开',
        onClick: () => onPrioritize(item),
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        style: {
          display: 'flex', flexDirection: 'column', gap: 2, width: '100%', padding: '6px 8px',
          border: 'none', borderRadius: 'var(--dsw-radius-sm, 8px)', textAlign: 'left',
          background: hovered && !disabled ? 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12))' : 'transparent',
          color: 'var(--dsw-alias-label-primary, inherit)', fontFamily: 'inherit', fontSize: 13,
          cursor: disabled ? 'progress' : 'pointer', opacity: disabled && !opening ? 0.6 : 1,
        },
      },
        h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, width: '100%' } },
          h(OpenCodeIcon, { size: 14 }),
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || '未命名'),
          opening ? h('span', { style: { flex: 'none', fontSize: 11, color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,.9))' } }, '加载中…') : null,
        ),
        h('span', { style: { marginLeft: 20, fontSize: 11, color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,.9))', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          opening ? '完成后自动打开' : (pendingWorkspaceName(item.cwd) || '等待导入'),
        ),
      );
    }

    /** Floating pending list: visible immediately after discovery, removed as native rows become ready. */
    function PendingImportsTray() {
      const [, force] = React.useState(0);
      const [collapsed, setCollapsed] = React.useState(false);
      const [showAll, setShowAll] = React.useState(false);
      const [opening, setOpening] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      React.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        if (Date.now() - lastFetch > 1800) void refresh();
        return () => { listeners.delete(listener); };
      }, []);
      React.useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 8000);
        return () => clearTimeout(timer);
      }, [notice]);
      React.useEffect(() => {
        if (!opening) return;
        if (openCodeIds.has(opening.dshSessionId)) {
          let cancelled = false;
          let timer = null;
          let attempts = 0;
          const tryOpen = () => {
            if (cancelled) return;
            try {
              if (!workspaceOpen) throw new Error('workspace service unavailable');
              workspaceOpen.openSession(opening.dshSessionId);
              setOpening(null);
              setNotice('');
            } catch {
              attempts += 1;
              // The Host mapping can become active one refresh before the
              // client Session list receives api-session/added. Retry briefly.
              if (attempts < 12) timer = setTimeout(tryOpen, 250);
              else {
                setOpening(null);
                setNotice('已导入，请在侧栏点击会话。');
              }
            }
          };
          tryOpen();
          return () => { cancelled = true; if (timer !== null) clearTimeout(timer); };
        }
        const stillPending = pendingSessions.some((item) => String(item.openCodeSessionId) === opening.openCodeSessionId);
        if (!stillPending) {
          const failed = failedSessions.find((item) => String(item.openCodeSessionId) === opening.openCodeSessionId);
          setOpening(null);
          setNotice(failed ? (`导入失败：${failed.error || '请稍后重试'}`) : '导入未完成，请稍后重试。');
        }
      }, [pendingSessions, failedSessions, opening]);
      if (!loaded) return null;
      if (pendingSessions.length === 0 && !opening && !notice) return null;
      const openingId = opening ? opening.openCodeSessionId : '';
      const busy = Boolean(opening);
      const visibleLimit = 5;
      const hiddenCount = Math.max(0, pendingSessions.length - visibleLimit);
      const visiblePending = showAll ? pendingSessions : pendingSessions.slice(0, visibleLimit);
      const headerLabel = pendingSessions.length > 0 ? `正在导入 OpenCode 会话（${pendingSessions.length}）` : 'OpenCode 会话导入';
      async function prioritize(item) {
        if (busy) return;
        setNotice('');
        setCollapsed(false);
        const target = { openCodeSessionId: String(item.openCodeSessionId), dshSessionId: String(item.dshSessionId) };
        setOpening(target);
        try {
          const response = await fetch(PRIORITY_URL, {
            method: 'POST', credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ openCodeSessionId: target.openCodeSessionId }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || data.ok !== true) throw new Error((data && data.error) || `HTTP ${response.status}`);
          await refresh();
        } catch (failure) {
          setOpening(null);
          setNotice(`无法开始导入：${failure instanceof Error ? failure.message : String(failure)}`);
        }
      }
      return h('aside', {
        'data-opencode-native-pending': '',
        'aria-label': headerLabel,
        style: {
          position: 'fixed', left: 12, bottom: 70, zIndex: 1200, width: 'min(270px, calc(100vw - 24px))',
          maxHeight: 'min(46vh, 360px)', display: 'flex', flexDirection: 'column', overflow: 'hidden',
          borderRadius: 12, border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.24))',
          background: 'var(--dsw-specific-sidebar-fill, rgba(24,26,32,.94))',
          color: 'var(--dsw-alias-label-primary, inherit)', boxShadow: '0 10px 30px rgba(0,0,0,.28)',
          backdropFilter: 'blur(12px)', fontFamily: 'inherit',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 8px 6px 10px' } },
          h(OpenCodeIcon, { size: 15 }),
          h('span', { style: { flex: 1, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' } }, headerLabel),
          h('button', {
            type: 'button', title: collapsed ? '展开' : '收起', 'aria-expanded': !collapsed,
            onClick: () => setCollapsed((value) => !value),
            style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer', width: 24, height: 24, borderRadius: 6, fontSize: 14, lineHeight: '24px', padding: 0 },
          }, collapsed ? '▸' : '▾'),
        ),
        !collapsed ? h(React.Fragment, null,
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '0 4px 4px', display: 'flex', flexDirection: 'column', gap: 1 } },
            visiblePending.map((item) => h(PendingImportRow, {
              key: item.openCodeSessionId, item, openingId, disabled: busy, onPrioritize: prioritize,
            })),
          ),
          hiddenCount > 0 ? h('div', { style: { flex: 'none', padding: '4px', borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.16))' } },
            h('button', {
              type: 'button',
              onClick: () => setShowAll((value) => !value),
              style: {
                width: '100%', padding: '6px 8px', border: 'none', borderRadius: 'var(--dsw-radius-sm, 8px)',
                background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer',
                fontFamily: 'inherit', fontSize: 12, textAlign: 'center',
              },
            }, showAll ? '收起，只显示最近 5 条' : `还有 ${hiddenCount} 条会话，展开全部`),
          ) : null,
          notice ? h('div', { role: 'alert', style: { flex: 'none', margin: '4px 6px 6px', padding: '6px 8px', borderRadius: 8, fontSize: 12, color: 'var(--dsw-alias-state-error-primary, inherit)', background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1))' } }, notice) : null,
        ) : (notice ? h('div', { role: 'alert', style: { padding: '0 10px 8px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' } }, notice) : null),
      );
    }

    const inject = ['slots', 'uiWorkspace'];
    function apply(ctx) {
      workspaceOpen = ctx.uiWorkspace || (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null);
      ctx.effect(() => {
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 2000);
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
      ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'opencode-native.pending-imports', order: 900 },
        PendingImportsTray,
      ));
    }
    return { inject, apply };
  },
});
