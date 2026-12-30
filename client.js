window.__ModuleLoader__.load({
  id: '@local/dsh-opencode-cli',
  factory(require) {
    const React = require('react')
    const SLOT = 'conversation.input.right'
    const COMMAND_NAME = 'opencode'
    const STATE_TAG = '@local/dsh-opencode-cli/state/v2.'
    const MENU_ID = 'opencode-cli-model-menu'

    const COLORS = {
      success: 'var(--dsw-alias-state-success-primary, #15803d)',
      error: 'var(--dsw-alias-state-error-primary, #b91c1c)',
      secondary: 'var(--dsw-alias-label-secondary, #6b7280)',
      primary: 'var(--dsw-alias-label-primary, #111827)',
      border: 'var(--dsw-alias-border-l2, #d1d5db)',
      subtle: 'var(--dsw-alias-border-l1, #e5e7eb)',
      overlay: 'var(--dsw-alias-bg-overlay, #ffffff)',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08))',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
    }

    function errorMessage(error) {
      if (!error) return 'OpenCode 请求失败'
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message) return error.message
      if (typeof error.code === 'string' && error.code) return error.code
      try { return JSON.stringify(error) } catch (_) { return String(error) }
    }

    function unwrapRemote(response) {
      if (!response || typeof response !== 'object') throw new Error('OpenCode：空的 Remote 响应')
      if (response.ok !== true) throw new Error(errorMessage(response.error))
      return response.value
    }

    function decodeBase64UrlUtf8(input) {
      const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
      const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4)
      const binary = atob(padded)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return new TextDecoder().decode(bytes)
    }

    /**
     * 从有效的 `/opencode` 描述符读取 Host 权威的会话级状态。
     * 以 STATE_TAG 开头的 definitionId 携带带版本的 JSON 负载；
     * commands.list 是纯读取，不写会话日志。
     */
    function decodeState(descriptor) {
      const id = descriptor && descriptor.definitionId
      if (typeof id !== 'string' || !id.startsWith(STATE_TAG)) {
        throw new Error('OpenCode：Host 未提供状态描述')
      }
      let payload
      try { payload = JSON.parse(decodeBase64UrlUtf8(id.slice(STATE_TAG.length))) } catch (_) {
        throw new Error('OpenCode：状态描述无法解析')
      }
      if (!payload || payload.v !== 2 || (payload.e !== 0 && payload.e !== 1) || !Array.isArray(payload.mv) || !Array.isArray(payload.c)) {
        throw new Error('OpenCode：不支持的开关状态版本')
      }
      const models = []
      for (const pair of payload.c) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0]) continue
        const available = pair.length > 2 ? (pair[2] === 1 ? true : pair[2] === 0 ? false : null) : null
        models.push({ id: pair[0], label: typeof pair[1] === 'string' && pair[1] ? pair[1] : pair[0], available })
      }
      const visible = payload.mv.filter((id) => typeof id === 'string' && models.some((item) => item.id === id))
      const selectedModel = typeof payload.m === 'string' && payload.m ? payload.m : null
      if (selectedModel && !visible.includes(selectedModel)) visible.push(selectedModel)
      const discovery = typeof payload.ds === 'string' && payload.ds
        ? {
            state: payload.ds,
            error: typeof payload.de === 'string' && payload.de ? payload.de : null,
            count: Number.isFinite(payload.dn) ? payload.dn : 0,
            includeDiscovered: payload.di === 1,
          }
        : null
      return {
        enabled: payload.e === 1,
        model: selectedModel,
        models,
        visible,
        discovery,
      }
    }

    async function readState(commands, sessionId) {
      const descriptors = unwrapRemote(await commands.list(sessionId))
      if (!Array.isArray(descriptors)) throw new Error('OpenCode：commands.list 返回格式异常')
      return decodeState(descriptors.find(item => item && item.name === COMMAND_NAME))
    }

    async function runCommand(commands, sessionId, line) {
      const execution = unwrapRemote(await commands.execute(sessionId, line, []))
      if (!execution || !execution.result) throw new Error('OpenCode 控制命令未注册')
      if (execution.result.kind !== 'success') throw new Error(execution.result.text || 'OpenCode 请求失败')
      return execution.result.text || ''
    }

    // DSH 0.3 使用点号形式的关联服务键，0.4+ 规范化为冒号键。调用时动态解析，
    // 使同一份产物能跨过改名与后续命名空间迁移，而不写死某个版本的静态 inject。
    const REMOTE_COMMANDS_KEYS = ['remote:commands', 'remote.commands']

    function resolveRemoteCommands(ctx) {
      for (const key of REMOTE_COMMANDS_KEYS) {
        try {
          const commands = ctx.get?.(key)
          if (commands) return commands
        } catch (_) { /* unavailable on this runtime or not mounted yet */ }
      }
      try { return ctx.remote?.commands } catch (_) { return undefined }
    }

    function requireCommands(getCommands) {
      const commands = typeof getCommands === 'function' ? getCommands() : undefined
      if (!commands) throw new Error('OpenCode：Remote 命令服务尚未就绪，请稍后重试。')
      return commands
    }

    // 每个会话的弹出菜单界面状态挂在 window 上：Host 描述符更新若导致组件重挂载
    // 甚至客户端模块重新求值，仍能恢复菜单、当前页与滚动位置，不会在勾选模型时
    // 直接把菜单关掉。页面真正刷新后 window 重新创建，状态自然回到关闭。
    const UI_STATE_KEY = '__dsh_opencode_cli_ui_state__'

    function uiStateStore() {
      let store = window[UI_STATE_KEY]
      if (!(store instanceof Map)) {
        store = new Map()
        try {
          Object.defineProperty(window, UI_STATE_KEY, { value: store, configurable: true })
        } catch (_) {
          window[UI_STATE_KEY] = store
        }
      }
      return store
    }

    function readSessionUi(sessionId) {
      const store = uiStateStore()
      const saved = sessionId ? store.get(sessionId) : undefined
      return {
        menuOpen: Boolean(saved && saved.menuOpen),
        settingsOpen: Boolean(saved && saved.settingsOpen),
        menuStyle: saved && saved.menuStyle ? saved.menuStyle : {},
        scrollTop: saved && Number.isFinite(saved.scrollTop) ? saved.scrollTop : 0,
      }
    }

    function writeSessionUi(sessionId, ui) {
      if (!sessionId) return
      const store = uiStateStore()
      store.set(sessionId, {
        menuOpen: Boolean(ui.menuOpen),
        settingsOpen: Boolean(ui.settingsOpen),
        menuStyle: ui.menuStyle && typeof ui.menuStyle === 'object' ? ui.menuStyle : {},
        scrollTop: Number.isFinite(ui.scrollTop) && ui.scrollTop > 0 ? ui.scrollTop : 0,
      })
      while (store.size > 100) {
        const oldest = store.keys().next().value
        if (oldest === sessionId || oldest === undefined) break
        store.delete(oldest)
      }
    }

    const pillBase = {
      display: 'inline-flex',
      alignItems: 'center',
      height: '28px',
      boxSizing: 'border-box',
      font: 'inherit',
      fontSize: '12px',
      fontWeight: 500,
      lineHeight: 1,
      whiteSpace: 'nowrap',
    }

    const menuText = {
      margin: 0,
      color: COLORS.primary,
      fontSize: '13px',
      lineHeight: '18px',
    }

    function OpenCodeControl(props) {
      const sessionId = props.sessionId
      const getCommands = props.getCommands
      const epochRef = React.useRef(0)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const initialUiRef = React.useRef(null)
      if (initialUiRef.current === null) initialUiRef.current = readSessionUi(sessionId)
      const uiRef = React.useRef({
        sessionId,
        menuOpen: initialUiRef.current.menuOpen,
        settingsOpen: initialUiRef.current.settingsOpen,
        menuStyle: initialUiRef.current.menuStyle,
        scrollTop: initialUiRef.current.scrollTop,
      })

      const [status, setStatus] = React.useState('loading')
      const [model, setModel] = React.useState(null)
      const [models, setModels] = React.useState([])
      const [visible, setVisible] = React.useState([])
      const [discovery, setDiscovery] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [menuOpen, setMenuOpenState] = React.useState(initialUiRef.current.menuOpen)
      const [settingsOpen, setSettingsOpenState] = React.useState(initialUiRef.current.settingsOpen)
      const [menuStyle, setMenuStyleState] = React.useState(initialUiRef.current.menuStyle)

      const saveUi = React.useCallback((patch) => {
        uiRef.current = Object.assign({}, uiRef.current, patch)
        writeSessionUi(uiRef.current.sessionId, uiRef.current)
      }, [])

      const setMenuOpen = React.useCallback((value) => {
        const next = typeof value === 'function' ? value(uiRef.current.menuOpen) : value
        if (next === uiRef.current.menuOpen) return
        saveUi({ menuOpen: next })
        setMenuOpenState(next)
      }, [saveUi])

      const setSettingsOpen = React.useCallback((value) => {
        const next = typeof value === 'function' ? value(uiRef.current.settingsOpen) : value
        if (next === uiRef.current.settingsOpen) return
        saveUi({ settingsOpen: next })
        setSettingsOpenState(next)
      }, [saveUi])

      const setMenuStyle = React.useCallback((value) => {
        const next = typeof value === 'function' ? value(uiRef.current.menuStyle) : value
        saveUi({ menuStyle: next })
        setMenuStyleState(next)
      }, [saveUi])

      const applyPayload = React.useCallback((payload) => {
        setStatus(payload.enabled ? 'on' : 'off')
        setModel(payload.model)
        setModels(payload.models)
        setVisible(payload.visible)
        setDiscovery(payload.discovery || null)
        setError(null)
      }, [])

      const load = React.useCallback(() => {
        const epoch = ++epochRef.current
        const previousSession = uiRef.current.sessionId
        if (previousSession !== sessionId) {
          if (previousSession) saveUi({ menuOpen: false, settingsOpen: false, scrollTop: 0 })
          uiRef.current = {
            sessionId,
            menuOpen: false,
            settingsOpen: false,
            menuStyle: {},
            scrollTop: 0,
          }
          setMenuOpenState(false)
          setSettingsOpenState(false)
          setMenuStyleState({})
          writeSessionUi(sessionId, uiRef.current)
        }
        setStatus('loading')
        setBusy(null)
        setError(null)
        if (!sessionId) return
        Promise.resolve().then(() => readState(requireCommands(getCommands), sessionId)).then((payload) => {
          if (epochRef.current !== epoch) return
          applyPayload(payload)
        }, (failure) => {
          if (epochRef.current !== epoch) return
          setStatus('error')
          setError(errorMessage(failure))
        })
      }, [getCommands, sessionId, saveUi, applyPayload])

      React.useEffect(() => {
        load()
        return () => { epochRef.current += 1 }
      }, [load])

      // 原生 <dialog>.show() 把次级菜单放入 top layer，因此不会被输入框的
      // overflow 或层叠上下文裁剪。
      React.useEffect(() => {
        const dialog = menuRef.current
        if (!dialog) return
        if (menuOpen) {
          if (!dialog.open) {
            try {
              dialog.show()
              dialog.focus({ preventScroll: true })
            } catch (_) { /* jsdom / unsupported show() */ }
          }
          try { dialog.scrollTop = uiRef.current.scrollTop || 0 } catch (_) { /* 忽略滚动恢复失败 */ }
        } else if (!menuOpen && dialog.open) {
          dialog.close()
          try { triggerRef.current?.focus({ preventScroll: true }) } catch (_) { /* ignore focus restoration */ }
        }
      }, [menuOpen, settingsOpen])

      React.useEffect(() => {
        if (!menuOpen) return undefined
        const onPointerDown = (event) => {
          const dialog = menuRef.current
          const trigger = triggerRef.current
          if (dialog && dialog.contains(event.target)) return
          if (trigger && trigger.contains(event.target)) return
          setMenuOpen(false)
        }
        const closeOnViewportChange = () => setMenuOpen(false)
        const onViewportScroll = (event) => {
          const dialog = menuRef.current
          const target = event.target
          if (dialog && target && typeof target.nodeType === 'number' && dialog.contains(target)) return
          setMenuOpen(false)
        }
        const onEscape = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setMenuOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onEscape, true)
        window.addEventListener('resize', closeOnViewportChange)
        window.addEventListener('scroll', onViewportScroll, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onEscape, true)
          window.removeEventListener('resize', closeOnViewportChange)
          window.removeEventListener('scroll', onViewportScroll, true)
        }
      }, [menuOpen])

      const toggle = React.useCallback(() => {
        if (!sessionId || busy || status === 'loading') return
        if (status === 'error' || error !== null) { load(); return }
        const next = status !== 'on'
        const epoch = epochRef.current
        setBusy('toggle')
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode ' + (next ? 'on' : 'off'))
            if (epochRef.current !== epoch) return
            setStatus(next ? 'on' : 'off')
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              if (epochRef.current === epoch) setError('已切换，但刷新状态失败：' + errorMessage(refreshError))
            }
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, load, applyPayload])

      const chooseModel = React.useCallback((id) => {
        if (!sessionId || busy || status === 'loading' || status === 'error') return
        if (error !== null) { load(); return }
        const candidate = models.find((item) => item.id === id)
        if (!candidate || candidate.available === false) {
          setError('该模型不在本机 OpenCode 的可用模型列表中。请检查 OpenCode 登录/权限，或修改插件配置的 models。')
          return
        }
        if (id === model) { setMenuOpen(false); return }
        const epoch = epochRef.current
        setBusy('model:' + id)
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode model ' + id)
            if (epochRef.current !== epoch) return
            setModel(id)
            let refreshed = true
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              refreshed = false
              if (epochRef.current === epoch) setError('已选择，但刷新状态失败：' + errorMessage(refreshError))
            }
            if (epochRef.current === epoch && refreshed) setMenuOpen(false)
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, model, models, load, applyPayload])

      const changeVisibility = React.useCallback((line) => {
        if (!sessionId || busy || status === 'loading' || status === 'error') return
        if (error !== null) { load(); return }
        const epoch = epochRef.current
        setBusy('visibility')
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, line)
            if (epochRef.current !== epoch) return
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              if (epochRef.current === epoch) setError('已更新显示设置，但刷新状态失败：' + errorMessage(refreshError))
            }
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, load, applyPayload])

      const refreshModels = React.useCallback(() => {
        if (!sessionId || busy || status === 'loading' || status === 'error') return
        if (error !== null) { load(); return }
        const epoch = epochRef.current
        setBusy('refresh')
        setError(null)
        ;(async () => {
          let commandFailure = null
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode refresh')
          } catch (failure) {
            commandFailure = failure
          }
          if (epochRef.current !== epoch) return
          try {
            const fresh = await readState(requireCommands(getCommands), sessionId)
            if (epochRef.current === epoch) applyPayload(fresh)
          } catch (refreshError) {
            if (epochRef.current === epoch) setError('刷新模型发现后读取状态失败：' + errorMessage(refreshError))
          } finally {
            if (epochRef.current === epoch) {
              if (commandFailure !== null) setError(errorMessage(commandFailure))
              setBusy(null)
            }
          }
        })()
      }, [getCommands, sessionId, busy, status, error, load, applyPayload])

      const openSettings = React.useCallback(() => {
        if (!sessionId || status === 'loading' || status === 'error' || error !== null || busy) return
        saveUi({ scrollTop: 0 })
        setError(null)
        setSettingsOpen(true)
      }, [sessionId, status, error, busy, saveUi])

      const showAllModels = React.useCallback(() => changeVisibility('/opencode visible all'), [changeVisibility])
      const resetVisibleModels = React.useCallback(() => changeVisibility('/opencode visible default'), [changeVisibility])

      const toggleMenu = React.useCallback(() => {
        if (!sessionId || status === 'loading' || status === 'error' || error !== null || busy) return
        const trigger = triggerRef.current
        if (!trigger) return
        const rect = trigger.getBoundingClientRect()
        const width = Math.max(240, Math.min(340, window.innerWidth - 16))
        const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8)
        setMenuStyle({
          position: 'fixed',
          left: left + 'px',
          bottom: Math.max(8, window.innerHeight - rect.top + 8) + 'px',
          width: width + 'px',
          maxHeight: Math.max(160, rect.top - 24) + 'px',
        })
        saveUi({ scrollTop: 0 })
        setSettingsOpen(false)
        setMenuOpen((open) => !open)
      }, [sessionId, status, error, busy, saveUi])

      const enabled = status === 'on'
      const loading = status === 'loading'
      const hasError = error !== null
      const shownModels = models.filter((option) => visible.includes(option.id))
      const availableCount = models.filter((option) => option.available !== false).length
      const allAvailableShown = models.every((option) => option.available === false || visible.includes(option.id))
      const accent = hasError || status === 'error' ? COLORS.error : enabled ? COLORS.success : COLORS.secondary
      const selectedLabel = model
        ? ((models.find((item) => item.id === model) || {}).label || model)
        : 'OpenCode CLI 默认'
      let label = 'OpenCode …'
      if (hasError || status === 'error') label = 'OpenCode 重试'
      else if (status === 'on') label = 'OpenCode 开'
      else if (status === 'off') label = 'OpenCode 关'

      let tip
      if (status === 'loading') tip = '正在读取当前会话的 OpenCode 开关与 CLI 调用模型…'
      else if (hasError || status === 'error') tip = (status === 'error' ? '读取 OpenCode 状态失败：' : 'OpenCode 操作失败：') + (error || '未知错误') + '。点击重试。'
      else if (status === 'on') tip = 'OpenCode 已开启（仅当前会话）· CLI 模型：' + selectedLabel + '。点击关闭主模型的 CLI 调用；点右侧箭头选择调用模型。'
      else tip = 'OpenCode 已关闭（仅当前会话）· 已选 CLI 模型：' + selectedLabel + '。点击允许主模型调用 CLI；点右侧箭头选择调用模型。'

      const mainStyle = Object.assign({}, pillBase, {
        gap: '6px',
        padding: '0 9px',
        borderRadius: '8px 0 0 8px',
        border: '1px solid ' + (enabled ? accent : hasError || status === 'error' ? accent : COLORS.border),
        borderRight: 'none',
        background: enabled
          ? 'color-mix(in srgb, ' + COLORS.success + ' 12%, transparent)'
          : hasError || status === 'error'
            ? 'color-mix(in srgb, ' + COLORS.error + ' 10%, transparent)'
            : COLORS.surface,
        color: status === 'off' ? COLORS.secondary : accent,
        cursor: loading || busy ? 'progress' : 'pointer',
        opacity: busy === 'toggle' ? 0.65 : 1,
      })

      const caretDisabled = !sessionId || loading || status === 'error' || hasError || busy !== null
      const caretStyle = Object.assign({}, pillBase, {
        justifyContent: 'center',
        width: '24px',
        padding: '0',
        borderRadius: '0 8px 8px 0',
        border: '1px solid ' + (enabled ? accent : hasError || status === 'error' ? accent : COLORS.border),
        background: enabled
          ? 'color-mix(in srgb, ' + COLORS.success + ' 12%, transparent)'
          : hasError || status === 'error'
            ? 'color-mix(in srgb, ' + COLORS.error + ' 10%, transparent)'
            : COLORS.surface,
        color: status === 'off' || status === 'error' ? COLORS.secondary : accent,
        cursor: caretDisabled ? 'default' : 'pointer',
        opacity: caretDisabled ? 0.55 : 1,
      })

      const head = React.createElement('div', { key: 'head', style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' } },
        React.createElement('div', { style: { minWidth: 0 } },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            React.createElement('strong', { style: { fontSize: '14px', lineHeight: '20px', fontWeight: 600, color: COLORS.primary } }, 'OpenCode CLI'),
            React.createElement('span', { style: { fontSize: '10px', lineHeight: '16px', padding: '0 5px', borderRadius: '999px', border: '1px solid ' + COLORS.border, color: COLORS.secondary } }, '外部')
          ),
          React.createElement('div', { style: { marginTop: '2px', fontSize: '12px', lineHeight: '17px', color: COLORS.secondary } }, '独立 CLI 进程 · 不继承 DSH 主对话历史；同 lane 复用自己的 OpenCode 会话')
        ),
        React.createElement('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          'data-opencode-menu-switch': '',
          disabled: loading || busy !== null,
          onClick: toggle,
          title: enabled ? '点击关闭当前会话的 OpenCode CLI 调用' : '点击允许主模型在当前会话调用 OpenCode CLI',
          style: Object.assign({}, pillBase, {
            flex: 'none',
            padding: '0 10px',
            borderRadius: '999px',
            border: '1px solid ' + (enabled ? COLORS.success : COLORS.border),
            background: enabled ? 'color-mix(in srgb, ' + COLORS.success + ' 12%, transparent)' : COLORS.surface,
            color: enabled ? COLORS.success : COLORS.secondary,
            cursor: busy !== null || loading ? 'progress' : 'pointer',
          }),
        }, React.createElement('span', { 'aria-hidden': 'true', style: { width: '6px', height: '6px', borderRadius: '999px', background: 'currentColor', marginRight: '6px', opacity: enabled ? 1 : 0.55 } }), enabled ? '已开启' : '已关闭')
      )
      const errorNotice = hasError
        ? React.createElement('div', { key: 'error', role: 'alert', style: { marginTop: '10px', padding: '7px 8px', borderRadius: '7px', background: 'color-mix(in srgb, ' + COLORS.error + ' 9%, transparent)', color: COLORS.error, fontSize: '11.5px', lineHeight: '16px', wordBreak: 'break-word' } }, error)
        : null
      const footer = React.createElement('div', { key: 'footer', style: { marginTop: '12px', paddingTop: '9px', borderTop: '1px solid ' + COLORS.subtle, fontSize: '11px', lineHeight: '16px', color: COLORS.secondary } }, '只切换 OpenCode CLI 的调用模型，不改变当前 DSH 主模型。同一 lane 会复用持久会话，达到上下文预算后自动交接。')
      const smallButton = {
        type: 'button',
        style: Object.assign({}, pillBase, {
          height: '24px', padding: '0 8px', borderRadius: '7px',
          border: '1px solid ' + COLORS.border, background: COLORS.surface,
          color: COLORS.primary, fontSize: '11px',
        }),
      }

      const noticeBoxStyle = {
        marginBottom: '8px', padding: '7px 8px', borderRadius: '7px',
        fontSize: '11.5px', lineHeight: '16px', wordBreak: 'break-word',
      }
      let discoveryNotice = null
      if (discovery && discovery.state === 'failed') {
        discoveryNotice = React.createElement('div', {
          key: 'discovery', role: 'alert', 'data-opencode-discovery': 'failed',
          style: Object.assign({}, noticeBoxStyle, { background: 'color-mix(in srgb, ' + COLORS.error + ' 9%, transparent)', color: COLORS.error }),
        },
          React.createElement('div', null, '模型发现失败，当前仅加载配置的 ' + models.length + ' 个模型。' + (discovery.error ? discovery.error : '')),
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '6px' } },
            React.createElement('button', Object.assign({}, smallButton, {
              key: 'retry-discovery',
              'data-opencode-discovery-retry': '',
              disabled: loading || busy !== null,
              onClick: refreshModels,
              style: Object.assign({}, smallButton.style, { cursor: loading || busy !== null ? 'default' : 'pointer' }),
            }), busy === 'refresh' ? '正在刷新…' : '重试模型发现'),
            React.createElement('span', { style: { color: COLORS.secondary } }, '也可运行 /opencode refresh')
          )
        )
      } else if (discovery && discovery.state === 'skipped') {
        discoveryNotice = React.createElement('div', {
          key: 'discovery', role: 'status', 'data-opencode-discovery': 'skipped',
          style: Object.assign({}, noticeBoxStyle, { background: COLORS.surface, color: COLORS.secondary }),
        }, '模型发现已关闭（discoverModels:false），当前仅显示配置的 ' + models.length + ' 个模型。')
      } else if (discovery && discovery.state === 'ok' && discovery.includeDiscovered === false && discovery.count > models.length) {
        discoveryNotice = React.createElement('div', {
          key: 'discovery', role: 'status', 'data-opencode-discovery': 'limited',
          style: Object.assign({}, noticeBoxStyle, { background: COLORS.surface, color: COLORS.secondary }),
        }, '本机发现 ' + discovery.count + ' 个模型；includeDiscovered 未开启，当前只列出配置的 ' + models.length + ' 个。')
      } else if (discovery && discovery.error) {
        discoveryNotice = React.createElement('div', {
          key: 'discovery', role: 'status', 'data-opencode-discovery': 'warning',
          style: Object.assign({}, noticeBoxStyle, { background: 'color-mix(in srgb, ' + COLORS.error + ' 9%, transparent)', color: COLORS.error }),
        }, discovery.error)
      }

      const pickerChildren = [
        discoveryNotice,
        React.createElement('div', { key: 'section-row', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '6px' } },
          React.createElement('div', { key: 'section', style: { fontSize: '11px', lineHeight: '16px', fontWeight: 600, letterSpacing: '0.02em', color: COLORS.secondary } }, '主模型调用时使用的 CLI 模型'),
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'settings',
            'data-opencode-settings': '',
            disabled: loading || busy !== null,
            onClick: openSettings,
            title: '选择哪些 OpenCode 模型显示在调用菜单中',
            style: Object.assign({}, smallButton.style, { flex: 'none', cursor: loading || busy !== null ? 'default' : 'pointer' }),
          }), '显示设置 ' + visible.length + '/' + models.length)
        ),
        models.some((option) => option.id === model && option.available === false)
          ? React.createElement('div', { key: 'unavailable-selected', role: 'status', style: { marginBottom: '7px', padding: '7px 8px', borderRadius: '7px', background: 'color-mix(in srgb, ' + COLORS.error + ' 9%, transparent)', color: COLORS.error, fontSize: '11.5px', lineHeight: '16px' } }, '当前模型在本机 OpenCode 中不可用。请检查 OpenCode 登录/权限，或在插件配置修改 model / models。')
          : null,
        React.createElement('div', { key: 'models', role: 'group', 'aria-label': 'OpenCode CLI 调用模型', 'data-opencode-shown-count': String(shownModels.length), style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          shownModels.length === 0
            ? React.createElement('div', { style: { padding: '8px 0', fontSize: '12px', color: COLORS.secondary } }, '当前没有显示任何模型。请打开“显示设置”勾选要用的模型。')
            : shownModels.map((option) => {
              const selected = option.id === model
              const optionBusy = busy === 'model:' + option.id
              const unavailable = option.available === false
              const disabled = loading || busy !== null || unavailable
              return React.createElement('button', {
                key: option.id,
                type: 'button',
                role: 'menuitemradio',
                'aria-checked': selected,
                'data-opencode-model': option.id,
                'data-selected': selected ? 'true' : 'false',
                'data-available': option.available === null ? 'unknown' : String(option.available),
                disabled,
                title: unavailable ? option.id + '（本机 OpenCode 未提供）' : option.id,
                onClick: () => chooseModel(option.id),
                onMouseDown: (event) => event.preventDefault(),
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '9px',
                  width: '100%',
                  padding: '7px 8px',
                  borderRadius: '8px',
                  border: '1px solid ' + (selected ? 'color-mix(in srgb, ' + COLORS.brand + ' 45%, transparent)' : 'transparent'),
                  background: selected ? 'color-mix(in srgb, ' + COLORS.brand + ' 9%, transparent)' : 'transparent',
                  color: COLORS.primary,
                  textAlign: 'left',
                  cursor: disabled ? 'default' : 'pointer',
                  opacity: optionBusy ? 0.55 : unavailable ? 0.48 : 1,
                  font: 'inherit',
                },
              },
              React.createElement('span', {
                'aria-hidden': 'true',
                style: { width: '14px', height: '14px', flex: 'none', boxSizing: 'border-box', borderRadius: '999px', border: '1.5px solid ' + (selected ? COLORS.brand : COLORS.border), display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'transparent' },
              }, selected ? React.createElement('span', { style: { width: '7px', height: '7px', borderRadius: '999px', background: COLORS.brand } }) : null),
              React.createElement('span', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
                React.createElement('span', { style: { fontSize: '12.5px', lineHeight: '17px', fontWeight: selected ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, option.label, unavailable ? React.createElement('span', { style: { marginLeft: '6px', fontSize: '10.5px', fontWeight: 500, color: COLORS.error } }, '本机不可用') : null),
                React.createElement('span', { style: { fontSize: '10.5px', lineHeight: '14px', color: COLORS.secondary, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, option.id)
              ))
            })
        ),
        errorNotice,
        footer,
      ].filter(Boolean)

      const settingsChildren = [
        React.createElement('div', { key: 'settings-head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '7px' } },
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'back',
            'data-opencode-settings-back': '',
            disabled: busy !== null,
            onClick: () => { saveUi({ scrollTop: 0 }); setError(null); setSettingsOpen(false) },
            style: Object.assign({}, smallButton.style, { cursor: busy !== null ? 'default' : 'pointer', fontWeight: 600 }),
          }), '← 返回模型选择'),
          React.createElement('span', { key: 'count', style: { fontSize: '11px', color: COLORS.secondary } }, '已显示 ' + visible.length + ' / ' + models.length)
        ),
        React.createElement('div', { key: 'settings-help', style: { marginBottom: '7px', fontSize: '11px', lineHeight: '16px', color: COLORS.secondary } }, '勾选的模型会出现在调用菜单；返回上一层点击单选项即设为当前调用模型。正在调用的模型会保留。完整列表可滚动；点“显示全部可用”可一次勾选本机模型。'),
        React.createElement('div', { key: 'settings-actions', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' } },
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'all',
            'data-opencode-show-all': '',
            disabled: loading || busy !== null || allAvailableShown,
            onClick: showAllModels,
            style: Object.assign({}, smallButton.style, { cursor: loading || busy !== null || allAvailableShown ? 'default' : 'pointer', opacity: loading || busy !== null || allAvailableShown ? 0.55 : 1 }),
          }), '显示全部可用 (' + availableCount + ')'),
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'reset',
            'data-opencode-show-default': '',
            disabled: loading || busy !== null,
            onClick: resetVisibleModels,
            style: Object.assign({}, smallButton.style, { cursor: loading || busy !== null ? 'default' : 'pointer' }),
          }), '恢复默认显示'),
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'refresh',
            'data-opencode-refresh': '',
            disabled: loading || busy !== null,
            onClick: refreshModels,
            style: Object.assign({}, smallButton.style, { cursor: loading || busy !== null ? 'default' : 'pointer' }),
          }), busy === 'refresh' ? '刷新中…' : '刷新模型')
        ),
        discoveryNotice,
        React.createElement('div', { key: 'settings-list', role: 'group', 'aria-label': '显示在调用菜单中的 OpenCode 模型', style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
          models.map((option) => {
            const shown = visible.includes(option.id)
            const active = option.id === model
            const unavailable = option.available === false
            const locked = active || (!shown && unavailable)
            const disabled = loading || busy !== null || locked
            const title = active
              ? '当前调用模型会保留在菜单中'
              : (!shown && unavailable ? '本机不可用，无法加入显示列表' : (shown ? '取消显示：' : '勾选以在调用菜单显示：') + option.id)
            return React.createElement('button', {
              key: option.id,
              type: 'button',
              role: 'checkbox',
              'aria-checked': shown,
              'data-opencode-visible-model': option.id,
              'data-visible': String(shown),
              'data-active': String(active),
              'data-available': option.available === null ? 'unknown' : String(option.available),
              disabled,
              title,
              onClick: () => changeVisibility('/opencode ' + (shown ? 'hide ' : 'show ') + option.id),
              onMouseDown: (event) => event.preventDefault(),
              style: {
                display: 'flex', alignItems: 'center', gap: '9px', width: '100%',
                padding: '6px 7px', borderRadius: '8px',
                border: '1px solid ' + (shown ? 'color-mix(in srgb, ' + COLORS.brand + ' 30%, transparent)' : 'transparent'),
                background: shown ? 'color-mix(in srgb, ' + COLORS.brand + ' 7%, transparent)' : 'transparent',
                color: COLORS.primary, textAlign: 'left', font: 'inherit',
                cursor: disabled ? 'default' : 'pointer',
                opacity: busy === 'visibility' ? 0.55 : (disabled && !active ? 0.48 : 1),
              },
            },
            React.createElement('span', {
              'aria-hidden': 'true',
              'data-opencode-checkbox': '',
              style: {
                width: '16px', height: '16px', flex: 'none', boxSizing: 'border-box',
                borderRadius: '5px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                border: '1.5px solid ' + (shown ? '#2563eb' : COLORS.border),
                background: shown ? '#2563eb' : 'transparent',
                color: '#ffffff',
              },
            }, shown
              ? React.createElement('svg', {
                  'data-opencode-checkmark': '',
                  'aria-hidden': 'true',
                  width: '11', height: '11', viewBox: '0 0 12 12',
                  style: { display: 'block', flex: 'none' },
                }, React.createElement('path', {
                  d: 'M2.2 6.2 L4.8 8.8 L9.8 3.2',
                  fill: 'none', stroke: '#ffffff', strokeWidth: '1.9',
                  strokeLinecap: 'round', strokeLinejoin: 'round',
                }))
              : null),
            React.createElement('span', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
              React.createElement('span', { style: { fontSize: '12.5px', lineHeight: '17px', fontWeight: active ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, option.label,
                active ? React.createElement('span', { style: { marginLeft: '6px', fontSize: '10.5px', fontWeight: 600, color: COLORS.brand } }, '当前调用') : null,
                unavailable ? React.createElement('span', { style: { marginLeft: '6px', fontSize: '10.5px', fontWeight: 500, color: COLORS.error } }, '本机不可用') : null),
              React.createElement('span', { style: { fontSize: '10.5px', lineHeight: '14px', color: COLORS.secondary, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, option.id)
            ))
          })
        ),
        errorNotice,
        footer,
      ].filter(Boolean)

      const dialogChildren = [
        head,
        React.createElement('div', { key: 'divider1', style: { height: '1px', background: COLORS.subtle, margin: '12px 0' } }),
        ...(settingsOpen ? settingsChildren : pickerChildren),
      ]

      return React.createElement('span', {
        'data-opencode-control': '',
        'data-status': status,
        'data-model': model || '',
        style: { display: 'inline-flex', alignItems: 'center', position: 'relative' },
      },
      React.createElement('button', {
        type: 'button',
        'data-opencode-toggle': '',
        disabled: !sessionId || loading || busy !== null,
        'aria-pressed': enabled,
        'aria-label': tip,
        title: tip,
        onClick: toggle,
        onMouseDown: (event) => event.preventDefault(),
        style: mainStyle,
      },
      React.createElement('span', { 'aria-hidden': 'true', style: { width: '6px', height: '6px', borderRadius: '999px', background: 'currentColor', flex: 'none', opacity: status === 'off' ? 0.55 : 1 } }),
      React.createElement('span', null, hasError || status === 'error' ? 'OpenCode 重试' : 'OpenCode ' + (status === 'on' ? '开' : status === 'off' ? '关' : '…'))),
      React.createElement('button', {
        type: 'button',
        ref: triggerRef,
        'data-opencode-menu-trigger': '',
        disabled: caretDisabled,
        'aria-haspopup': 'dialog',
        'aria-expanded': menuOpen,
        'aria-controls': MENU_ID,
        'aria-label': '选择 OpenCode CLI 调用模型（当前：' + selectedLabel + '）',
        title: 'OpenCode CLI 调用模型：' + selectedLabel,
        onClick: toggleMenu,
        onMouseDown: (event) => event.preventDefault(),
        style: caretStyle,
      }, React.createElement('span', { 'aria-hidden': 'true', style: { fontSize: '10px', lineHeight: 1, transform: menuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 120ms ease' } }, '▾')),
      React.createElement('dialog', {
        ref: menuRef,
        id: MENU_ID,
        tabIndex: -1,
        'data-opencode-menu': '',
        'aria-label': 'OpenCode CLI 设置',
        onCancel: (event) => { event.preventDefault(); setMenuOpen(false) },
        onScroll: (event) => {
          const top = event && event.currentTarget ? Number(event.currentTarget.scrollTop) || 0 : 0
          saveUi({ scrollTop: top })
        },
        style: Object.assign({
          margin: 0,
          padding: '13px 14px 12px',
          boxSizing: 'border-box',
          overflowY: 'auto',
          border: '1px solid ' + COLORS.border,
          borderRadius: '14px',
          background: COLORS.overlay,
          color: COLORS.primary,
          boxShadow: '0 14px 40px rgba(0,0,0,0.28)',
          fontFamily: 'inherit',
          textAlign: 'left',
        }, menuStyle),
      }, ...dialogChildren))
    }

    return {
      // 只静态注入稳定的基础服务。关联命令服务的名称在 0.3 与 0.4 之间发生过
      // 变化，因此改为每次调用时解析，而不固定进静态 inject 元数据。
      inject: ['slots', 'remote'],
      apply(ctx) {
        const getCommands = () => resolveRemoteCommands(ctx)
        ctx.slots.inject(SLOT, () => ctx.slots.register(
          { name: SLOT, id: 'opencode-cli', order: 80 },
          (props) => React.createElement(OpenCodeControl, Object.assign({}, props, { getCommands }))
        ))
      },
    }
  },
})
