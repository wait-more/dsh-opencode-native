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
    const FORMS_URL = '/plugin/dsh-opencode-native/forms';
    const FORM_REPLY_URL = '/plugin/dsh-opencode-native/forms/reply';
    const FORM_CANCEL_URL = '/plugin/dsh-opencode-native/forms/cancel';
    const JOBS_URL = '/plugin/dsh-opencode-native/jobs';
    const JOBS_CANCEL_URL = '/plugin/dsh-opencode-native/jobs/cancel';
    const STATUS_URL = '/plugin/dsh-opencode-native/status';
    const LABEL = 'OpenCode 原生会话';
    let openCodeIds = new Set();
    let pendingSessions = [];
    let failedSessions = [];
    let workspaceOpen = null;
    let lastFetch = 0;
    let inflight = null;
    let loaded = false;
    let pendingForms = [];
    let formsInflight = null;
    let formsLastFetch = 0;
    let serviceStatus = null;
    let statusLastFetch = 0;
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

    async function refreshForms(force = false) {
      if (formsInflight) return formsInflight;
      if (!force && Date.now() - formsLastFetch < 700) return null;
      formsLastFetch = Date.now();
      formsInflight = fetch(FORMS_URL, { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' })
        .then((response) => response.ok ? response.json() : null)
        .then((data) => {
          if (!data || !Array.isArray(data.forms)) return;
          pendingForms = data.forms;
          for (const listener of [...listeners]) listener();
        })
        .catch(() => {})
        .finally(() => { formsInflight = null; });
      return formsInflight;
    }

    async function refreshStatus() {
      if (Date.now() - statusLastFetch < 900) return;
      statusLastFetch = Date.now();
      try {
        const response = await fetch(STATUS_URL, { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (!data || !data.opencode || typeof data.opencode.service !== 'string') return;
        const previous = serviceStatus;
        serviceStatus = data.opencode;
        if (!previous || previous.service !== serviceStatus.service) {
          for (const listener of [...listeners]) listener();
        }
      } catch { /* status is advisory; the host retries in the background */ }
    }

    /** One-shot native-style toast on unavailable/connected transitions. */
    function OpenCodeServiceNotice() {
      const [, force] = React.useState(0);
      React.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        void refreshStatus();
        return () => { listeners.delete(listener); };
      }, []);
      const [shown, setShown] = React.useState('');
      const alertStateRef = React.useRef('');
      React.useEffect(() => {
        const status = serviceStatus ? serviceStatus.service : '';
        if (status === 'unavailable' && alertStateRef.current !== 'unavailable') {
          alertStateRef.current = 'unavailable';
          setShown('OpenCode 服务未启动，启动后会自动导入会话');
        } else if (status === 'connected' && alertStateRef.current === 'unavailable') {
          alertStateRef.current = 'connected';
          setShown('已连接 OpenCode，正在导入会话。');
        } else if (status === 'connected' && alertStateRef.current !== 'connected') {
          alertStateRef.current = 'connected';
        }
      }, [serviceStatus]);
      React.useEffect(() => {
        if (!shown) return undefined;
        const timer = setTimeout(() => setShown(''), 5000);
        return () => clearTimeout(timer);
      }, [shown]);
      if (!shown) return null;
      return h('div', {
        role: 'status', 'data-opencode-native-status': serviceStatus?.service || '',
        style: {
          position: 'fixed', top: 40, left: '50%', transform: 'translateX(-50%)', zIndex: 1101,
          maxWidth: 'min(640px, calc(100vw - 48px))', padding: '12px 16px', borderRadius: 'var(--dsw-radius-lg, 12px)',
          background: 'var(--dsw-alias-toast-bg, var(--dsw-specific-sidebar-fill, rgba(24,26,32,.94)))',
          color: 'var(--dsw-alias-toast-label, var(--dsw-alias-label-primary, inherit))',
          boxShadow: 'var(--dsw-shadow-lv3, 0 8px 24px rgba(0,0,0,.28))',
          fontFamily: 'inherit', fontSize: 14, lineHeight: '22px', display: 'flex', alignItems: 'center', gap: 10,
          pointerEvents: 'none',
        },
      },
        h('span', { 'aria-hidden': true, style: { flex: 'none', fontSize: 16 } }, serviceStatus?.service === 'connected' ? '✓' : '⚠'),
        h('span', { style: { minWidth: 0 } }, shown),
      );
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
      const serviceState = serviceStatus ? serviceStatus.service : '';
      const serviceWaiting = serviceState === 'unavailable' || serviceState === 'starting';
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
      if (!loaded && !serviceWaiting) return null;
      if (pendingSessions.length === 0 && !opening && !notice && !serviceWaiting) return null;
      const openingId = opening ? opening.openCodeSessionId : '';
      const busy = Boolean(opening);
      const visibleLimit = 5;
      const hiddenCount = Math.max(0, pendingSessions.length - visibleLimit);
      const visiblePending = showAll ? pendingSessions : pendingSessions.slice(0, visibleLimit);
      const headerLabel = serviceWaiting
        ? (serviceState === 'starting' ? '正在连接 OpenCode…' : 'OpenCode 服务未启动')
        : (pendingSessions.length > 0 ? `正在导入 OpenCode 会话（${pendingSessions.length}）` : 'OpenCode 会话导入');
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
        'data-opencode-native-service': serviceState || '',
        'aria-label': headerLabel,
        style: {
          position: 'fixed', left: 12, bottom: 70, zIndex: 1200, width: 'min(270px, calc(100vw - 24px))',
          maxHeight: 'min(46vh, 360px)', display: 'flex', flexDirection: 'column', overflow: 'hidden',
          borderRadius: 12, border: serviceState === 'unavailable'
            ? '1px solid var(--dsw-alias-state-warn-border, rgba(245,158,11,.55))'
            : '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.24))',
          background: 'var(--dsw-specific-sidebar-fill, rgba(24,26,32,.94))',
          color: 'var(--dsw-alias-label-primary, inherit)', boxShadow: '0 10px 30px rgba(0,0,0,.28)',
          backdropFilter: 'blur(12px)', fontFamily: 'inherit',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 8px 6px 10px' } },
          h(OpenCodeIcon, { size: 15 }),
          serviceWaiting ? h('span', {
            'aria-hidden': true,
            style: {
              flex: 'none', width: 8, height: 8, borderRadius: '50%',
              background: serviceState === 'unavailable'
                ? 'var(--dsw-alias-state-warn-primary, #f59e0b)'
                : 'var(--dsw-alias-label-tertiary, rgba(128,128,128,.8))',
            },
          }) : null,
          h('span', { style: { flex: 1, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' } }, headerLabel),
          h('button', {
            type: 'button', title: collapsed ? '展开' : '收起', 'aria-expanded': !collapsed,
            onClick: () => setCollapsed((value) => !value),
            style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer', width: 24, height: 24, borderRadius: 6, fontSize: 14, lineHeight: '24px', padding: 0 },
          }, collapsed ? '▸' : '▾'),
        ),
        !collapsed ? h(React.Fragment, null,
          serviceWaiting ? h('div', {
            role: 'status', 'data-opencode-native-status': serviceState,
            style: { padding: '0 10px 8px', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(128,128,128,.9))' },
          }, serviceState === 'unavailable'
            ? '启动 OpenCode 后会自动导入会话，无需重启 DSH。'
            : '等待 OpenCode 服务可用…') : null,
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

    function formFieldDefault(field) {
      if (field.type === 'multiselect') return Array.isArray(field.default) ? field.default.slice() : [];
      if (field.type === 'boolean') return typeof field.default === 'boolean' ? field.default : false;
      if (field.type === 'number' || field.type === 'integer') return Object.prototype.hasOwnProperty.call(field, 'default') ? field.default : null;
      if (field.type === 'string') return typeof field.default === 'string' ? field.default : '';
      return null;
    }

    function formFieldActive(field, answers) {
      if (!Array.isArray(field.when)) return true;
      return field.when.every((condition) => {
        if (!condition || typeof condition !== 'object') return true;
        const present = Object.prototype.hasOwnProperty.call(answers, condition.key);
        const actual = present ? answers[condition.key] : undefined;
        return condition.op === 'eq' ? (present && actual === condition.value) : (!present || actual !== condition.value);
      });
    }

    const formInputStyle = {
      width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.32))',
      background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,.08))',
      color: 'var(--dsw-alias-label-primary, inherit)', fontFamily: 'inherit', fontSize: 13, lineHeight: '20px',
    };

    function FormFieldControl({ field, value, onChange, customText, onCustomText }) {
      const label = field.title || field.key;
      if (field.type === 'string') {
        const options = Array.isArray(field.options) ? field.options : [];
        if (options.length > 0) {
          const optionValues = new Set(options.map((option) => option.value));
          return h('div', { role: 'radiogroup', 'aria-label': label, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            options.map((option) => {
              const selected = value === option.value;
              return h('button', {
                key: option.value, type: 'button', role: 'radio', 'aria-checked': selected,
                onClick: () => { if (onCustomText) onCustomText(''); onChange(option.value); },
                style: {
                  display: 'flex', flexDirection: 'column', gap: 2, width: '100%', textAlign: 'left', padding: '8px 10px',
                  borderRadius: 8, border: selected ? '1px solid var(--dsw-alias-accent-primary, #8b5cf6)' : '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.24))',
                  background: selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(139,92,246,.12))' : 'transparent',
                  color: 'inherit', fontFamily: 'inherit', cursor: 'pointer',
                },
              },
                h('span', { style: { fontSize: 13, fontWeight: 500 } }, option.label || option.value),
                option.description ? h('span', { style: { fontSize: 12, opacity: 0.76, lineHeight: '18px' } }, option.description) : null,
              );
            }),
            field.custom === true ? h('input', {
              type: 'text', value: customText || '', placeholder: '其他答案…', 'aria-label': `${label}：其他答案`,
              onChange: (event) => { if (onCustomText) onCustomText(event.target.value); onChange(event.target.value); },
              style: { ...formInputStyle, marginTop: 2 },
            }) : null,
          );
        }
        const inputType = field.format === 'email' ? 'email' : field.format === 'uri' ? 'url'
          : field.format === 'date' ? 'date' : field.format === 'date-time' ? 'datetime-local' : 'text';
        return h('input', {
          type: inputType, value: typeof value === 'string' ? value : '', placeholder: field.placeholder || '',
          minLength: field.minLength, maxLength: field.maxLength, 'aria-label': label,
          onChange: (event) => onChange(event.target.value), style: formInputStyle,
        });
      }
      if (field.type === 'number' || field.type === 'integer') {
        return h('input', {
          type: 'number', value: value === null || value === undefined ? '' : value,
          min: typeof field.minimum === 'number' ? field.minimum : undefined,
          max: typeof field.maximum === 'number' ? field.maximum : undefined,
          step: field.type === 'integer' ? 1 : 'any', 'aria-label': label,
          onChange: (event) => onChange(event.target.value === '' ? null : event.target.value), style: formInputStyle,
        });
      }
      if (field.type === 'boolean') {
        return h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: value === true, 'aria-label': label, onChange: (event) => onChange(event.target.checked) }),
          h('span', null, value === true ? '是' : '否'),
        );
      }
      if (field.type === 'multiselect') {
        const options = Array.isArray(field.options) ? field.options : [];
        const selected = Array.isArray(value) ? value : [];
        const optionValues = new Set(options.map((option) => option.value));
        return h('div', { role: 'group', 'aria-label': label, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          options.map((option) => h('label', {
            key: option.value, style: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '6px 8px', borderRadius: 8, cursor: 'pointer', background: 'transparent' },
          },
            h('input', {
              type: 'checkbox', checked: selected.includes(option.value),
              onChange: (event) => {
                const base = Array.isArray(value) ? value : [];
                const next = event.target.checked ? [...new Set([...base, option.value])] : base.filter((item) => item !== option.value);
                onChange(next);
              },
            }),
            h('span', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('span', { style: { fontSize: 13 } }, option.label || option.value),
              option.description ? h('span', { style: { fontSize: 12, opacity: 0.76, lineHeight: '18px' } }, option.description) : null,
            ),
          )),
          field.custom === true ? h('input', {
            type: 'text', value: customText || '', placeholder: '其他选项，用逗号分隔…', 'aria-label': `${label}：其他选项`,
            onChange: (event) => {
              const text = event.target.value;
              if (onCustomText) onCustomText(text);
              const base = (Array.isArray(value) ? value : []).filter((item) => optionValues.has(item));
              const extras = text.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
              onChange([...new Set([...base, ...extras])]);
            },
            style: { ...formInputStyle, marginTop: 2 },
          }) : null,
        );
      }
      if (field.type === 'external') {
        return h('div', { style: { fontSize: 12, opacity: 0.8, lineHeight: '18px', wordBreak: 'break-all' } },
          '此外部字段需要在 OpenCode 的交互组件中完成：', field.url || '',
        );
      }
      return h('div', { style: { fontSize: 12, opacity: 0.7 } }, `暂不支持的字段类型：${field.type}`);
    }

    function OpenCodeFormCard({ form, total }) {
      const [answers, setAnswers] = React.useState(() => Object.fromEntries((form.fields || []).map((field) => [field.key, formFieldDefault(field)])));
      const [customTexts, setCustomTexts] = React.useState(() => {
        const next = {};
        for (const field of form.fields || []) {
          if (!Array.isArray(field.options) || field.custom !== true) continue;
          const values = new Set(field.options.map((option) => option.value));
          const initial = formFieldDefault(field);
          if (field.type === 'string' && typeof initial === 'string' && initial.length > 0 && !values.has(initial)) next[field.key] = initial;
          if (field.type === 'multiselect' && Array.isArray(initial) && initial.some((item) => !values.has(item))) next[field.key] = initial.filter((item) => !values.has(item)).join(', ');
        }
        return next;
      });
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');
      const visibleFields = (form.fields || []).filter((field) => !field.hidden && formFieldActive(field, answers));
      const setAnswer = (key, value) => setAnswers((current) => ({ ...current, [key]: value }));
      const setCustomText = (key, value) => setCustomTexts((current) => ({ ...current, [key]: value }));

      async function submit() {
        if (busy) return;
        for (const field of visibleFields) {
          const value = answers[field.key];
          const missing = value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
          if (field.required === true && missing) {
            setError(`请回答「${field.title || field.key}」`);
            return;
          }
        }
        setBusy('reply');
        setError('');
        try {
          const response = await fetch(FORM_REPLY_URL, {
            method: 'POST', credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ id: form.id, answer: answers }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || data.ok !== true) throw new Error((data && (data.message || data.error)) || `HTTP ${response.status}`);
          await refreshForms(true);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
          if (/已.*处理|不存在/.test(failure instanceof Error ? failure.message : '')) void refreshForms(true);
        } finally { setBusy(''); }
      }

      async function cancel() {
        if (busy) return;
        setBusy('cancel');
        setError('');
        try {
          const response = await fetch(FORM_CANCEL_URL, {
            method: 'POST', credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ id: form.id, message: '在 DSH 中取消回答' }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || data.ok !== true) throw new Error((data && (data.message || data.error)) || `HTTP ${response.status}`);
          await refreshForms(true);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally { setBusy(''); }
      }

      return h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': 'OpenCode 提问', 'data-opencode-native-form': form.id,
        style: {
          width: 'min(560px, 100%)', maxHeight: 'calc(100vh - 40px)', display: 'flex', flexDirection: 'column', overflow: 'hidden',
          borderRadius: 14, border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.28))',
          background: 'var(--dsw-specific-sidebar-fill, #1c1e24)', color: 'var(--dsw-alias-label-primary, #f4f4f5)',
          boxShadow: '0 22px 70px rgba(0,0,0,.48)', fontFamily: 'inherit',
        },
      },
        h('div', { style: { flex: 'none', display: 'flex', alignItems: 'flex-start', gap: 10, padding: '15px 16px 12px', borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))' } },
          h(OpenCodeIcon, { size: 20 }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 12, opacity: 0.68, marginBottom: 2 } }, 'OpenCode 需要你的回答'),
            h('div', { style: { fontSize: 16, fontWeight: 650, lineHeight: '22px' } }, form.title || '问题'),
            h('div', { style: { fontSize: 12, opacity: 0.68, marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              form.sessionTitle || form.sessionID,
              total > 1 ? ` · 还有 ${total - 1} 个待回答` : '',
            ),
          ),
        ),
        h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 14 } },
          form.unsupportedReason ? h('div', { role: 'alert', style: { padding: '8px 10px', borderRadius: 8, background: 'rgba(245,158,11,.12)', fontSize: 12, lineHeight: '18px' } }, form.unsupportedReason) : null,
          visibleFields.map((field) => h('div', { key: field.key, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h('div', { style: { fontSize: 13, fontWeight: 550, lineHeight: '19px' } }, field.title || field.key, field.required === true ? h('span', { 'aria-hidden': 'true', style: { marginLeft: 4, color: 'var(--dsw-alias-state-error-primary, #f87171)' } }, '*') : null),
            field.description ? h('div', { style: { fontSize: 12, opacity: 0.76, lineHeight: '18px', whiteSpace: 'pre-wrap' } }, field.description) : null,
            h(FormFieldControl, {
              field, value: answers[field.key], customText: customTexts[field.key],
              onChange: (value) => setAnswer(field.key, value),
              onCustomText: (value) => setCustomText(field.key, value),
            }),
          )),
          error ? h('div', { role: 'alert', style: { padding: '8px 10px', borderRadius: 8, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #f87171)', background: 'rgba(248,113,113,.1)' } }, error) : null,
        ),
        h('div', { style: { flex: 'none', display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '11px 16px', borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))' } },
          h('button', {
            type: 'button', disabled: Boolean(busy), onClick: cancel,
            style: { padding: '7px 13px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.28))', background: 'transparent', color: 'inherit', fontFamily: 'inherit', fontSize: 13, cursor: busy ? 'progress' : 'pointer', opacity: busy ? 0.55 : 1 },
          }, busy === 'cancel' ? '正在取消…' : '取消问题'),
          h('button', {
            type: 'button', disabled: Boolean(busy) || Boolean(form.unsupportedReason), onClick: submit,
            style: { padding: '7px 15px', borderRadius: 8, border: 'none', background: 'var(--dsw-alias-accent-primary, #8b5cf6)', color: '#fff', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, cursor: busy || form.unsupportedReason ? 'not-allowed' : 'pointer', opacity: busy || form.unsupportedReason ? 0.55 : 1 },
          }, busy === 'reply' ? '正在提交…' : '提交回答'),
        ),
      );
    }

    function OpenCodeFormDialog() {
      const [, force] = React.useState(0);
      React.useEffect(() => {
        const listener = () => force((value) => value + 1);
        listeners.add(listener);
        if (Date.now() - formsLastFetch > 700) void refreshForms();
        return () => { listeners.delete(listener); };
      }, []);
      const overlayForms = pendingForms.filter((form) => form && form.native !== true);
      if (overlayForms.length === 0) return null;
      return h('div', {
        'data-opencode-native-form-backdrop': '',
        style: { position: 'fixed', inset: 0, zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, background: 'rgba(0,0,0,.46)' },
      }, h(OpenCodeFormCard, { key: overlayForms[0].id, form: overlayForms[0], total: overlayForms.length }));
    }

    const openCodeJobObservers = new Map();

    function jobStatus(status, exit) {
      if (status === 'running') return 'running';
      if (status === 'exited') return Number(exit) === 0 ? 'done' : 'failed';
      if (status === 'killed') return 'canceled';
      if (status === 'timeout') return 'failed';
      return 'waiting';
    }

    function jobActivityItem(sessionKey, job) {
      const status = jobStatus(job.status, job.exit);
      const command = String(job.command || job.id);
      const description = [
        job.pid ? `PID ${job.pid}` : null,
        job.exit !== null && job.exit !== undefined ? `exit ${job.exit}` : null,
        job.directory || null,
      ].filter(Boolean);
      const item = {
        id: String(job.id),
        status,
        text: command,
        time: status === 'running' && Number.isFinite(Number(job.startedAt)) ? Number(job.startedAt) : undefined,
        details: { title: command, statusText: String(job.status || ''), description },
      };
      if (status === 'running' || status === 'waiting') {
        item.onStop = async () => {
          const response = await fetch(JOBS_CANCEL_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionKey, shellId: String(job.id) }),
          });
          if (!response.ok) return false;
          void pollJobs(sessionKey);
          return true;
        };
      }
      return item;
    }

    async function pollJobs(sessionKey) {
      const state = openCodeJobObservers.get(sessionKey);
      if (!state || state.inflight) return;
      state.inflight = fetch(`${JOBS_URL}?sessionId=${encodeURIComponent(sessionKey)}`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
        .then(async (response) => {
          if (!response.ok) return null;
          return response.json();
        })
        .then((data) => {
          if (!data || !Array.isArray(data.jobs)) return;
          const items = data.jobs.map((job) => jobActivityItem(sessionKey, job));
          const signature = JSON.stringify(items);
          if (signature === state.signature) return;
          state.signature = signature;
          state.items = items;
          for (const listener of [...state.listeners]) listener();
        })
        .catch(() => {})
        .finally(() => { state.inflight = null; });
    }

    function observeOpenCodeJobs(sessionId) {
      const sessionKey = String(sessionId);
      let state = openCodeJobObservers.get(sessionKey);
      if (!state) {
        state = { sessionKey, items: [], listeners: new Set(), timer: null, inflight: null, signature: '' };
        openCodeJobObservers.set(sessionKey, state);
      }
      return {
        getSnapshot: () => state.items,
        subscribe: (listener) => {
          state.listeners.add(listener);
          if (state.timer === null) {
            state.timer = setInterval(() => { void pollJobs(sessionKey); }, 1000);
            void pollJobs(sessionKey);
          }
          return () => {
            state.listeners.delete(listener);
            if (state.listeners.size === 0 && state.timer !== null) {
              clearInterval(state.timer);
              state.timer = null;
            }
          };
        },
      };
    }

    function stopOpenCodeJobObservers() {
      for (const state of openCodeJobObservers.values()) {
        if (state.timer !== null) clearInterval(state.timer);
        state.listeners.clear();
      }
      openCodeJobObservers.clear();
    }

    const inject = ['slots', 'uiWorkspace'];
    function apply(ctx) {
      workspaceOpen = ctx.uiWorkspace || (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null);
      ctx.effect(() => {
        void refresh();
        void refreshForms(true);
        void refreshStatus();
        const timer = setInterval(() => { void refresh(); }, 2000);
        const formTimer = setInterval(() => { void refreshForms(); }, 1000);
        const statusTimer = setInterval(() => { void refreshStatus(); }, 1500);
        return () => { clearInterval(timer); clearInterval(formTimer); clearInterval(statusTimer); listeners.clear(); stopOpenCodeJobObservers(); };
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
      ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'opencode-native.forms', order: 950 },
        OpenCodeFormDialog,
      ));
      ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'opencode-native.service-status', order: 980 },
        OpenCodeServiceNotice,
      ));
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sessionPanelActivities'], (scope) => {
          scope.effect(() => scope.sessionPanelActivities.register({
            id: 'opencode-native.background-jobs',
            title: () => 'OpenCode 后台任务',
            order: 310,
            observe: observeOpenCodeJobs,
          }), 'opencode-native: session-scoped background jobs');
        });
      }
    }
    return { inject, apply };
  },
});
