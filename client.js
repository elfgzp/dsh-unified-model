/**
 * Browser half of the unified model/effort control.
 *
 * Adds a compact control to the composer row that writes one
 * `{ provider, model, reasoningEffort }` selection into every session, plus an
 * expanded panel to pick the target and watch the batch progress.
 *
 * The batch itself runs on the Host, so closing this tab does not interrupt it;
 * this half only starts a run and polls `/unified-model/status`.
 *
 * Three rules followed from the shipped plugin guide:
 *
 * 1. No imports of Harness client packages, including ui-primitives. The control
 *    is plain React from the module table and colours come only from
 *    `--dsw-alias-*` theme tokens, so light and dark both follow.
 * 2. Nothing else is touched: no shipped slot is replaced, no other plugin's DOM
 *    is read, no component writes outside its own subtree.
 * 3. Session data is read only through the slot's injected selector hooks and
 *    this plugin's own loopback routes — never by scanning the session store.
 */
window.__ModuleLoader__.load({
  id: 'dsh-unified-model',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'unified-model'

    /** Route prefix owned by the Host half. */
    const PREFIX = '/unified-model'

    /** Copy, one dictionary per shipped locale. */
    const DICTS = {
      en: {
        chip: 'All sessions',
        title: 'Model & effort for every session',
        subtitle: 'One write to the model choice of each conversation. Reasoning effort travels with it.',
        modelLabel: 'Model',
        effortLabel: 'Thinking effort',
        effortAuto: 'Model default',
        scopeLabel: 'Sessions',
        scopeAll: 'Every session',
        scopeOthers: 'Every other session',
        includeDefault: 'Also make this the default for new sessions',
        apply: 'Apply to sessions',
        applying: 'Applying…',
        close: 'Close',
        loading: 'Reading sessions and models…',
        none: 'No models are routable right now.',
        sourceLabel: 'Source',
        sourceCurrent: 'Current session',
        sourceManual: 'Chosen here',
        progress: '{done}/{total}',
        already: '{n} already matched',
        skipped: '{n} subagent sessions skipped',
        doneTitle: 'Done',
        doneSummary: 'Updated {ok}, already matched {already}, subagents skipped {skipped}.',
        failedTitle: '{n} could not be updated',
        failedMore: '+{n} more failures not shown',
        errorBusy: 'A previous batch is still running.',
        errorModel: 'The catalog does not list that model.',
        errorEffort: 'That model does not publish this thinking effort.',
        errorUnknown: 'The batch could not be started.',
        errorUnauthorized: 'The request was rejected by the connection trust fence.',
        errorBadRequest: 'The request was malformed.',
        errorApplyFailed: 'Could not write the model selection to every session.',
        errorStateFailed: 'Could not read the current state.',
        errorSerializeFailed: 'The response could not be serialized.',
        retry: 'Try again',
        reload: 'Reload',
        noEffort: 'This model publishes no thinking levels.',
        subagentNote: 'Subagent sessions follow their parent and are never written directly.',
      },
      zh: {
        chip: '所有会话',
        title: '统一所有会话的模型与思考程度',
        subtitle: '一次写入每个会话的模型选择，思考强度随之一起生效。',
        modelLabel: '模型',
        effortLabel: '思考程度',
        effortAuto: '模型默认',
        scopeLabel: '范围',
        scopeAll: '全部会话',
        scopeOthers: '除当前会话外的其余会话',
        includeDefault: '同时设为新建会话的默认值',
        apply: '应用到会话',
        applying: '正在应用…',
        close: '关闭',
        loading: '正在读取会话与模型…',
        none: '当前没有可路由的模型。',
        sourceLabel: '来源',
        sourceCurrent: '当前会话',
        sourceManual: '在此选择',
        progress: '{done}/{total}',
        already: '{n} 个本来就一致',
        skipped: '跳过 {n} 个子代理会话',
        doneTitle: '完成',
        doneSummary: '更新 {ok} 个，本就一致 {already} 个，跳过子代理 {skipped} 个。',
        failedTitle: '{n} 个未能更新',
        failedMore: '另有 {n} 个失败未显示',
        errorBusy: '上一次批量还在进行中。',
        errorModel: '模型目录里没有这个模型。',
        errorEffort: '该模型不支持这个思考档位。',
        errorUnknown: '批量任务启动失败。',
        errorUnauthorized: '请求被连接信任栅栏拒绝，请刷新页面重试。',
        errorBadRequest: '请求格式不正确。',
        errorApplyFailed: '写入每个会话的模型选择时失败。',
        errorStateFailed: '读取当前状态失败。',
        errorSerializeFailed: '响应无法序列化。',
        retry: '重试',
        reload: '重新读取',
        noEffort: '该模型没有公布思考档位。',
        subagentNote: '子代理会话跟随父会话，不会被单独写入。',
      },
    }

    /** Host error code → dictionary key. */
    const ERROR_KEY = {
      'busy': 'errorBusy',
      'model-unknown': 'errorModel',
      'effort-unsupported': 'errorEffort',
      // 后端还有这些码，之前没有映射，全部落到 errorUnknown（「批量任务启动失败」），
      // 用户看不出到底是什么问题。
      'unauthorized': 'errorUnauthorized',
      'bad-request': 'errorBadRequest',
      'apply-failed': 'errorApplyFailed',
      'state-failed': 'errorStateFailed',
      'serialize-failed': 'errorSerializeFailed',
    }

    /** Put a finished count into localized copy. */
    function fill(text, values) {
      return String(text).replace(/\{(\w+)\}/g, (whole, key) => (key in values ? String(values[key]) : whole))
    }

    /**
     * Coerce an effort id to the string the Host expects.
     *
     * The projection reports effort as a branded string, while a value read back
     * from a catalog entry may be a plain string; both mean the same level.
     * An empty value means "let the model decide" and must be dropped, not sent
     * as `''`.
     */
    function effortOf(value) {
      return typeof value === 'string' && value !== '' ? value : undefined
    }

    /** Build a detached `{ provider, model, reasoningEffort? }` from a projection. */
    function targetOf(selection, effortOverride) {
      if (selection === null || typeof selection !== 'object') return null
      if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
      const effort = effortOverride === undefined ? effortOf(selection.reasoningEffort) : effortOverride
      return {
        provider: selection.provider,
        model: selection.model,
        ...effort === undefined ? {} : { reasoningEffort: effort },
      }
    }

    /** Loopback JSON call; network and business failures collapse to `{ ok, data }`. */
    async function call(path, init) {
      try {
        const response = await fetch(`${PREFIX}${path}`, init)
        let data = null
        try {
          data = await response.json()
        } catch {
          /* a non-JSON answer leaves data null */
        }
        return { ok: response.ok, status: response.status, data }
      } catch (error) {
        return { ok: false, status: 0, data: { message: error instanceof Error ? error.message : String(error) } }
      }
    }

    /** Styles, built once per mount and removed with the component. */
    const CSS = `
.umd-wrap { position: relative; display: inline-flex; align-items: center; }
.umd-chip {
  display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35));
  background: transparent; color: var(--dsw-alias-label-secondary, inherit);
  font: inherit; font-size: 12px; line-height: 1; cursor: pointer; white-space: nowrap;
}
.umd-chip:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
.umd-chip[data-busy="true"] { opacity: .75; }
.umd-glyph { display: inline-block; line-height: 1; }
/* The progress readout and the label collapse together; see the media query. */
.umd-chipText { display: inline-block; }
/*
 * Narrow windows: the composer row is the tightest space in the app, and this
 * control is one of several sitting in it. Below the breakpoint the button keeps
 * only its glyph, so the row does not wrap or squeeze the model seat.
 *
 * The title attribute is the label's fallback — it stays reachable on hover, and
 * the accessible name is carried by the button's own label rather than by the
 * hidden span. A CSS-only collapse is deliberate: it reacts during the same
 * frame the window resizes in, where a JS measurement would lag by a frame and
 * flicker while dragging.
 */
@media (max-width: 720px) {
  .umd-chipText { display: none; }
  .umd-chip { padding: 0; width: 24px; justify-content: center; gap: 0; }
}
@media (max-width: 520px) {
  .umd-panel { width: min(340px, calc(100vw - 24px)); }
}
.umd-panel {
  position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 40;
  width: 340px; max-height: min(70vh, 560px); overflow: auto;
  padding: 12px; border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4));
  box-shadow: 0 8px 28px rgba(0,0,0,.22);
  color: var(--dsw-alias-label-primary, inherit); font-size: 12px; text-align: left;
}
.umd-title { font-weight: 600; font-size: 13px; margin-bottom: 4px; }
.umd-sub { color: var(--dsw-alias-label-caption, inherit); line-height: 1.45; margin-bottom: 10px; }
.umd-label { display: block; margin: 10px 0 4px; color: var(--dsw-alias-label-secondary, inherit); font-weight: 500; }
.umd-select {
  width: 100%; height: 28px; padding: 0 8px; border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4));
  background: var(--dsw-alias-bg-layer-2, transparent); color: inherit; font: inherit;
}
.umd-row { display: flex; gap: 8px; }
.umd-row > * { flex: 1; min-width: 0; }
.umd-note { color: var(--dsw-alias-label-caption, inherit); line-height: 1.4; margin-top: 6px; }
.umd-actions { display: flex; gap: 8px; margin-top: 12px; }
.umd-btn {
  flex: 1; height: 28px; border-radius: var(--dsw-radius-sm, 6px); font: inherit; font-size: 12px;
  padding: 0 10px; cursor: pointer;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
  background: transparent; color: var(--dsw-alias-label-primary, inherit);
}
.umd-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
.umd-btn:disabled { cursor: not-allowed; opacity: .45; }
.umd-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
.umd-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #3b56d4); }
.umd-bar { height: 4px; border-radius: 2px; background: var(--dsw-alias-bg-layer-3, rgba(128,128,128,.2)); overflow: hidden; margin: 10px 0 6px; }
.umd-barFill { height: 100%; background: var(--dsw-alias-brand-primary, #4d6bfe); transition: width .2s ease; }
.umd-err { color: var(--dsw-alias-label-error, #d33); line-height: 1.4; margin-top: 8px; word-break: break-word; }
.umd-ok { color: var(--dsw-alias-label-secondary, inherit); line-height: 1.45; margin-top: 8px; }
.umd-fails { margin: 8px 0 0; padding: 8px; border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.1)); max-height: 140px; overflow: auto; }
.umd-fail { margin: 0 0 4px; line-height: 1.4; word-break: break-word; }
.umd-fail:last-child { margin-bottom: 0; }
.umd-check { display: flex; align-items: center; gap: 6px; margin-top: 10px; cursor: pointer; }
`

    /**
     * Install this plugin's stylesheet once per page, keyed by an id so a
     * re-mount refreshes the text instead of stacking duplicates.
     */
    function ensureCss() {
      if (typeof document === 'undefined') return
      const id = 'dsh-unified-model-style'
      const existing = document.getElementById(id)
      if (existing !== null) {
        if (existing.textContent !== CSS) existing.textContent = CSS
        return
      }
      const style = document.createElement('style')
      style.id = id
      style.dataset.plugin = 'dsh-unified-model'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /**
     * The composer control.
     *
     * @returns {Function} the slot component.
     */
    function createControl() {
      return function UnifiedModelControl(props) {
        const { sessionId, useProjection } = props
        // The slot injects `t` once the plugin registers its dictionaries under
        // this NS; fall back to the English copy if a host ever omits it.
        const t = typeof props.t === 'function'
          ? (key) => props.t(key)
          : (key) => DICTS.en[key] ?? key

        /** The current session's own selection, when the projection is available. */
        const projection = typeof useProjection === 'function' ? useProjection('modelSelection') : null
        const currentSelection = (() => {
          if (projection === null || typeof projection !== 'object') return null
          return projection.next ?? projection.lastUsed ?? null
        })()

        const [open, setOpen] = React.useState(false)
        const [state, setState] = React.useState(null)
        const [stateError, setStateError] = React.useState(null)
        const [provider, setProvider] = React.useState('')
        const [model, setModel] = React.useState('')
        const [effort, setEffort] = React.useState('')
        const [scope, setScope] = React.useState('all')
        const [alsoDefault, setAlsoDefault] = React.useState(false)
        const [phase, setPhase] = React.useState('idle')
        const [run, setRun] = React.useState(null)
        const [error, setError] = React.useState(null)
        const timer = React.useRef(null)
        /** The chip+panel container; outside clicks are judged against it. */
        const wrapRef = React.useRef(null)

        /** Stop the poll timer; safe to call repeatedly. */
        const stopPolling = React.useCallback(() => {
          if (timer.current !== null) {
            clearInterval(timer.current)
            timer.current = null
          }
        }, [])

        React.useEffect(() => stopPolling, [stopPolling])

        /**
         * Dismiss the panel the way any popup is expected to close: a pointer
         * press anywhere outside it, or Escape.
         *
         * Both listeners are attached only while the panel is open, and the
         * outside test is containment of the whole chip+panel container — the
         * chip must stay clickable to toggle the panel shut. `pointerdown`
         * rather than `click` means a press on a scrollbar, a select, or any
         * non-button surface counts, and using the capture phase makes it fire
         * before the surface under the cursor can swallow it.
         *
         * The listener is registered in an effect, so it lands after the click
         * that opened the panel has finished dispatching and cannot close it
         * again immediately.
         */
        React.useEffect(() => {
          if (!open) return undefined
          if (typeof document === 'undefined') return undefined

          const onPointerDown = (event) => {
            const wrap = wrapRef.current
            const target = event.target
            if (wrap === null || target === null) return
            if (typeof wrap.contains === 'function' && wrap.contains(target)) return
            setOpen(false)
          }
          const onKeyDown = (event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              setOpen(false)
            }
          }

          document.addEventListener('pointerdown', onPointerDown, true)
          document.addEventListener('keydown', onKeyDown, true)
          return () => {
            document.removeEventListener('pointerdown', onPointerDown, true)
            document.removeEventListener('keydown', onKeyDown, true)
          }
        }, [open])

        /** Adopt a fresh `/state` payload, keeping a manual choice when it still exists. */
        const adopt = React.useCallback((data) => {
          setState(data)
          setStateError(null)
          const groups = data?.catalog?.groups ?? []
          if (groups.length === 0) return
          const exists = (group, id) => (group?.models ?? []).some((entry) => entry.id === id)
          // Prefer the current session's own model as the initial target: it is
          // the selection the user can see and reason about.
          const fromCurrent = targetOf(currentSelection)
          setProvider((previous) => {
            if (previous !== '' && groups.some((group) => group.id === previous)) return previous
            if (fromCurrent !== null && groups.some((group) => group.id === fromCurrent.provider)) return fromCurrent.provider
            return groups[0].id
          })
          setModel((previous) => {
            if (previous !== '') return previous
            return fromCurrent !== null && exists(groups.find((group) => group.id === fromCurrent.provider), fromCurrent.model)
              ? fromCurrent.model
              : (groups[0].models?.[0]?.id ?? '')
          })
          setEffort((previous) => (previous !== '' ? previous : (fromCurrent?.reasoningEffort ?? '')))
        }, [currentSelection])

        /** Read the current catalog and session list. */
        const refresh = React.useCallback(async () => {
          const { ok, data } = await call('/state')
          if (!ok || data?.ok !== true) {
            setStateError(String(data?.message ?? t('errorUnknown')))
            return null
          }
          adopt(data)
          if (data.run !== null) {
            setRun(data.run)
            setPhase(data.run.running === true ? 'running' : 'done')
          }
          return data
        }, [adopt, t])

        React.useEffect(() => {
          if (!open || state !== null) return undefined
          void refresh()
          return undefined
        }, [open, state, refresh])

        const groups = state?.catalog?.groups ?? []
        const selectedGroup = groups.find((group) => group.id === provider)
        const models = selectedGroup?.models ?? []
        const selectedModel = models.find((entry) => entry.id === model)
        const efforts = selectedModel?.reasoning?.efforts ?? []

        // An effort that the newly chosen model does not publish would be
        // rejected by the Host, so it resets to "model default" on a model change.
        React.useEffect(() => {
          if (effort === '') return
          if (efforts.length === 0) return
          if (!efforts.some((entry) => entry.id === effort)) setEffort('')
        }, [effort, efforts])

        /** Start one batch, then poll until it settles. */
        const start = React.useCallback(async () => {
          const target = targetOf({ provider, model, reasoningEffort: effortOf(effort) }, effortOf(effort))
          if (target === null) return
          setError(null)
          setPhase('running')
          setRun(null)

          const body = {
            provider: target.provider,
            model: target.model,
            ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
            scope,
            ...(scope === 'others' && typeof sessionId === 'string' ? { excludeSessionId: sessionId } : {}),
          }

          if (alsoDefault) {
            const saved = await call('/default', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            })
            if (!saved.ok || saved.data?.ok !== true) {
              setError(String(saved.data?.message ?? t('errorUnknown')))
              setPhase('error')
              return
            }
          }

          const { ok, status, data } = await call('/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          if (!ok || data?.ok !== true) {
            setPhase('error')
            setError(t(ERROR_KEY[data?.code] ?? 'errorUnknown'))
            if (status === 409 && data?.run !== undefined && data.run !== null) setRun(data.run)
            return
          }
          if (data.run !== null) setRun(data.run)

          stopPolling()
          timer.current = setInterval(() => {
            void (async () => {
              const polled = await call('/status')
              const next = polled.data?.run ?? null
              setRun(next)
              if (next === null || next.running !== true) {
                stopPolling()
                setPhase('done')
              }
            })()
          }, 800)
        }, [provider, model, effort, scope, alsoDefault, sessionId, stopPolling, t])

        const busy = phase === 'running'
        const canApply = provider !== '' && model !== '' && !busy

        // The chip is only the button; the container below supplies the
        // positioning context and the ref that outside-clicks are judged against.
        //
        // The glyph always renders and the text collapses under a media query, so
        // `aria-label` carries the accessible name independently of what is
        // visually shown: hiding the span with CSS would otherwise erase the
        // button's only text content from the accessibility tree.
        const chipText = busy && run !== null
          ? fill(t('progress'), { done: run.done, total: run.total })
          : t('chip')
        const chip = h('button', {
          type: 'button',
          className: 'umd-chip',
          'data-busy': busy ? 'true' : 'false',
          'data-open': open ? 'true' : 'false',
          'aria-expanded': open ? 'true' : 'false',
          'aria-haspopup': 'dialog',
          'aria-label': t('title'),
          title: `${t('title')} · ${chipText}`,
          onClick: () => {
            setOpen((value) => !value)
            if (phase === 'done' || phase === 'error') {
              setPhase('idle')
              setError(null)
            }
          },
        },
        h('span', { className: 'umd-glyph', 'aria-hidden': 'true' }, '⇉'),
        h('span', { className: 'umd-chipText' }, chipText),
        )

        if (!open) return h('div', { className: 'umd-wrap', ref: wrapRef }, chip)

        /** Rows: loading, the pickers, progress, failures. */
        const children = []
        children.push(h('div', { key: 'title', className: 'umd-title' }, t('title')))
        children.push(h('div', { key: 'sub', className: 'umd-sub' }, t('subtitle')))

        if (stateError !== null) {
          children.push(h('div', { key: 'stateError', className: 'umd-err' }, stateError))
          children.push(h('div', { key: 'reload', className: 'umd-actions' },
            h('button', {
              type: 'button',
              className: 'umd-btn',
              onClick: () => { setState(null); setStateError(null); void refresh() },
            }, t('reload')),
          ))
        } else if (state === null) {
          children.push(h('div', { key: 'loading', className: 'umd-note' }, t('loading')))
        } else if (groups.length === 0) {
          children.push(h('div', { key: 'none', className: 'umd-note' }, t('none')))
        } else {
          children.push(h('label', { key: 'modelLabel', className: 'umd-label' }, t('modelLabel')))
          children.push(h('div', { key: 'pickers', className: 'umd-row' },
            h('select', {
              className: 'umd-select',
              value: provider,
              disabled: busy,
              onChange: (event) => {
                const next = event.target.value
                setProvider(next)
                const group = groups.find((entry) => entry.id === next)
                setModel(group?.models?.[0]?.id ?? '')
                setEffort('')
              },
            }, groups.map((group) => h('option', { key: group.id, value: group.id }, group.name))),
            h('select', {
              className: 'umd-select',
              value: model,
              disabled: busy,
              onChange: (event) => setModel(event.target.value),
            }, models.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name))),
          ))

          children.push(h('label', { key: 'effortLabel', className: 'umd-label' }, t('effortLabel')))
          if (efforts.length === 0) {
            children.push(h('div', { key: 'noEffort', className: 'umd-note' }, t('noEffort')))
          } else {
            children.push(h('select', {
              key: 'effort',
              className: 'umd-select',
              value: effort,
              disabled: busy,
              onChange: (event) => setEffort(event.target.value),
            },
            h('option', { value: '' }, t('effortAuto')),
            efforts.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.name)),
            ))
          }

          children.push(h('label', { key: 'scopeLabel', className: 'umd-label' }, t('scopeLabel')))
          children.push(h('select', {
            key: 'scope',
            className: 'umd-select',
            value: scope,
            disabled: busy,
            onChange: (event) => setScope(event.target.value),
          },
          h('option', { value: 'all' }, t('scopeAll')),
          h('option', { value: 'others' }, t('scopeOthers')),
          ))

          children.push(h('label', { key: 'default', className: 'umd-check' },
            h('input', {
              type: 'checkbox',
              checked: alsoDefault,
              disabled: busy,
              onChange: (event) => setAlsoDefault(event.target.checked),
            }),
            h('span', null, t('includeDefault')),
          ))
          children.push(h('div', { key: 'subagentNote', className: 'umd-note' }, t('subagentNote')))

          children.push(h('div', { key: 'actions', className: 'umd-actions' },
            h('button', {
              type: 'button',
              className: 'umd-btn umd-btn-primary',
              disabled: !canApply,
              onClick: () => { void start() },
            }, busy ? t('applying') : t('apply')),
            h('button', {
              type: 'button',
              className: 'umd-btn',
              onClick: () => setOpen(false),
            }, t('close')),
          ))
        }

        if (run !== null && run.total > 0) {
          const ratio = run.total === 0 ? 0 : Math.round((run.done / run.total) * 100)
          children.push(h('div', { key: 'bar', className: 'umd-bar' },
            h('div', { className: 'umd-barFill', style: { width: `${ratio}%` } }),
          ))
          children.push(h('div', { key: 'counts', className: 'umd-note' },
            ` ${fill(t('progress'), { done: run.done, total: run.total })}`,
          ))
        }

        if (run !== null && run.running !== true) {
          const failed = run.failed ?? []
          children.push(h('div', { key: 'done', className: 'umd-ok' },
            `${t('doneTitle')} · ${fill(t('doneSummary'), {
              ok: run.ok,
              already: run.already,
              skipped: run.skippedSubagents,
            })}`,
          ))
          if (run.error !== null && run.error !== undefined) {
            children.push(h('div', { key: 'runError', className: 'umd-err' }, String(run.error)))
          }
          if (failed.length > 0) {
            children.push(h('div', { key: 'failedTitle', className: 'umd-err' }, fill(t('failedTitle'), { n: failed.length })))
            children.push(h('div', { key: 'fails', className: 'umd-fails' },
              failed.map((entry, index) => h('p', { key: `${entry.sessionId}-${index}`, className: 'umd-fail' },
                `${entry.sessionId}: ${entry.reason}`)),
            ))
            if ((run.failedOverflow ?? 0) > 0) {
              children.push(h('div', { key: 'overflow', className: 'umd-note' },
                fill(t('failedMore'), { n: run.failedOverflow })))
            }
          }
        }

        if (error !== null) {
          children.push(h('div', { key: 'err', className: 'umd-err' }, error))
        }

        return h('div', { className: 'umd-wrap', ref: wrapRef },
          chip,
          h('div', { className: 'umd-panel', role: 'dialog', 'aria-label': t('title') }, children),
        )
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const Control = createControl()

        ctx.effect(() => ctx.locale.register(NS, 'en', DICTS.en), 'unified-model: dictionary (en)')
        ctx.effect(() => ctx.locale.register(NS, 'zh', DICTS.zh), 'unified-model: dictionary (zh)')
        ensureCss()

        // The control sits immediately left of the shipped model seat
        // (`conversation.input.right` is the compact-control row before the
        // submit action), so "apply everywhere" reads as part of the model
        // affordance rather than a separate toolbar.
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'unified-model',
          order: 50,
          locale: NS,
        }, Control))

        // The panel styles are component-scoped: rendered as a <style> element
        // inside the tree so unmounting removes them with the control.
        ctx.effect(() => () => {
          if (typeof document === 'undefined') return
          document.getElementById('dsh-unified-model-style')?.remove()
        }, 'unified-model: style cleanup')
      },
    }
  },
})
