import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const STATE_TAG = '@local/dsh-opencode-cli/state/v2.'

// 足够渲染本组件的最小 React Hooks 运行时：保留 hook 顺序、依赖比较、ref 与 effect 清理。
class HookRuntime {
  constructor(getRootElement) {
    this.getRootElement = getRootElement
    this.hooks = []
    this.cursor = 0
    this.pendingEffects = []
    this.alive = false
    this.scheduled = false
    this.needsRender = false
    this.tree = null
  }

  mount() {
    this.alive = true
    this.render()
  }

  unmount() {
    this.alive = false
    for (const hook of this.hooks) {
      if (hook && typeof hook.cleanup === 'function') {
        try { hook.cleanup() } catch (_) { /* 卸载清理失败不影响测试断言 */ }
        hook.cleanup = undefined
      }
    }
  }

  schedule() {
    if (!this.alive) return
    this.needsRender = true
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.alive || !this.needsRender) return
      this.needsRender = false
      this.render()
    })
  }

  render() {
    if (!this.alive) return
    this.cursor = 0
    this.pendingEffects = []
    this.tree = this.renderElement(this.getRootElement())
    for (const index of this.pendingEffects) {
      const hook = this.hooks[index]
      if (!hook) continue
      if (typeof hook.cleanup === 'function') {
        try { hook.cleanup() } catch (_) { /* 旧 effect 清理失败不阻塞新 effect */ }
      }
      const cleanup = hook.fn()
      hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  makeDom(node) {
    const rect = { top: 760, right: 900, bottom: 800, left: 800, width: 100, height: 40 }
    return {
      open: false,
      scrollTop: 0,
      focus() {},
      show() { this.open = true },
      close() { this.open = false },
      getBoundingClientRect() { return { ...rect } },
      contains(target) { return target === this },
    }
  }

  renderElement(node) {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) return node.map(child => this.renderElement(child))
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (typeof node.type === 'function') return this.renderElement(node.type(node.props))
    const ref = node.props && node.props.ref
    const dom = ref && typeof ref === 'object' && ref.current ? ref.current : this.makeDom(node)
    if (ref && typeof ref === 'object') ref.current = dom
    const children = Array.isArray(node.props.children) ? node.props.children.map(child => this.renderElement(child)) : []
    return { type: node.type, props: node.props, children, dom }
  }

  useState(initial) {
    const index = this.cursor++
    if (!(index in this.hooks)) this.hooks[index] = typeof initial === 'function' ? initial() : initial
    const setState = (value) => {
      const previous = this.hooks[index]
      const next = typeof value === 'function' ? value(previous) : value
      if (Object.is(previous, next)) return
      this.hooks[index] = next
      this.schedule()
    }
    return [this.hooks[index], setState]
  }

  useRef(initial) {
    const index = this.cursor++
    if (!(index in this.hooks)) this.hooks[index] = { current: initial }
    return this.hooks[index]
  }

  useCallback(fn, deps) {
    const index = this.cursor++
    const previous = this.hooks[index]
    if (!previous || !sameDeps(previous.deps, deps)) this.hooks[index] = { fn, deps }
    return this.hooks[index].fn
  }

  useEffect(fn, deps) {
    const index = this.cursor++
    const previous = this.hooks[index]
    if (!previous || !sameDeps(previous.deps, deps)) {
      this.hooks[index] = { fn, deps, cleanup: previous && previous.cleanup }
      this.pendingEffects.push(index)
    }
  }
}

function sameDeps(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((value, index) => Object.is(value, right[index]))
}

function createHarness() {
  let active = null
  const React = {
    createElement(type, props, ...children) {
      return { type, props: Object.assign({}, props || {}, { children: children.flat(Infinity) }) }
    },
    useState(initial) { return active.useState(initial) },
    useRef(initial) { return active.useRef(initial) },
    useCallback(fn, deps) { return active.useCallback(fn, deps) },
    useEffect(fn, deps) { return active.useEffect(fn, deps) },
  }

  let definition
  let plugin
  let nextFrameId = 1
  let rafRequestCount = 0
  const animationFrames = new Map()
  const reducedMotionListeners = new Set()
  const windowListeners = new Map()
  const documentListeners = new Map()
  const addListener = (store, type, listener) => {
    if (typeof listener !== 'function') return
    if (!store.has(type)) store.set(type, new Set())
    store.get(type).add(listener)
  }
  const removeListener = (store, type, listener) => {
    if (store.has(type)) store.get(type).delete(listener)
  }
  const reducedMotionMedia = {
    matches: false,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener(type, listener) {
      if (type === 'change' && typeof listener === 'function') reducedMotionListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'change') reducedMotionListeners.delete(listener)
    },
  }
  const windowObject = {
    __ModuleLoader__: { load(value) { definition = value } },
    innerWidth: 1280,
    innerHeight: 900,
    addEventListener(type, listener) { addListener(windowListeners, type, listener) },
    removeEventListener(type, listener) { removeListener(windowListeners, type, listener) },
    matchMedia(query) {
      if (query === '(prefers-reduced-motion: reduce)') return reducedMotionMedia
      return { matches: false, media: query, addEventListener() {}, removeEventListener() {} }
    },
    requestAnimationFrame(callback) {
      const id = nextFrameId++
      rafRequestCount += 1
      animationFrames.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) { animationFrames.delete(id) },
  }
  const documentObject = {
    addEventListener(type, listener) { addListener(documentListeners, type, listener) },
    removeEventListener(type, listener) { removeListener(documentListeners, type, listener) },
  }
  function loadModule() {
    definition = undefined
    // 用独立函数作用域加载客户端源码，并提供浏览器侧的最小全局对象。
    new Function('window', 'document', 'atob', 'TextDecoder', source)(windowObject, documentObject, atob, TextDecoder)
    plugin = definition.factory((name) => {
      if (name === 'react') return React
      throw new Error('unexpected require: ' + name)
    })
  }
  loadModule()

  function mount(commands, sessionId) {
    let registered
    const ctx = {
      remote: { commands },
      get() { return undefined },
      slots: {
        inject(slot, callback) { assert.equal(slot, 'conversation.input.right'); callback() },
        register(options, component) { registered = component; return () => {} },
      },
    }
    plugin.apply(ctx)
    const runtime = new HookRuntime(() => registered({ sessionId }))
    active = runtime
    runtime.mount()
    return runtime
  }

  function mountJobPanel(commands, jobs, props, options = {}) {
    let registration
    const slots = {
      inject(slot, callback) {
        if (slot === 'conversation.input.right') assert.equal(slot, 'conversation.input.right')
        callback()
      },
      register(slotOptions, component) {
        if (slotOptions && slotOptions.name === 'conversation.session.panel.activity.item.content') {
          registration = { options: slotOptions, component }
        }
        return () => {}
      },
    }
    const scope = { jobs, slots }
    const ctx = {
      remote: { commands },
      get(name) {
        if (name === 'jobs' && options.useGetFallback) return jobs
        if (name === 'remote:commands') return commands
        return undefined
      },
      slots,
    }
    if (!options.useGetFallback) {
      ctx.jobs = jobs
      ctx.inject = (names, callback) => {
        if (Array.isArray(names) && names.includes('jobs')) callback(scope)
        return () => {}
      }
    }
    plugin.apply(ctx)
    assert.ok(registration, '客户端应注册 background-jobs 展开内容替换')
    const runtime = new HookRuntime(() => {
      const injected = typeof registration.options.inject === 'function' ? registration.options.inject() : {}
      return React.createElement(registration.component, Object.assign({
        sessionId: props.sessionId,
        itemId: props.itemId,
      }, injected, props.extra || {}))
    })
    active = runtime
    runtime.mount()
    return { runtime, registration }
  }

  return {
    mount,
    mountJobPanel,
    window: windowObject,
    flushAnimationFrames() {
      const pending = [...animationFrames.entries()]
      animationFrames.clear()
      for (const [, callback] of pending) callback(Date.now())
    },
    setReducedMotion(value) {
      reducedMotionMedia.matches = Boolean(value)
      for (const listener of [...reducedMotionListeners]) listener({ matches: reducedMotionMedia.matches })
    },
    requestedAnimationFrames() { return rafRequestCount },
    resetAnimationFrameCount() { rafRequestCount = 0 },
    reducedMotionListenerCount() { return reducedMotionListeners.size },
    dispatchWindowEvent(type, event = {}) {
      for (const listener of [...(windowListeners.get(type) || [])]) listener(event)
    },
    reloadModule() { loadModule() },
    detach() { active = null },
  }
}

async function settle(runtime, rounds = 4) {
  for (let index = 0; index < rounds; index++) {
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    if (!runtime.alive) return
  }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

function findAll(tree, predicate) {
  const result = []
  walk(tree, (node) => { if (predicate(node)) result.push(node) })
  return result
}

function findOne(tree, predicate) {
  const node = findAll(tree, predicate)[0]
  assert.ok(node, '期望的元素应存在')
  return node
}

const harness = createHarness()
const models = [
  { id: 'provider/model-a', label: 'Model A' },
  { id: 'provider/model-b', label: 'Model B' },
  { id: 'provider/model-c', label: 'Model C' },
]
const hostState = { enabled: true, forceDelegate: false, multiModel: false, model: 'provider/model-a', visible: ['provider/model-a'], jobTokens: {}, discovery: null }
const executed = []
let listCalls = 0

function descriptor() {
  const payload = {
    v: 2,
    e: hostState.enabled ? 1 : 0,
    f: hostState.forceDelegate ? 1 : 0,
    ...(typeof hostState.multiModel === 'boolean' ? { r: hostState.multiModel ? 1 : 0 } : {}),
    m: hostState.model,
    mv: [...hostState.visible],
    c: models.map(item => [item.id, item.label, 1]),
    ds: hostState.discovery ? hostState.discovery.state : 'ok',
    dn: hostState.discovery ? hostState.discovery.count : models.length,
    di: 1,
    de: hostState.discovery ? hostState.discovery.error : null,
    ju: hostState.jobTokens,
  }
  return {
    name: 'opencode',
    definitionId: STATE_TAG + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'),
  }
}

function createJobsService(initialSnapshot) {
  const listeners = new Set()
  let snapshot = initialSnapshot
  const observed = []
  const released = []
  return {
    state: {
      getSnapshot() { return snapshot },
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    observe(sessionId, id) {
      observed.push([sessionId, id])
      return () => { released.push([sessionId, id]) }
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount() { return listeners.size },
    observed,
    released,
  }
}

const commands = {
  async list() { listCalls++; return { ok: true, value: [descriptor()] } },
  async execute(_sessionId, line) {
    executed.push(line)
    if (line.startsWith('/opencode show ')) {
      const id = line.slice('/opencode show '.length)
      if (!hostState.visible.includes(id)) hostState.visible.push(id)
    } else if (line.startsWith('/opencode hide ')) {
      const id = line.slice('/opencode hide '.length)
      hostState.visible = hostState.visible.filter(value => value !== id)
    } else if (line.startsWith('/opencode model ')) {
      hostState.model = line.slice('/opencode model '.length)
    } else if (line === '/opencode force on') {
      hostState.forceDelegate = true
    } else if (line === '/opencode force off') {
      hostState.forceDelegate = false
    } else if (line === '/opencode route on') {
      hostState.multiModel = true
    } else if (line === '/opencode route off') {
      hostState.multiModel = false
    } else if (line === '/opencode on') {
      hostState.enabled = true
    } else if (line === '/opencode off') {
      hostState.enabled = false
      hostState.forceDelegate = false
      hostState.multiModel = false
    }
    return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
  },
}

const first = harness.mount(commands, 'session-ui-test')
await settle(first)
let trigger = findOne(first.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined)
assert.equal(first.tree.props['data-status'], 'on')
trigger.props.onClick({})
await settle(first)
let dialog = findOne(first.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '点击箭头后菜单打开')

// 主开关打开后，子菜单提供强制委派开关；切换后菜单保持打开并保留权威状态。
let forceRow = findOne(first.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined)
assert.equal(forceRow.props.role, 'switch')
assert.equal(forceRow.props['aria-checked'], false, '强制委派默认关闭')
assert.match(JSON.stringify(forceRow), /强制委派/)
assert.match(JSON.stringify(forceRow), /2 个及以上可同步步骤时，模型必须立即开始委派/)
assert.equal(findAll(forceRow, node => node.props && node.props['data-opencode-force-checkmark'] !== undefined).length, 0)
const forceLabel = findOne(forceRow, node => node.props && node.props['data-opencode-force-label'] !== undefined)
assert.match(String(forceLabel.props.style.color), /--dsw-alias-state-error-primary/, '强制委派行标签使用主题错误红色')
assert.match(String(forceLabel.props.style.color), /#dc2626|red/i, '强制委派行标签有红色回退值')
forceRow.props.onClick({})
await settle(first)
assert.ok(executed.includes('/opencode force on'), '点击强制委派通过既有命令通道写入 Host 状态')
assert.equal(hostState.forceDelegate, true)
forceRow = findOne(first.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined)
assert.equal(forceRow.props['aria-checked'], true, '强制委派开启后勾选状态来自 Host')
assert.equal(findAll(forceRow, node => node.props && node.props['data-opencode-force-checkmark'] !== undefined).length, 1, '强制委派开启后显示可见勾号')
assert.equal(findOne(forceRow, node => node.props && node.props['data-opencode-force-box'] !== undefined).props.style.background, '#2563eb', '强制委派复选框保持蓝色高亮')
assert.equal(findOne(first.tree, node => node.props && node.props['data-opencode-force-status'] !== undefined).props.children[0], '已开启')
const forceBadge = findOne(first.tree, node => node.props && node.props['data-opencode-force-badge'] !== undefined)
assert.match(String(forceBadge.props.style.color), /--dsw-alias-state-error-primary/, '菜单标题强制委派标记使用主题错误红色')
assert.match(String(forceBadge.props.style.color), /#dc2626|red/i, '菜单标题强制委派标记有红色回退值')
assert.equal(first.tree.props['data-force-delegate'], 'on')
dialog = findOne(first.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '切换强制委派后菜单保持打开')
harness.dispatchWindowEvent('scroll', { target: { nodeType: 1 } })
await settle(first)
dialog = findOne(first.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '命令触发的对话区滚动不应关闭菜单')

findOne(first.tree, node => node.props && node.props['data-opencode-settings'] !== undefined).props.onClick({})
await settle(first)
let checkboxes = findAll(first.tree, node => node.props && node.props['data-opencode-visible-model'] !== undefined)
assert.equal(checkboxes.length, 3, '显示设置列出完整目录')
const modelARow = checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-a')
const modelBRow = checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-b')
assert.equal(modelARow.props['aria-checked'], true)
assert.equal(modelBRow.props['aria-checked'], false)
assert.equal(findAll(modelARow, node => node.props && node.props['data-opencode-checkbox'] !== undefined)[0].props.style.background, '#2563eb', '已勾选的复选框使用固定的蓝色背景')
assert.equal(findAll(modelARow, node => node.props && node.props['data-opencode-checkmark'] !== undefined).length, 1, '已勾选的复选框渲染可见的 SVG 勾号')
assert.equal(findAll(modelARow, node => node.type === 'path')[0].props.stroke, '#ffffff', '白色勾号在蓝底上保持对比度')
assert.equal(findAll(modelBRow, node => node.props && node.props['data-opencode-checkmark'] !== undefined).length, 0, '未勾选的复选框不显示勾号')
assert.equal(findAll(first.tree, node => node.props && node.props['data-opencode-settings-back'] !== undefined).length, 1, '处于显示设置视图')

dialog.dom.scrollTop = 132
dialog.props.onScroll({ currentTarget: dialog.dom })

// 模拟 Host 描述符更新触发的组件卸载、客户端模块重新求值与重新挂载：菜单、设置页与滚动位置都应保留。
findOne(first.tree, node => node.props && node.props['data-opencode-visible-model'] === 'provider/model-b').props.onClick({})
first.unmount()
await new Promise(resolve => setTimeout(resolve, 0))
assert.deepEqual(hostState.visible, ['provider/model-a', 'provider/model-b'], '勾选操作确实提交给 Host')

harness.reloadModule()
const second = harness.mount(commands, 'session-ui-test')
await settle(second)
dialog = findOne(second.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '重挂载后菜单仍保持打开')
assert.equal(dialog.dom.scrollTop, 132, '重挂载后恢复设置页滚动位置')
checkboxes = findAll(second.tree, node => node.props && node.props['data-opencode-visible-model'] !== undefined)
assert.equal(checkboxes.length, 3, '重挂载后仍在显示设置视图')
assert.equal(checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-a').props['aria-checked'], true)
assert.equal(checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-b').props['aria-checked'], true, '勾选的模型显示打勾')
assert.equal(checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-c').props['aria-checked'], false)
const checkedB = checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-b')
assert.equal(findAll(checkedB, node => node.props && node.props['data-opencode-checkmark'] !== undefined).length, 1, '重新求值后已勾选模型仍渲染勾号')

// 保持挂载时继续勾选其他模型，菜单不退出，可以连续多选。
findOne(second.tree, node => node.props && node.props['data-opencode-visible-model'] === 'provider/model-c').props.onClick({})
await settle(second)
dialog = findOne(second.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '连续勾选后菜单仍打开')
checkboxes = findAll(second.tree, node => node.props && node.props['data-opencode-visible-model'] !== undefined)
assert.equal(checkboxes.find(node => node.props['data-opencode-visible-model'] === 'provider/model-c').props['aria-checked'], true)
assert.deepEqual(hostState.visible, ['provider/model-a', 'provider/model-b', 'provider/model-c'])

// 切换会话时不恢复上一个会话的菜单。
const third = harness.mount(commands, 'another-session')
await settle(third)
dialog = findOne(third.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, false, '新会话不继承其他会话的菜单打开状态')
second.unmount()
third.unmount()

// 主开关关闭时子菜单不提供强制委派；重新打开后出现且默认关闭。
hostState.enabled = false
hostState.forceDelegate = false
const fourth = harness.mount(commands, 'force-hidden-session')
await settle(fourth)
assert.equal(fourth.tree.props['data-status'], 'off')
assert.equal(fourth.tree.props['data-force-delegate'], 'off')
trigger = findOne(fourth.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined)
trigger.props.onClick({})
await settle(fourth)
dialog = findOne(fourth.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true)
assert.equal(findAll(fourth.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined).length, 0, '关闭 OpenCode 时子菜单隐藏强制委派')
findOne(fourth.tree, node => node.props && node.props['data-opencode-toggle'] !== undefined).props.onClick({})
await settle(fourth)
assert.equal(fourth.tree.props['data-status'], 'on', '主开关可重新开启')
assert.ok(executed.includes('/opencode on'))
forceRow = findOne(fourth.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined)
assert.equal(forceRow.props['aria-checked'], false, '重新开启后强制委派默认关闭')
assert.equal(fourth.tree.props['data-force-delegate'], 'off')
fourth.unmount()

// 强制委派开启时关闭主开关：隐藏并清除强制委派，菜单保持打开；重新开启后默认关闭。
hostState.enabled = true
hostState.forceDelegate = false
hostState.model = 'provider/model-a'
hostState.visible = ['provider/model-a']
const fifth = harness.mount(commands, 'force-clear-session')
await settle(fifth)
trigger = findOne(fifth.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined)
trigger.props.onClick({})
await settle(fifth)
forceRow = findOne(fifth.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined)
forceRow.props.onClick({})
await settle(fifth)
assert.equal(fifth.tree.props['data-force-delegate'], 'on')
assert.equal(hostState.forceDelegate, true)
findOne(fifth.tree, node => node.props && node.props['data-opencode-toggle'] !== undefined).props.onClick({})
await settle(fifth)
assert.equal(fifth.tree.props['data-status'], 'off')
assert.equal(fifth.tree.props['data-force-delegate'], 'off', '关闭主开关清除强制委派状态')
assert.equal(hostState.forceDelegate, false)
assert.equal(findAll(fifth.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined).length, 0, '关闭主开关后隐藏强制委派')
dialog = findOne(fifth.tree, node => node.type === 'dialog')
assert.equal(dialog.dom.open, true, '关闭主开关后菜单保持打开')
findOne(fifth.tree, node => node.props && node.props['data-opencode-toggle'] !== undefined).props.onClick({})
await settle(fifth)
assert.equal(fifth.tree.props['data-status'], 'on')
assert.equal(fifth.tree.props['data-force-delegate'], 'off')
forceRow = findOne(fifth.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined)
assert.equal(forceRow.props['aria-checked'], false, '重新开启主开关后强制委派默认关闭')
fifth.unmount()

// 默认锁定当前模型；多模型路由需在菜单中显式确认，显示设置只影响菜单。
hostState.enabled = true
hostState.forceDelegate = false
hostState.multiModel = false
hostState.model = 'provider/model-a'
hostState.visible = ['provider/model-a', 'provider/model-b', 'provider/model-c']
executed.length = 0
const multiSession = harness.mount(commands, 'multi-model-session')
await settle(multiSession)
assert.equal(multiSession.tree.props['data-model-scope'], 'locked')
assert.equal(multiSession.tree.props['data-multi-model'], 'off')
trigger = findOne(multiSession.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined)
trigger.props.onClick({})
await settle(multiSession)
let scopeBadge = findOne(multiSession.tree, node => node.props && node.props['data-opencode-model-scope'] !== undefined)
assert.match(JSON.stringify(scopeBadge), /仅使用 Model A/)
let multiSwitch = findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model'] !== undefined)
assert.equal(multiSwitch.props.role, 'switch')
assert.equal(multiSwitch.props['aria-checked'], false, '多模型路由默认关闭')
assert.match(JSON.stringify(multiSwitch), /允许主模型在指定模型中选择/)
assert.equal(findAll(multiSession.tree, node => node.props && node.props['data-opencode-multi-model-confirm'] !== undefined).length, 0)
multiSwitch.props.onClick({})
await settle(multiSession)
assert.equal(executed.includes('/opencode route on'), false, '开启前不直接提交命令')
const confirmBox = findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model-confirm'] !== undefined)
assert.match(JSON.stringify(confirmBox), /Model A/)
assert.match(JSON.stringify(confirmBox), /Model B/)
assert.match(JSON.stringify(confirmBox), /Model C/)
assert.match(JSON.stringify(confirmBox), /实际允许的模型（3 个）/)
findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model-confirm-cancel'] !== undefined).props.onClick({})
await settle(multiSession)
assert.equal(findAll(multiSession.tree, node => node.props && node.props['data-opencode-multi-model-confirm'] !== undefined).length, 0, '取消确认不改变状态')
assert.equal(executed.includes('/opencode route on'), false)
multiSwitch = findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model'] !== undefined)
multiSwitch.props.onClick({})
await settle(multiSession)
findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model-confirm-on'] !== undefined).props.onClick({})
await settle(multiSession)
assert.ok(executed.includes('/opencode route on'), '确认后通过既有命令通道开启多模型路由')
assert.equal(hostState.multiModel, true)
assert.equal(multiSession.tree.props['data-multi-model'], 'on')
assert.equal(multiSession.tree.props['data-model-scope'], 'multi')
scopeBadge = findOne(multiSession.tree, node => node.props && node.props['data-opencode-model-scope'] !== undefined)
assert.match(JSON.stringify(scopeBadge), /多模型路由 · 3 个模型/)
findOne(multiSession.tree, node => node.props && node.props['data-opencode-settings'] !== undefined).props.onClick({})
await settle(multiSession)
const multiHelp = findOne(multiSession.tree, node => node.props && node.props['data-opencode-settings-help'] !== undefined)
assert.match(JSON.stringify(multiHelp), /勾选的模型构成主模型可选的允许集合/)
const activeCheckbox = findAll(multiSession.tree, node => node.props && node.props['data-opencode-visible-model'] !== undefined)
  .find(node => node.props['data-opencode-visible-model'] === 'provider/model-a')
assert.equal(activeCheckbox.props.disabled, true, '多模型模式当前模型不可被隐藏')
assert.match(String(activeCheckbox.props.title), /请先切换到其它模型/)
// 关闭多模型路由后回到锁定状态。
findOne(multiSession.tree, node => node.props && node.props['data-opencode-settings-back'] !== undefined).props.onClick({})
await settle(multiSession)
multiSwitch = findOne(multiSession.tree, node => node.props && node.props['data-opencode-multi-model'] !== undefined)
multiSwitch.props.onClick({})
await settle(multiSession)
assert.ok(executed.includes('/opencode route off'), '关闭多模型路由通过既有命令通道')
assert.equal(hostState.multiModel, false)
assert.equal(multiSession.tree.props['data-model-scope'], 'locked')
assert.equal(multiSession.tree.props['data-multi-model'], 'off')
// 锁定模式显示设置帮助明确只影响菜单。
findOne(multiSession.tree, node => node.props && node.props['data-opencode-settings'] !== undefined).props.onClick({})
await settle(multiSession)
const lockedHelp = findOne(multiSession.tree, node => node.props && node.props['data-opencode-settings-help'] !== undefined)
assert.match(JSON.stringify(lockedHelp), /只影响调用菜单显示/)
assert.match(JSON.stringify(lockedHelp), /不会扩大主模型可调用范围/)
multiSession.unmount()
// 缺少模式字段的旧描述符按锁定模式处理。
hostState.multiModel = undefined
hostState.visible = ['provider/model-a', 'provider/model-b']
const legacyStateSession = harness.mount(commands, 'legacy-state-session')
await settle(legacyStateSession)
assert.equal(legacyStateSession.tree.props['data-model-scope'], 'locked', '旧状态缺少 r 字段按锁定处理')
assert.equal(legacyStateSession.tree.props['data-multi-model'], 'off')
legacyStateSession.unmount()
hostState.multiModel = false
hostState.visible = ['provider/model-a']

// 背景任务展开卡片：覆盖 DSH 原生 background-jobs 内容插槽，渲染终端输出、复制按钮与下方 Token 构成图（窄栏上下堆叠）。
hostState.enabled = true
hostState.forceDelegate = false
hostState.model = 'provider/model-a'
hostState.visible = ['provider/model-a']
hostState.jobTokens = { 'job-open-1': [1200, 800, 300, 250, 50, 2600, 4] }
const copiedTexts = []
harness.window.navigator = {
  clipboard: {
    writeText: async (text) => { copiedTexts.push(text) },
  },
}
const openJob = {
  id: 'job-open-1',
  kind: 'opencode',
  label: 'OpenCode 委派 · demo · Model A',
  status: 'completed',
  output: { total: 1 },
}
const jobs = createJobsService({
  rows: { 'job-session': [openJob] },
  observed: {
    'job-open-1': { text: '\u001b[32mDONE_OK\u001b[0m', gapBefore: true, error: 'stream broke' },
  },
})
const panel = harness.mountJobPanel(commands, jobs, { sessionId: 'job-session', itemId: 'job-open-1' })
assert.equal(panel.registration.options.name, 'conversation.session.panel.activity.item.content')
assert.equal(panel.registration.options.key, 'background-jobs')
assert.equal(panel.registration.options.priority, -1)
const injected = panel.registration.options.inject()
for (const name of ['getJobsSnapshot', 'subscribeJobs', 'observeJob', 'readJobTokens']) {
  assert.equal(typeof injected[name], 'function', '插槽注入应提供 ' + name)
}
assert.deepEqual(await injected.readJobTokens('job-session'), {
  'job-open-1': { input: 1200, output: 800, reasoning: 300, cacheRead: 250, cacheWrite: 50, total: 2600, steps: 4 },
}, 'readJobTokens 把 Host 描述符的 ju 解码为 Token 对象')
await settle(panel.runtime)
assert.match(JSON.stringify(panel.runtime.tree), /OpenCode 委派 · demo · Model A/, '卡片标题显示任务 label')
const outputNode = findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-job-output'] !== undefined)
assert.equal(outputNode.props.children[0], 'DONE_OK', '输出去除 ANSI 控制序列')
assert.equal(findAll(panel.runtime.tree, node => node.props && node.props['data-opencode-job-gap'] !== undefined).length, 1, '输出缺口提示可见')
assert.equal(findAll(panel.runtime.tree, node => node.props && node.props['data-opencode-job-error'] !== undefined).length, 1, '输出流错误提示可见')
assert.deepEqual(jobs.observed, [['job-session', 'job-open-1']], '展开时开始观察任务输出')
assert.equal(jobs.listenerCount(), 1, '组件订阅任务快照更新')

const expectedTokenColors = {
  input: '#3b82f6',
  output: '#22c55e',
  reasoning: '#a855f7',
  cacheRead: '#14b8a6',
  cacheWrite: '#f59e0b',
}
let chart = findOne(panel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(chart.props['data-token-grown'], 'false', '初次渲染圆环尚未展开')
assert.match(String(chart.props['aria-label']), /Token 构成：输入 1,200，输出 800，推理 300，缓存读 250，缓存写 50；总 Token 2,600/)
assert.doesNotMatch(String(chart.props['aria-label']), /\u001b/)
const ring = findOne(panel.runtime.tree, node => node.props && node.props['data-token-ring'] !== undefined)
assert.equal(ring.type, 'svg')
assert.equal(ring.props.viewBox, '0 0 104 104', '圆环使用 104px 画布')
assert.equal(ring.props.width, 104)
assert.equal(ring.props.height, 104)
const ringCircumference = 2 * Math.PI * 38
const ringGap = 1.8
const ringSegments = findAll(panel.runtime.tree, node => node.props && node.props['data-token-segment'] !== undefined)
assert.equal(ringSegments.length, 5, '五个 Token 分类都渲染为圆环段')
for (const [key, color] of Object.entries(expectedTokenColors)) {
  const segment = findOne(panel.runtime.tree, node => node.props && node.props['data-token-segment'] === key)
  assert.equal(segment.type, 'circle', key + ' 圆环段是 SVG circle')
  assert.equal(segment.props.stroke, color, key + ' 段使用对应分类颜色')
  assert.equal(segment.props.strokeWidth, 18, '圆环为 18px 粗环')
  assert.equal(segment.props.strokeLinecap, 'butt', '扁平无圆角端点')
  assert.equal(segment.props.r, 38)
  assert.match(String(segment.props.style.strokeDasharray), /^0 /, '入场前弧长为 0')
  assert.equal(segment.props.style.opacity, 0, '入场前圆环段透明')
  assert.match(String(segment.props.style.transition), /stroke-dasharray 680ms/)
  assert.match(String(segment.props.style.transition), /stroke-dashoffset 680ms/)
  assert.match(String(segment.props.style.transition), /cubic-bezier\(0\.22, 1, 0\.36, 1\)/)
}
assert.equal(new Set(ringSegments.map(node => node.props.stroke)).size, 5, '五个分类颜色互不相同')
const legendInput = findOne(panel.runtime.tree, node => node.props && node.props['data-token-legend'] === 'input')
assert.match(JSON.stringify(legendInput), /输入/)
assert.match(JSON.stringify(legendInput), /1\.2K/, '图例使用紧凑 Token 数值')
assert.equal(findAll(panel.runtime.tree, node => node.props && node.props['data-token-legend'] !== undefined).length, 5, '图例列出全部分类')
const totalNode = findOne(panel.runtime.tree, node => node.props && node.props['data-token-total'] !== undefined)
assert.equal(totalNode.props['data-token-total'], '2600', '总 Token 数据属性为原始总数')
assert.equal(totalNode.props.children.join(''), '总 Token 2,600', '圆环旁显示完整总 Token 数')
assert.equal(totalNode.props.children.join('').includes('NaN'), false)
const jobPanel = findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-job-panel'] !== undefined)
assert.equal(jobPanel.props.style.flexDirection, 'column', 'Session 面板较窄，任务卡片改为上下堆叠而非固定双栏')
const tokenColumn = findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-token-column'] !== undefined)
assert.equal(tokenColumn.props.style.width, '100%', 'Token 区占满卡片宽度，避免窄面板挤压终端输出')
assert.equal(tokenColumn.props.style.borderTop !== undefined, true, 'Token 区以顶部分隔线与输出区分开')
const tokenDetails = findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-token-details'] !== undefined)
assert.equal(tokenDetails.props.style.flex.includes('112px'), true, '圆环与图例在窄卡片内可换行')

harness.flushAnimationFrames()
await settle(panel.runtime, 1)
chart = findOne(panel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(chart.props['data-token-grown'], 'true', 'rAF 触发圆环扫入')
const initialTokenValues = { input: 1200, output: 800, reasoning: 300, cacheRead: 250, cacheWrite: 50 }
let expectedOffset = 0
let arcTotal = 0
for (const [key, value] of Object.entries(initialTokenValues)) {
  const segment = findOne(panel.runtime.tree, node => node.props && node.props['data-token-segment'] === key)
  const rawLength = value / 2600 * ringCircumference
  const expectedArc = rawLength - ringGap
  const dashArray = String(segment.props.style.strokeDasharray).split(' ').map(Number)
  assert.ok(Math.abs(dashArray[0] - expectedArc) < 1e-6, key + ' 弧长按占比计算')
  assert.ok(Math.abs(dashArray[1] - (ringCircumference - expectedArc)) < 1e-6, key + ' 间隙补齐圆周')
  assert.ok(Math.abs(segment.props.style.strokeDashoffset + expectedOffset) < 1e-6, key + ' 段首尾相接')
  assert.equal(segment.props.style.opacity, 1)
  expectedOffset += rawLength
  arcTotal += dashArray[0]
}
assert.ok(Math.abs(arcTotal + ringGap * 5 - ringCircumference) < 1e-6, '五段弧长与间隙合计为完整圆环')
const inputArcBeforeUpdate = parseFloat(String(findOne(panel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.strokeDasharray))

// 快照订阅继续更新输出文本；用量更新时保持已展开状态，圆环弧长/偏移通过 transition 平滑变化。
hostState.jobTokens = { 'job-open-1': [1800, 900, 400, 300, 100, 3500, 5] }
jobs.setSnapshot({
  rows: { 'job-session': [{ ...openJob, status: 'running' }] },
  observed: { 'job-open-1': { text: 'UPDATED_OUTPUT' } },
})
await settle(panel.runtime, 4)
assert.match(JSON.stringify(panel.runtime.tree), /UPDATED_OUTPUT/, '订阅快照更新后输出刷新')
chart = findOne(panel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(chart.props['data-token-grown'], 'true', '用量变化不重置圆环入场状态')
const updatedTotal = findOne(panel.runtime.tree, node => node.props && node.props['data-token-total'] !== undefined)
assert.equal(updatedTotal.props['data-token-total'], '3500', '用量更新后总数同步变化')
assert.equal(updatedTotal.props.children.join(''), '总 Token 3,500')
const inputSegmentAfterUpdate = findOne(panel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input')
const inputArcAfterUpdate = parseFloat(String(inputSegmentAfterUpdate.props.style.strokeDasharray))
const expectedInputArcAfter = 1800 / 3500 * ringCircumference - ringGap
assert.ok(Math.abs(inputArcAfterUpdate - expectedInputArcAfter) < 1e-6, '用量变化后圆环段按新占比重算弧长')
assert.ok(Math.abs(inputArcAfterUpdate - inputArcBeforeUpdate) > 1, '用量变化时弧长确实发生变化以触发过渡动画')
assert.match(String(inputSegmentAfterUpdate.props.style.transition), /stroke-dasharray 680ms/, '更新时保留平滑过渡')

// 复制按钮复制任务 label 并显示已复制状态。
findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-job-copy'] !== undefined).props.onClick({})
await settle(panel.runtime, 1)
assert.deepEqual(copiedTexts, [openJob.label], '复制按钮复制 job.label')
assert.match(JSON.stringify(findOne(panel.runtime.tree, node => node.props && node.props['data-opencode-job-copy'] !== undefined)), /已复制/)
panel.runtime.unmount()
assert.equal(jobs.listenerCount(), 0, '卸载时退订任务快照')
assert.deepEqual(jobs.released, [['job-session', 'job-open-1']], '卸载时停止观察任务输出')

// 非 opencode 任务仍渲染终端卡片，但不显示 Token 图表列。
hostState.jobTokens = {}
const pwshJob = { id: 'job-pwsh-1', kind: 'pwsh', label: 'echo hello', status: 'completed', output: { total: 2 } }
const pwshJobs = createJobsService({
  rows: { 'job-session': [pwshJob] },
  observed: { 'job-pwsh-1': { text: 'hello\nworld' } },
})
const pwshPanel = harness.mountJobPanel(commands, pwshJobs, { sessionId: 'job-session', itemId: 'job-pwsh-1' })
await settle(pwshPanel.runtime)
assert.match(JSON.stringify(pwshPanel.runtime.tree), /echo hello/)
const pwshOutput = findOne(pwshPanel.runtime.tree, node => node.props && node.props['data-opencode-job-output'] !== undefined)
assert.equal(pwshOutput.props.children[0], 'hello\nworld')
assert.equal(findAll(pwshPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined).length, 0, '非 opencode 任务不渲染 Token 图表')
assert.equal(findAll(pwshPanel.runtime.tree, node => node.props && node.props['data-opencode-token-column'] !== undefined).length, 0, '非 opencode 任务不显示 Token 图表区')
assert.equal(findAll(pwshPanel.runtime.tree, node => node.props && node.props['data-opencode-token-placeholder'] !== undefined).length, 0)
assert.deepEqual(pwshJobs.observed, [['job-session', 'job-pwsh-1']])
pwshPanel.runtime.unmount()
assert.deepEqual(pwshJobs.released, [['job-session', 'job-pwsh-1']])

// opencode 任务缺少 Token 数据时显示占位符并退避重试；任务状态变化后读取重新发布的描述符。
hostState.jobTokens = {}
const missingJob = {
  id: 'job-open-missing',
  kind: 'opencode',
  label: 'OpenCode 委派 · missing · Model A',
  status: 'running',
  output: { total: 1 },
}
const missingJobs = createJobsService({
  rows: { 'job-session': [missingJob] },
  observed: { 'job-open-missing': { text: 'working' } },
})
const missingPanel = harness.mountJobPanel(commands, missingJobs, { sessionId: 'job-session', itemId: 'job-open-missing' })
await settle(missingPanel.runtime)
assert.equal(findAll(missingPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined).length, 0)
const placeholder = findOne(missingPanel.runtime.tree, node => node.props && node.props['data-opencode-token-placeholder'] !== undefined)
assert.match(JSON.stringify(placeholder), /暂无 Token 明细/, '缺少 Token 数据时显示占位符')
assert.match(JSON.stringify(missingPanel.runtime.tree), /working/, '等待 Token 数据时仍显示终端输出')
const callsBeforeRetry = listCalls
await new Promise(resolve => setTimeout(resolve, 260))
await settle(missingPanel.runtime, 1)
assert.ok(listCalls > callsBeforeRetry, '缺少 Token 数据时按退避定时器重试读取描述符')

hostState.jobTokens = { 'job-open-missing': [10, 20, 0, 0, 0, 30, 1] }
missingJobs.setSnapshot({
  rows: { 'job-session': [{ ...missingJob, status: 'completed' }] },
  observed: { 'job-open-missing': { text: 'done' } },
})
await settle(missingPanel.runtime)
let lateChart = findOne(missingPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(lateChart.props['data-token-grown'], 'false')
assert.equal(findOne(missingPanel.runtime.tree, node => node.props && node.props['data-token-total'] !== undefined).props['data-token-total'], '30')
assert.equal(findAll(missingPanel.runtime.tree, node => node.props && node.props['data-opencode-token-placeholder'] !== undefined).length, 0, '收到 Token 数据后移除占位符')
harness.flushAnimationFrames()
await settle(missingPanel.runtime, 1)
lateChart = findOne(missingPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(lateChart.props['data-token-grown'], 'true')
missingPanel.runtime.unmount()
assert.deepEqual(missingJobs.released, [['job-session', 'job-open-missing']])

// 真实运行生命周期：任务保持 running，仅因 step_finish 进度更新触发重读 Token，
// 占位首次切成圆环并播放入场；后续用量变化保持展开并用过渡更新弧长。
hostState.jobTokens = {}
const liveJob = {
  id: 'job-live-1',
  kind: 'opencode',
  label: 'OpenCode 委派 · live · Model A',
  status: 'running',
  progress: '正在委派 · live · Model A',
  output: { total: 1 },
}
const liveJobs = createJobsService({
  rows: { 'job-session': [liveJob] },
  observed: { 'job-live-1': { text: 'working live' } },
})
const livePanel = harness.mountJobPanel(commands, liveJobs, { sessionId: 'job-session', itemId: 'job-live-1' })
await settle(livePanel.runtime)
assert.equal(findAll(livePanel.runtime.tree, node => node.props && node.props['data-opencode-token-placeholder'] !== undefined).length, 1, '运行中未计量前显示占位')
hostState.jobTokens = { 'job-live-1': [10, 2, 1, 3, 4, 20, 1] }
liveJobs.setSnapshot({
  rows: { 'job-session': [{ ...liveJob, progress: '已累计 Token 20（1 步） · live · Model A' }] },
  observed: { 'job-live-1': { text: 'working live' } },
})
await settle(livePanel.runtime, 4)
let liveChart = findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(liveChart.props['data-token-grown'], 'false', '运行中首次收到用量也播放入场')
assert.equal(findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-total'] !== undefined).props['data-token-total'], '20')
harness.flushAnimationFrames()
await settle(livePanel.runtime, 1)
liveChart = findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(liveChart.props['data-token-grown'], 'true')
const liveInputArcBefore = parseFloat(String(findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.strokeDasharray))
assert.equal(findAll(livePanel.runtime.tree, node => node.props && node.props['data-opencode-token-placeholder'] !== undefined).length, 0)
hostState.jobTokens = { 'job-live-1': [30, 7, 1, 9, 11, 58, 2] }
liveJobs.setSnapshot({
  rows: { 'job-session': [{ ...liveJob, progress: '已累计 Token 58（2 步） · live · Model A' }] },
  observed: { 'job-live-1': { text: 'working live' } },
})
await settle(livePanel.runtime, 4)
liveChart = findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(liveChart.props['data-token-grown'], 'true', '运行中第二次用量变化不重置入场')
assert.equal(findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-total'] !== undefined).props['data-token-total'], '58')
const liveInputArcAfter = parseFloat(String(findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.strokeDasharray))
assert.ok(Math.abs(liveInputArcAfter - (30 / 58 * ringCircumference - ringGap)) < 1e-6, '运行中更新按新占比计算弧长')
assert.ok(Math.abs(liveInputArcAfter - liveInputArcBefore) > 0.5, '运行中更新确实改变弧长以触发过渡')
assert.match(String(findOne(livePanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.transition), /stroke-dasharray 680ms/)
livePanel.runtime.unmount()

// 减少动态效果：运行时切换偏好立即生效；不调度 rAF、首帧即完整圆环、transition 为 none。
hostState.jobTokens = { 'job-reduced-1': [100, 50, 0, 0, 0, 150, 1] }
harness.setReducedMotion(true)
harness.resetAnimationFrameCount()
const reducedJob = {
  id: 'job-reduced-1',
  kind: 'opencode',
  label: 'OpenCode 委派 · reduced · Model A',
  status: 'completed',
  output: { total: 1 },
}
const reducedJobs = createJobsService({
  rows: { 'job-session': [reducedJob] },
  observed: { 'job-reduced-1': { text: 'done' } },
})
const reducedPanel = harness.mountJobPanel(commands, reducedJobs, { sessionId: 'job-session', itemId: 'job-reduced-1' })
await settle(reducedPanel.runtime)
let reducedChart = findOne(reducedPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(reducedChart.props['data-token-grown'], 'true', '减少动态效果时首帧即为完整圆环')
assert.equal(harness.requestedAnimationFrames(), 0, '减少动态效果时不调度 requestAnimationFrame')
const reducedInput = findOne(reducedPanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input')
assert.ok(parseFloat(String(reducedInput.props.style.strokeDasharray)) > 0, '减少动态效果时弧长首帧非零且无空环闪变')
assert.equal(reducedInput.props.style.opacity, 1)
assert.equal(reducedInput.props.style.transition, 'none', '减少动态效果时禁用圆环过渡')
harness.setReducedMotion(false)
await settle(reducedPanel.runtime)
reducedChart = findOne(reducedPanel.runtime.tree, node => node.props && node.props['data-token-chart'] !== undefined)
assert.equal(reducedChart.props['data-token-grown'], 'true', '关闭减少动态效果后已挂载圆环保持展开且不重播')
assert.match(String(findOne(reducedPanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.transition), /stroke-dasharray 680ms/, '偏好变化后已挂载组件恢复过渡配置')
assert.equal(harness.requestedAnimationFrames(), 0, '偏好切换不重新触发圆环入场 rAF')
harness.setReducedMotion(true)
await settle(reducedPanel.runtime)
assert.equal(findOne(reducedPanel.runtime.tree, node => node.props && node.props['data-token-segment'] === 'input').props.style.transition, 'none', '运行中切回减少动态效果立即禁用过渡')
reducedPanel.runtime.unmount()
assert.equal(harness.reducedMotionListenerCount(), 0, '卸载时释放 matchMedia change 监听')
harness.setReducedMotion(false)

// 菜单箭头旋转也遵循减少动态效果偏好，并在已挂载控件上响应偏好变化。
harness.setReducedMotion(true)
const caretReduced = harness.mount(commands, 'caret-reduced-session')
await settle(caretReduced)
let caret = findOne(caretReduced.tree, node => node.props && node.props['data-opencode-menu-caret'] !== undefined)
assert.equal(caret.props.style.transition, 'none', '减少动态效果时菜单箭头不做旋转过渡')
findOne(caretReduced.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined).props.onClick({})
await settle(caretReduced)
caret = findOne(caretReduced.tree, node => node.props && node.props['data-opencode-menu-caret'] !== undefined)
assert.equal(caret.props.style.transform, 'rotate(180deg)')
assert.equal(caret.props.style.transition, 'none')
harness.setReducedMotion(false)
await settle(caretReduced)
caret = findOne(caretReduced.tree, node => node.props && node.props['data-opencode-menu-caret'] !== undefined)
assert.equal(caret.props.style.transition, 'transform 120ms ease', '关闭减少动态效果后箭头恢复 120ms 过渡')
caretReduced.unmount()
assert.equal(harness.reducedMotionListenerCount(), 0)

// 模型列表刷新失败只是一条非阻断提示，不应让用户误以为强制委派失败。
hostState.enabled = true
hostState.forceDelegate = false
hostState.model = 'provider/model-a'
hostState.visible = ['provider/model-a']
hostState.discovery = { state: 'failed', count: 0, error: 'opencode models 超时（15000ms）', includeDiscovered: true }
const discoveryFailed = harness.mount(commands, 'discovery-failure-session')
await settle(discoveryFailed)
findOne(discoveryFailed.tree, node => node.props && node.props['data-opencode-menu-trigger'] !== undefined).props.onClick({})
await settle(discoveryFailed)
const discoveryNotice = findOne(discoveryFailed.tree, node => node.props && node.props['data-opencode-discovery'] === 'failed')
assert.match(JSON.stringify(discoveryNotice), /继续使用已配置的 3 个模型；强制委派仍可正常使用/)
assert.match(JSON.stringify(discoveryNotice), /opencode models 超时（15000ms）/)
findOne(discoveryFailed.tree, node => node.props && node.props['data-opencode-force-delegate'] !== undefined).props.onClick({})
await settle(discoveryFailed)
assert.equal(hostState.forceDelegate, true, '模型发现失败时强制委派仍可切换')
assert.match(JSON.stringify(findOne(discoveryFailed.tree, node => node.props && node.props['data-opencode-discovery'] === 'failed')), /继续使用已配置的 3 个模型；强制委派仍可正常使用/, '强制委派操作不会把提示误写成开关失败')
discoveryFailed.unmount()
hostState.discovery = null
hostState.forceDelegate = false

harness.detach()
console.log('客户端界面测试通过：蓝色勾选框可见，强制委派文案为红色且仅在开关开启时显示、切换后保持菜单打开、关闭主开关清除且重新开启默认关闭，勾选模型保持菜单打开，模块重新求值与重挂载后恢复设置页和滚动位置，不同会话互不串状态；背景任务卡片注册被替换插槽、窄栏上下堆叠、显示终端输出/复制/Token 用量构成环形图与用量变化过渡及占位重试，非 opencode 任务不显示图表；模型发现失败提示为不阻断强制委派的非致命提示')
