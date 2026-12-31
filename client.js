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
      force: 'var(--dsw-alias-state-error-primary, #dc2626)',
    }

    const JOBS_CONTENT_SLOT = 'conversation.session.panel.activity.item.content'
    const JOBS_CONTENT_KEY = 'background-jobs'
    const TOKEN_RETRY_DELAYS = [200, 600, 1200, 2000]
    const TOKEN_CATEGORIES = [
      { key: 'input', label: '输入', color: '#3b82f6' },
      { key: 'output', label: '输出', color: '#22c55e' },
      { key: 'reasoning', label: '推理', color: '#a855f7' },
      { key: 'cacheRead', label: '缓存读', color: '#14b8a6' },
      { key: 'cacheWrite', label: '缓存写', color: '#f59e0b' },
    ]
    const TOKEN_RING_SIZE = 104
    const TOKEN_RING_CENTER = TOKEN_RING_SIZE / 2
    const TOKEN_RING_RADIUS = 38
    const TOKEN_RING_STROKE = 18
    const TOKEN_RING_CIRCUMFERENCE = 2 * Math.PI * TOKEN_RING_RADIUS
    const TOKEN_RING_GAP = 1.8
    const TOKEN_RING_ANIMATION_MS = 680
    const TOKEN_RING_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

    function nonNegativeNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
    }

    function tokenTotalOf(tokens) {
      if (!tokens || typeof tokens !== 'object') return 0
      return TOKEN_CATEGORIES.reduce((sum, category) => sum + nonNegativeNumber(tokens[category.key]), 0)
    }

    function formatCompactTokens(value) {
      const count = Math.max(0, Number.isFinite(value) ? value : 0)
      if (count < 1000) return String(Math.round(count))
      if (count < 1000000) return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
      if (count < 1000000000) return (count / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
      return (count / 1000000000).toFixed(1).replace(/\.0$/, '') + 'B'
    }

    function formatFullTokens(value) {
      const count = Math.max(0, Math.round(Number.isFinite(value) ? value : 0))
      try { return count.toLocaleString() } catch (_) { return String(count) }
    }

    function stripAnsi(input) {
      if (typeof input !== 'string') return ''
      return input
        .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\u001b[@-_]/g, '')
    }

    function decodeJobTokens(jobs) {
      const result = {}
      if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return result
      for (const jobId of Object.keys(jobs)) {
        const pair = jobs[jobId]
        if (!jobId || !Array.isArray(pair) || pair.length < 5) continue
        const values = pair.slice(0, 5).map((value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null))
        if (values.some((value) => value === null)) continue
        const sum = values.reduce((total, value) => total + value, 0)
        const total = typeof pair[5] === 'number' && Number.isFinite(pair[5]) && pair[5] >= 0 ? pair[5] : sum
        const steps = typeof pair[6] === 'number' && Number.isFinite(pair[6]) && pair[6] >= 0 ? Math.floor(pair[6]) : 0
        result[jobId] = {
          input: values[0],
          output: values[1],
          reasoning: values[2],
          cacheRead: values[3],
          cacheWrite: values[4],
          total,
          steps,
        }
      }
      return result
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
      const enabled = payload.e === 1
      return {
        enabled,
        forceDelegate: enabled && payload.f === 1,
        multiModel: enabled && payload.r === 1,
        model: selectedModel,
        models,
        visible,
        discovery,
        jobTokens: decodeJobTokens(payload.ju),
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

    function jobsSnapshotOf(getJobsSnapshot) {
      if (typeof getJobsSnapshot !== 'function') return null
      try {
        const snapshot = getJobsSnapshot()
        return snapshot && typeof snapshot === 'object' ? snapshot : null
      } catch (_) {
        return null
      }
    }

    function findJobInSnapshot(snapshot, sessionId, itemId) {
      if (!snapshot || !snapshot.rows || typeof snapshot.rows !== 'object') return null
      const rows = snapshot.rows[sessionId] || snapshot.rows[String(sessionId)]
      if (!Array.isArray(rows)) return null
      const id = String(itemId)
      return rows.find((job) => job && String(job.id) === id) || null
    }

    function observedViewOf(snapshot, itemId) {
      if (!snapshot || !snapshot.observed || typeof snapshot.observed !== 'object') return null
      const view = snapshot.observed[itemId] !== undefined ? snapshot.observed[itemId] : snapshot.observed[String(itemId)]
      return view && typeof view === 'object' ? view : null
    }

    function jobIsLive(job) {
      return Boolean(job && (job.status === 'running' || job.status === 'stopping'))
    }

    function jobIsObservable(job) {
      if (!job) return false
      if (jobIsLive(job)) return true
      return Boolean(job.output && Number(job.output.total) > 0)
    }

    const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

    function readReducedMotion() {
      try {
        return typeof window !== 'undefined'
          && typeof window.matchMedia === 'function'
          && window.matchMedia(REDUCED_MOTION_QUERY).matches === true
      } catch (_) {
        return false
      }
    }

    // 订阅系统减少动态效果偏好：页面打开期间切换设置也会立即更新已挂载组件。
    function useReducedMotion() {
      const [reducedMotion, setReducedMotion] = React.useState(readReducedMotion)
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
        let media
        try {
          media = window.matchMedia(REDUCED_MOTION_QUERY)
        } catch (_) {
          return undefined
        }
        if (!media) return undefined
        const update = () => setReducedMotion(media.matches === true)
        update()
        if (typeof media.addEventListener === 'function') {
          media.addEventListener('change', update)
          return () => {
            try { media.removeEventListener('change', update) } catch (_) { /* ignore unsubscribe failure */ }
          }
        }
        if (typeof media.addListener === 'function') {
          media.addListener(update)
          return () => {
            try { media.removeListener(update) } catch (_) { /* ignore unsubscribe failure */ }
          }
        }
        return undefined
      }, [])
      return reducedMotion
    }

    function JobContentCard(props) {
      const sessionId = props.sessionId
      const itemId = props.itemId
      const callbacksRef = React.useRef({
        getJobsSnapshot: props.getJobsSnapshot,
        subscribeJobs: props.subscribeJobs,
        observeJob: props.observeJob,
        readJobTokens: props.readJobTokens,
      })
      callbacksRef.current = {
        getJobsSnapshot: props.getJobsSnapshot,
        subscribeJobs: props.subscribeJobs,
        observeJob: props.observeJob,
        readJobTokens: props.readJobTokens,
      }

      const [snapshot, setSnapshot] = React.useState(() => jobsSnapshotOf(callbacksRef.current.getJobsSnapshot))
      const [tokensState, setTokensState] = React.useState(null)
      const [copied, setCopied] = React.useState(false)
      const [grown, setGrown] = React.useState(false)
      const reducedMotion = useReducedMotion()
      const grownKeyRef = React.useRef('')
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        let active = true
        const refresh = () => {
          if (!active) return
          setSnapshot(jobsSnapshotOf(callbacksRef.current.getJobsSnapshot))
        }
        refresh()
        let unsubscribe
        const subscribe = callbacksRef.current.subscribeJobs
        if (typeof subscribe === 'function') {
          try { unsubscribe = subscribe(refresh) } catch (_) { unsubscribe = undefined }
        }
        return () => {
          active = false
          if (typeof unsubscribe === 'function') {
            try { unsubscribe() } catch (_) { /* ignore unsubscribe failure */ }
          }
          if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current)
            copyTimerRef.current = null
          }
        }
      }, [])

      const job = findJobInSnapshot(snapshot, sessionId, itemId)
      const view = observedViewOf(snapshot, itemId)
      const observableJobId = job && jobIsObservable(job) ? job.id : undefined

      React.useEffect(() => {
        if (observableJobId === undefined) return undefined
        const observe = callbacksRef.current.observeJob
        if (typeof observe !== 'function') return undefined
        let stop
        try { stop = observe(sessionId, observableJobId) } catch (_) { stop = undefined }
        return () => {
          try {
            if (typeof stop === 'function') stop()
            else if (stop && typeof stop.dispose === 'function') stop.dispose()
          } catch (_) { /* ignore observation cleanup failure */ }
        }
      }, [sessionId, observableJobId])

      const isOpenCode = Boolean(job && job.kind === 'opencode')
      const jobStatus = job ? job.status : null
      const jobProgress = job && typeof job.progress === 'string' ? job.progress : null
      const tokenKey = sessionId !== undefined && itemId !== undefined ? String(sessionId) + ':' + String(itemId) : ''

      React.useEffect(() => {
        if (!isOpenCode || !tokenKey) {
          setTokensState((previous) => (previous === null ? previous : null))
          return undefined
        }
        let cancelled = false
        let timers = []
        const clearTimers = () => {
          for (const timer of timers) clearTimeout(timer)
          timers = []
        }
        const finish = (usage) => {
          if (cancelled) return
          clearTimers()
          setTokensState({ key: tokenKey, usage })
        }
        const attempt = () => {
          if (cancelled) return
          const read = callbacksRef.current.readJobTokens
          if (typeof read !== 'function') return
          let pending
          try { pending = read(sessionId) } catch (_) { pending = undefined }
          Promise.resolve(pending).then((map) => {
            if (cancelled) return
            if (!map || typeof map !== 'object') return
            const entry = map[itemId] !== undefined ? map[itemId] : map[String(itemId)]
            if (entry && typeof entry === 'object') finish(entry)
          }, () => { /* keep terminal output visible while retrying token data */ })
        }
        attempt()
        for (const delay of TOKEN_RETRY_DELAYS) {
          timers.push(setTimeout(attempt, delay))
        }
        return () => {
          cancelled = true
          clearTimers()
        }
      }, [sessionId, itemId, tokenKey, isOpenCode, jobStatus, jobProgress])

      const usage = isOpenCode && tokensState && tokensState.key === tokenKey ? tokensState.usage : null
      const total = tokenTotalOf(usage)
      const hasTokenData = Boolean(usage) && total > 0
      const ringRevealed = hasTokenData && (reducedMotion || (grown && grownKeyRef.current === tokenKey))

      React.useEffect(() => {
        if (!hasTokenData) {
          grownKeyRef.current = ''
          setGrown(false)
          return undefined
        }
        if (reducedMotion) {
          grownKeyRef.current = tokenKey
          setGrown(true)
          return undefined
        }
        if (grownKeyRef.current === tokenKey) return undefined
        setGrown(false)
        let cancelled = false
        let frameId
        let timer
        const grow = () => {
          if (cancelled) return
          grownKeyRef.current = tokenKey
          setGrown(true)
        }
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          frameId = window.requestAnimationFrame(grow)
        } else if (typeof requestAnimationFrame === 'function') {
          frameId = requestAnimationFrame(grow)
        } else {
          timer = setTimeout(grow, 16)
        }
        return () => {
          cancelled = true
          if (frameId !== undefined) {
            try {
              if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frameId)
              else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameId)
            } catch (_) { /* ignore animation cancellation failure */ }
          }
          if (timer !== undefined) clearTimeout(timer)
        }
      }, [hasTokenData, tokenKey, reducedMotion])

      if (!snapshot || !job) return null

      const copyLabel = () => {
        const label = typeof job.label === 'string' ? job.label : ''
        if (!label) return
        const clipboard = (typeof window !== 'undefined' && window.navigator && window.navigator.clipboard)
          || (typeof navigator !== 'undefined' && navigator && navigator.clipboard)
          || null
        if (!clipboard || typeof clipboard.writeText !== 'function') return
        let pending
        try { pending = clipboard.writeText(label) } catch (_) { pending = undefined }
        Promise.resolve(pending).then(() => {
          setCopied(true)
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null
            setCopied(false)
          }, 1500)
        }, () => { /* clipboard write failed */ })
      }

      const text = stripAnsi(view && typeof view.text === 'string' ? view.text : '')
      const gapBefore = Boolean(view && view.gapBefore)
      const streamError = view && view.error !== undefined && view.error !== null ? String(view.error) : null
      const noticeBase = {
        padding: '6px 10px',
        fontSize: '11.5px',
        lineHeight: '16px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        color: 'var(--dsw-alias-label-secondary, #9ca3af)',
      }
      const gapNotice = gapBefore
        ? React.createElement('div', {
            key: 'gap',
            role: 'status',
            'data-opencode-job-gap': '',
            style: noticeBase,
          }, '输出流存在缺口，以下为已保留的输出。')
        : null
      const errorNotice = streamError !== null
        ? React.createElement('div', {
            key: 'error',
            role: 'alert',
            'data-opencode-job-error': '',
            style: Object.assign({}, noticeBase, { color: 'var(--dsw-alias-state-error-primary, #dc2626)' }),
          }, '输出流错误：' + streamError)
        : null

      const header = React.createElement('div', {
        key: 'header',
        style: { display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '9px 10px' },
      },
        React.createElement('div', {
          'data-opencode-job-command': '',
          style: {
            flex: '1',
            minWidth: 0,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            fontSize: '12px',
            lineHeight: '18px',
            color: 'var(--dsw-alias-label-secondary, #9ca3af)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          },
        },
          React.createElement('span', {
            style: { color: 'var(--dsw-alias-label-tertiary, #6b7280)', marginRight: '4px', userSelect: 'none' },
          }, '$'),
          React.createElement('span', {
            'data-opencode-job-label': '',
            style: { color: 'var(--dsw-alias-label-primary, #e5e7eb)', fontWeight: 500 },
          }, typeof job.label === 'string' ? job.label : '')
        ),
        React.createElement('button', {
          type: 'button',
          'data-opencode-job-copy': '',
          onClick: copyLabel,
          title: copied ? '已复制' : '复制',
          'aria-label': copied ? '已复制' : '复制',
          style: {
            flex: 'none',
            padding: '2px 7px',
            borderRadius: '6px',
            border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
            background: 'transparent',
            color: copied ? 'var(--dsw-alias-state-success-primary, #22c55e)' : 'var(--dsw-alias-label-secondary, #9ca3af)',
            font: 'inherit',
            fontSize: '11px',
            lineHeight: '16px',
            cursor: 'pointer',
          },
        }, copied ? '已复制' : '复制')
      )

      const outputContent = text.length > 0
        ? React.createElement('pre', {
            'data-opencode-job-output': '',
            style: {
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: '12.5px',
              lineHeight: '1.5',
              color: 'var(--dsw-alias-label-primary, #e5e7eb)',
            },
          }, text)
        : React.createElement('div', {
            'data-opencode-job-empty': '',
            style: { color: 'var(--dsw-alias-label-tertiary, #6b7280)', fontSize: '12px', fontStyle: 'italic' },
          }, '（无输出）')

      const leftColumn = React.createElement('div', {
        key: 'terminal',
        'data-opencode-job-terminal': '',
        style: { flex: '1', minWidth: 0, display: 'flex', flexDirection: 'column' },
      },
        gapNotice,
        errorNotice,
        header,
        React.createElement('div', {
          key: 'divider',
          style: { height: '1px', background: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.22))' },
        }),
        React.createElement('div', {
          key: 'output',
          'data-opencode-job-output-area': '',
          style: { padding: '9px 10px 10px', overflowY: 'auto', maxHeight: '288px', boxSizing: 'border-box' },
        }, outputContent)
      )

      let chartColumn = null
      if (isOpenCode) {
        if (hasTokenData) {
          const values = TOKEN_CATEGORIES.map((category) => ({
            ...category,
            value: nonNegativeNumber(usage[category.key]),
          }))
          const activeCount = values.filter((category) => category.value > 0).length
          const gap = activeCount > 1 ? TOKEN_RING_GAP : 0
          let offset = 0
          const segments = values.map((category) => {
            const rawLength = total > 0 ? (category.value / total) * TOKEN_RING_CIRCUMFERENCE : 0
            const arcLength = category.value > 0 && ringRevealed ? Math.max(0.01, rawLength - gap) : 0
            const dashOffset = -offset
            offset += rawLength
            const visible = ringRevealed && category.value > 0
            return React.createElement('circle', {
              key: category.key,
              cx: TOKEN_RING_CENTER,
              cy: TOKEN_RING_CENTER,
              r: TOKEN_RING_RADIUS,
              fill: 'none',
              stroke: category.color,
              strokeWidth: TOKEN_RING_STROKE,
              strokeLinecap: 'butt',
              'data-token-segment': category.key,
              'data-token-segment-category': category.key,
              'data-token-category': category.key,
              style: {
                strokeDasharray: `${arcLength} ${TOKEN_RING_CIRCUMFERENCE - arcLength}`,
                strokeDashoffset: dashOffset,
                opacity: visible ? 1 : 0,
                transition: reducedMotion ? 'none' : `stroke-dasharray ${TOKEN_RING_ANIMATION_MS}ms ${TOKEN_RING_EASING}, stroke-dashoffset ${TOKEN_RING_ANIMATION_MS}ms ${TOKEN_RING_EASING}, opacity 260ms ease`,
              },
            })
          })
          const ring = React.createElement('svg', {
            'data-token-ring': '',
            viewBox: `0 0 ${TOKEN_RING_SIZE} ${TOKEN_RING_SIZE}`,
            width: TOKEN_RING_SIZE,
            height: TOKEN_RING_SIZE,
            'aria-hidden': 'true',
            style: {
              display: 'block',
              width: TOKEN_RING_SIZE + 'px',
              height: TOKEN_RING_SIZE + 'px',
              overflow: 'visible',
            },
          },
            React.createElement('circle', {
              key: 'track',
              cx: TOKEN_RING_CENTER,
              cy: TOKEN_RING_CENTER,
              r: TOKEN_RING_RADIUS,
              fill: 'none',
              stroke: 'var(--dsw-alias-border-l1, rgba(255,255,255,0.14))',
              strokeWidth: TOKEN_RING_STROKE,
              'data-token-track': '',
            }),
            React.createElement('g', {
              key: 'segments',
              transform: `rotate(-90 ${TOKEN_RING_CENTER} ${TOKEN_RING_CENTER})`,
            }, ...segments)
          )
          const ringChart = React.createElement('div', {
            'data-token-chart': '',
            'data-token-grown': ringRevealed ? 'true' : 'false',
            role: 'img',
            'aria-label': 'Token 构成：' + TOKEN_CATEGORIES.map((category) => (
              category.label + ' ' + formatFullTokens(nonNegativeNumber(usage[category.key]))
            )).join('，') + '；总 Token ' + formatFullTokens(total),
            style: {
              width: TOKEN_RING_SIZE + 'px',
              height: TOKEN_RING_SIZE + 'px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flex: 'none',
            },
          }, ring)
          const legend = React.createElement('div', {
            'data-token-legend-list': '',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
              width: '100%',
              boxSizing: 'border-box',
              marginTop: 0,
              paddingTop: 0,
            },
          }, ...TOKEN_CATEGORIES.map((category) => React.createElement('div', {
            key: category.key,
            'data-token-legend': category.key,
            'data-token-legend-category': category.key,
            'data-token-category': category.key,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
              fontSize: '10.5px',
              lineHeight: '14px',
              color: 'var(--dsw-alias-label-secondary, #9ca3af)',
            },
          },
            React.createElement('span', {
              'aria-hidden': 'true',
              style: { width: '7px', height: '7px', borderRadius: '2px', background: category.color, flex: 'none' },
            }),
            React.createElement('span', { style: { flex: '1', minWidth: 0 } }, category.label),
            React.createElement('span', {
              'data-token-legend-value': category.key,
              style: { fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-primary, #e5e7eb)' },
            }, formatCompactTokens(nonNegativeNumber(usage[category.key])))
          )))
          const totalLine = React.createElement('div', {
            'data-token-total': String(total),
            style: {
              marginTop: 0,
              marginBottom: '4px',
              textAlign: 'left',
              fontSize: '10.5px',
              lineHeight: '14px',
              fontWeight: 600,
              color: 'var(--dsw-alias-label-primary, #e5e7eb)',
              whiteSpace: 'nowrap',
            },
          }, '总 Token ' + formatFullTokens(total))
          const details = React.createElement('div', {
            key: 'details',
            'data-opencode-token-details': '',
            style: {
              flex: '1 1 112px',
              minWidth: 0,
            },
          }, totalLine, legend)
          chartColumn = React.createElement('div', {
            key: 'tokens',
            'data-opencode-token-column': '',
            'data-opencode-token-state': 'ready',
            style: {
              flex: 'none',
              width: '100%',
              boxSizing: 'border-box',
              borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
              padding: '10px 10px 9px',
              display: 'flex',
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '10px',
            },
          },
            ringChart,
            details
          )
        } else {
          chartColumn = React.createElement('div', {
            key: 'tokens',
            'data-opencode-token-column': '',
            'data-opencode-token-state': 'empty',
            style: {
              flex: 'none',
              width: '100%',
              boxSizing: 'border-box',
              borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
              padding: '12px 10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            },
          }, React.createElement('div', {
            'data-opencode-token-placeholder': '',
            'data-token-placeholder': '',
            style: {
              textAlign: 'center',
              fontSize: '11px',
              lineHeight: '16px',
              color: 'var(--dsw-alias-label-tertiary, #6b7280)',
            },
          }, '暂无 Token 明细'))
        }
      }

      return React.createElement('div', {
        'data-job-output-panel': itemId,
        'data-opencode-job-panel': '',
        style: {
          margin: '0 6px 6px',
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'stretch',
          minWidth: 0,
          borderRadius: 'var(--dsw-radius-lg, 10px)',
          overflow: 'hidden',
          border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25))',
          background: 'var(--dsw-alias-markdown-code-block, #1e1e1e)',
          color: 'var(--dsw-alias-label-primary, #e5e7eb)',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
      }, leftColumn, chartColumn)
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
      const [forceDelegate, setForceDelegate] = React.useState(false)
      const [multiModel, setMultiModel] = React.useState(false)
      const [confirmMultiModel, setConfirmMultiModel] = React.useState(false)
      const [discovery, setDiscovery] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [menuOpen, setMenuOpenState] = React.useState(initialUiRef.current.menuOpen)
      const [settingsOpen, setSettingsOpenState] = React.useState(initialUiRef.current.settingsOpen)
      const [menuStyle, setMenuStyleState] = React.useState(initialUiRef.current.menuStyle)
      const reducedMotion = useReducedMotion()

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
        setForceDelegate(payload.forceDelegate === true)
        setMultiModel(payload.multiModel === true)
        setConfirmMultiModel(false)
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
          setForceDelegate(false)
          setMultiModel(false)
          setConfirmMultiModel(false)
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
        const onEscape = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setMenuOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onEscape, true)
        window.addEventListener('resize', closeOnViewportChange)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onEscape, true)
          window.removeEventListener('resize', closeOnViewportChange)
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
            if (!next) {
              setForceDelegate(false)
              setMultiModel(false)
              setConfirmMultiModel(false)
            }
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

      const toggleForceDelegate = React.useCallback(() => {
        if (!sessionId || busy || status !== 'on') return
        if (error !== null) { load(); return }
        const next = !forceDelegate
        const epoch = epochRef.current
        setBusy('force')
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode force ' + (next ? 'on' : 'off'))
            if (epochRef.current !== epoch) return
            setForceDelegate(next)
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              if (epochRef.current === epoch) setError('已切换强制委派，但刷新状态失败：' + errorMessage(refreshError))
            }
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, forceDelegate, load, applyPayload])

      const toggleMultiModel = React.useCallback(() => {
        if (!sessionId || busy || status !== 'on') return
        if (error !== null) { load(); return }
        if (!multiModel) {
          if (visible.length === 0) {
            setError('当前没有显示任何模型。请先在“显示设置”勾选至少一个可用模型，再开启多模型路由。')
            return
          }
          setConfirmMultiModel(true)
          return
        }
        const epoch = epochRef.current
        setBusy('route')
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode route off')
            if (epochRef.current !== epoch) return
            setMultiModel(false)
            setConfirmMultiModel(false)
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              if (epochRef.current === epoch) setError('已关闭多模型路由，但刷新状态失败：' + errorMessage(refreshError))
            }
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, multiModel, visible, load, applyPayload])

      const confirmMultiModelOn = React.useCallback(() => {
        if (!sessionId || busy || status !== 'on') return
        if (error !== null) { load(); return }
        const epoch = epochRef.current
        setBusy('route')
        setError(null)
        ;(async () => {
          try {
            await runCommand(requireCommands(getCommands), sessionId, '/opencode route on')
            if (epochRef.current !== epoch) return
            setMultiModel(true)
            setConfirmMultiModel(false)
            try {
              const fresh = await readState(requireCommands(getCommands), sessionId)
              if (epochRef.current === epoch) applyPayload(fresh)
            } catch (refreshError) {
              if (epochRef.current === epoch) setError('已开启多模型路由，但刷新状态失败：' + errorMessage(refreshError))
            }
          } catch (failure) {
            if (epochRef.current === epoch) setError(errorMessage(failure))
          } finally {
            if (epochRef.current === epoch) setBusy(null)
          }
        })()
      }, [getCommands, sessionId, busy, status, error, load, applyPayload])

      const cancelMultiModel = React.useCallback(() => setConfirmMultiModel(false), [])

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
      const allowedCount = multiModel ? visible.length : (model ? 1 : 0)
      const scopeLabel = multiModel
        ? '多模型路由 · ' + allowedCount + ' 个模型'
        : '仅使用 ' + (model ? selectedLabel : '当前模型')
      let label = 'OpenCode …'
      if (hasError || status === 'error') label = 'OpenCode 重试'
      else if (status === 'on') label = 'OpenCode 开'
      else if (status === 'off') label = 'OpenCode 关'

      let tip
      if (status === 'loading') tip = '正在读取当前会话的 OpenCode 开关与 CLI 调用模型…'
      else if (hasError || status === 'error') tip = (status === 'error' ? '读取 OpenCode 状态失败：' : 'OpenCode 操作失败：') + (error || '未知错误') + '。点击重试。'
      else if (status === 'on') tip = 'OpenCode 已开启（仅当前会话）· CLI 模型：' + selectedLabel + ' · ' + scopeLabel + (forceDelegate ? ' · 强制委派已开启' : '') + '。点击关闭主模型的 CLI 调用；点右侧箭头选择调用模型或设置强制委派。'
      else tip = 'OpenCode 已关闭（仅当前会话）· 已选 CLI 模型：' + selectedLabel + ' · ' + scopeLabel + '。点击允许主模型调用 CLI；点右侧箭头选择调用模型。'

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
            React.createElement('span', { style: { fontSize: '10px', lineHeight: '16px', padding: '0 5px', borderRadius: '999px', border: '1px solid ' + COLORS.border, color: COLORS.secondary } }, '外部'),
            enabled && forceDelegate
              ? React.createElement('span', { 'data-opencode-force-badge': '', style: { fontSize: '10px', lineHeight: '16px', padding: '0 5px', borderRadius: '999px', border: '1px solid color-mix(in srgb, ' + COLORS.force + ' 45%, transparent)', background: 'color-mix(in srgb, ' + COLORS.force + ' 10%, transparent)', color: COLORS.force, fontWeight: 600 } }, '强制委派')
              : null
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
      const footer = React.createElement('div', { key: 'footer', style: { marginTop: '12px', paddingTop: '9px', borderTop: '1px solid ' + COLORS.subtle, fontSize: '11px', lineHeight: '16px', color: COLORS.secondary } }, '默认仅使用当前 CLI 模型；开启“允许主模型在指定模型中选择”后，主模型才可在显示设置勾选的模型中按任务选择。只切换 OpenCode CLI 的调用模型与委派模式，不改变当前 DSH 主模型。强制委派开启时，用户提出 2 个及以上可同步步骤，模型必须立即开始委派。同一 lane 会复用持久会话，达到上下文预算后自动交接。')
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
          React.createElement('div', null, '模型列表刷新失败，继续使用已配置的 ' + models.length + ' 个模型；强制委派仍可正常使用。' + (discovery.error ? '（' + discovery.error + '）' : '')),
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

      const forceSection = enabled
        ? React.createElement('button', {
            key: 'force',
            type: 'button',
            role: 'switch',
            'aria-checked': forceDelegate,
            'data-opencode-force-delegate': '',
            disabled: loading || busy !== null,
            title: forceDelegate
              ? '点击关闭强制委派；关闭后恢复按条件委派'
              : '开启后，用户提出 2 个及以上可同步步骤时，模型必须立即开始委派',
            onClick: toggleForceDelegate,
            onMouseDown: (event) => event.preventDefault(),
            style: {
              display: 'flex', alignItems: 'center', gap: '9px', width: '100%',
              boxSizing: 'border-box', marginBottom: '9px', padding: '8px 9px',
              borderRadius: '9px',
              border: '1px solid ' + (forceDelegate ? 'color-mix(in srgb, ' + COLORS.brand + ' 42%, transparent)' : COLORS.border),
              background: forceDelegate ? 'color-mix(in srgb, ' + COLORS.brand + ' 8%, transparent)' : COLORS.surface,
              color: COLORS.primary, textAlign: 'left', font: 'inherit',
              cursor: loading || busy !== null ? 'default' : 'pointer',
              opacity: busy === 'force' ? 0.6 : 1,
            },
          },
          React.createElement('span', {
            'aria-hidden': 'true',
            'data-opencode-force-box': '',
            style: {
              width: '16px', height: '16px', flex: 'none', boxSizing: 'border-box',
              borderRadius: '5px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              border: '1.5px solid ' + (forceDelegate ? '#2563eb' : COLORS.border),
              background: forceDelegate ? '#2563eb' : 'transparent',
              color: '#ffffff',
            },
          }, forceDelegate
            ? React.createElement('svg', {
                'data-opencode-force-checkmark': '',
                'aria-hidden': 'true',
                width: '11', height: '11', viewBox: '0 0 12 12',
                style: { display: 'block', flex: 'none' },
              }, React.createElement('path', {
                d: 'M2.2 6.2 L4.8 8.8 L9.8 3.2',
                fill: 'none', stroke: '#ffffff', strokeWidth: '1.9',
                strokeLinecap: 'round', strokeLinejoin: 'round',
              }))
            : null),
          React.createElement('span', { style: { minWidth: 0, flex: '1', display: 'flex', flexDirection: 'column', gap: '2px' } },
            React.createElement('span', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
              React.createElement('span', { 'data-opencode-force-label': '', style: { fontSize: '12.5px', lineHeight: '17px', fontWeight: 600, color: COLORS.force } }, '强制委派'),
              React.createElement('span', { 'data-opencode-force-status': '', style: { flex: 'none', fontSize: '10.5px', lineHeight: '15px', fontWeight: 600, color: forceDelegate ? COLORS.brand : COLORS.secondary } }, forceDelegate ? '已开启' : '未开启')
            ),
            React.createElement('span', { style: { fontSize: '11px', lineHeight: '15.5px', color: COLORS.secondary } }, '用户提出 2 个及以上可同步步骤时，模型必须立即开始委派。')
          )
        )
        : null

      const multiModelSection = enabled
        ? React.createElement('div', { key: 'multi-model', style: { marginBottom: '9px' } },
            React.createElement('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': multiModel,
              'data-opencode-multi-model': '',
              disabled: loading || busy !== null,
              title: multiModel
                ? '点击关闭多模型路由；关闭后仅使用当前 CLI 模型'
                : '开启后允许主模型在显示设置勾选的模型中按任务选择；开启前会列出实际允许集合供确认',
              onClick: toggleMultiModel,
              onMouseDown: (event) => event.preventDefault(),
              style: {
                display: 'flex', alignItems: 'center', gap: '9px', width: '100%',
                boxSizing: 'border-box', padding: '8px 9px',
                borderRadius: '9px',
                border: '1px solid ' + (multiModel ? 'color-mix(in srgb, ' + COLORS.brand + ' 42%, transparent)' : COLORS.border),
                background: multiModel ? 'color-mix(in srgb, ' + COLORS.brand + ' 8%, transparent)' : COLORS.surface,
                color: COLORS.primary, textAlign: 'left', font: 'inherit',
                cursor: loading || busy !== null ? 'default' : 'pointer',
                opacity: busy === 'route' ? 0.6 : 1,
              },
            },
            React.createElement('span', {
              'aria-hidden': 'true',
              'data-opencode-multi-model-box': '',
              style: {
                width: '16px', height: '16px', flex: 'none', boxSizing: 'border-box',
                borderRadius: '5px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                border: '1.5px solid ' + (multiModel ? '#2563eb' : COLORS.border),
                background: multiModel ? '#2563eb' : 'transparent',
                color: '#ffffff',
              },
            }, multiModel
              ? React.createElement('svg', {
                  'data-opencode-multi-model-checkmark': '',
                  'aria-hidden': 'true',
                  width: '11', height: '11', viewBox: '0 0 12 12',
                  style: { display: 'block', flex: 'none' },
                }, React.createElement('path', {
                  d: 'M2.2 6.2 L4.8 8.8 L9.8 3.2',
                  fill: 'none', stroke: '#ffffff', strokeWidth: '1.9',
                  strokeLinecap: 'round', strokeLinejoin: 'round',
                }))
              : null),
            React.createElement('span', { style: { minWidth: 0, flex: '1', display: 'flex', flexDirection: 'column', gap: '2px' } },
              React.createElement('span', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
                React.createElement('span', { 'data-opencode-multi-model-label': '', style: { fontSize: '12.5px', lineHeight: '17px', fontWeight: 600, color: COLORS.primary } }, '允许主模型在指定模型中选择'),
                React.createElement('span', { 'data-opencode-multi-model-status': '', style: { flex: 'none', fontSize: '10.5px', lineHeight: '15px', fontWeight: 600, color: multiModel ? COLORS.brand : COLORS.secondary } }, multiModel ? '已开启' : '未开启')
              ),
              React.createElement('span', { style: { fontSize: '11px', lineHeight: '15.5px', color: COLORS.secondary } }, '默认关闭：仅使用当前模型。开启后可指定多个允许模型，由主模型按任务选择。')
            )
          ),
          confirmMultiModel
            ? React.createElement('div', {
                key: 'multi-model-confirm',
                role: 'alertdialog',
                'data-opencode-multi-model-confirm': '',
                style: { marginTop: '7px', padding: '8px 9px', borderRadius: '9px', border: '1px solid color-mix(in srgb, ' + COLORS.brand + ' 35%, transparent)', background: 'color-mix(in srgb, ' + COLORS.brand + ' 6%, transparent)', fontSize: '11.5px', lineHeight: '17px', color: COLORS.primary },
              },
              React.createElement('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '确认开启多模型路由？'),
              React.createElement('div', { 'data-opencode-multi-model-confirm-list': '', style: { color: COLORS.secondary, marginBottom: '7px' } },
                '实际允许的模型（' + visible.length + ' 个）：' + (visible.map(id => {
                  const option = models.find(item => item.id === id)
                  return (option ? option.label : id) + ' <' + id + '>'
                }).join('；') || '（无）') + '。主模型只能在这些模型中选择；当前模型必须保留在允许集合中。'
              ),
              React.createElement('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                React.createElement('button', Object.assign({}, smallButton, {
                  key: 'confirm',
                  'data-opencode-multi-model-confirm-on': '',
                  disabled: busy !== null || visible.length === 0,
                  onClick: confirmMultiModelOn,
                  style: Object.assign({}, smallButton.style, { cursor: busy !== null || visible.length === 0 ? 'default' : 'pointer', fontWeight: 600 }),
                }), busy === 'route' ? '正在开启…' : '确认开启（' + visible.length + ' 个模型）'),
                React.createElement('button', Object.assign({}, smallButton, {
                  key: 'cancel',
                  'data-opencode-multi-model-confirm-cancel': '',
                  disabled: busy !== null,
                  onClick: cancelMultiModel,
                  style: Object.assign({}, smallButton.style, { cursor: busy !== null ? 'default' : 'pointer' }),
                }), '取消')
              )
            )
            : null
        )
        : null

      const pickerChildren = [
        discoveryNotice,
        forceSection,
        multiModelSection,
        React.createElement('div', { key: 'section-row', style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', marginBottom: '6px' } },
          React.createElement('div', { key: 'section', style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } },
            React.createElement('div', { style: { fontSize: '11px', lineHeight: '16px', fontWeight: 600, letterSpacing: '0.02em', color: COLORS.secondary } }, '当前 CLI 模型'),
            React.createElement('div', { 'data-opencode-model-scope': '', 'data-scope': multiModel ? 'multi' : 'locked', style: { fontSize: '10.5px', lineHeight: '15px', fontWeight: 600, color: multiModel ? COLORS.brand : COLORS.secondary } }, scopeLabel)
          ),
          React.createElement('button', Object.assign({}, smallButton, {
            key: 'settings',
            'data-opencode-settings': '',
            disabled: loading || busy !== null,
            onClick: openSettings,
            title: multiModel ? '选择多模型路由允许的模型集合' : '选择哪些 OpenCode 模型显示在调用菜单中（仅影响菜单显示）',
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
        React.createElement('div', { key: 'settings-help', 'data-opencode-settings-help': '', style: { marginBottom: '7px', fontSize: '11px', lineHeight: '16px', color: COLORS.secondary } },
          multiModel
            ? '多模型路由已开启：勾选的模型构成主模型可选的允许集合；当前调用模型必须保留在集合中，隐藏前请先切换到其它模型。返回上一层点击单选项可切换当前调用模型。'
            : '当前为仅使用当前模型（锁定）：勾选只影响调用菜单显示，不会扩大主模型可调用范围。返回上一层点击单选项即切换唯一允许的模型；如需让主模型在多个模型中选择，请先开启“允许主模型在指定模型中选择”。'
        ),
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
              ? (multiModel ? '多模型路由中当前调用模型必须保留在允许集合中；请先切换到其它模型再隐藏' : '当前调用模型会保留在菜单中')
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
        'data-force-delegate': forceDelegate ? 'on' : 'off',
        'data-multi-model': multiModel ? 'on' : 'off',
        'data-model': model || '',
        'data-model-scope': multiModel ? 'multi' : 'locked',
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
      }, React.createElement('span', { 'aria-hidden': 'true', 'data-opencode-menu-caret': '', style: { fontSize: '10px', lineHeight: 1, transform: menuOpen ? 'rotate(180deg)' : 'none', transition: reducedMotion ? 'none' : 'transform 120ms ease' } }, '▾')),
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

        const readJobTokens = async (sessionId) => {
          if (!sessionId) return {}
          try {
            const state = await readState(requireCommands(getCommands), sessionId)
            return state && state.jobTokens && typeof state.jobTokens === 'object' ? state.jobTokens : {}
          } catch (_) {
            return {}
          }
        }

        const registerJobsPanel = (scope, jobs) => {
          if (!jobs || !jobs.state) return
          const slots = (scope && scope.slots) || ctx.slots
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          slots.inject(JOBS_CONTENT_SLOT, () => slots.register({
            name: JOBS_CONTENT_SLOT,
            key: JOBS_CONTENT_KEY,
            priority: -1,
            inject: () => ({
              getJobsSnapshot: () => {
                try { return jobs.state.getSnapshot() } catch (_) { return undefined }
              },
              subscribeJobs: (listener) => {
                try {
                  if (typeof listener !== 'function' || typeof jobs.state.subscribe !== 'function') return () => {}
                  const unsubscribe = jobs.state.subscribe(listener)
                  return typeof unsubscribe === 'function' ? unsubscribe : () => {}
                } catch (_) {
                  return () => {}
                }
              },
              observeJob: (sessionId, id) => {
                try {
                  if (typeof jobs.observe !== 'function') return () => {}
                  const stop = jobs.observe(sessionId, id)
                  return typeof stop === 'function' ? stop : () => {}
                } catch (_) {
                  return () => {}
                }
              },
              readJobTokens,
            }),
          }, JobContentCard))
        }

        const resolveJobs = () => {
          try { return ctx.get?.('jobs') } catch (_) { return undefined }
        }
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['jobs'], (scope) => {
              const jobs = (scope && (scope.jobs || (typeof scope.get === 'function' ? scope.get('jobs') : undefined))) || resolveJobs()
              registerJobsPanel(scope || ctx, jobs)
            })
          } catch (_) { /* jobs service not available on this runtime */ }
        } else {
          registerJobsPanel(ctx, resolveJobs())
        }
      },
    }
  },
})
