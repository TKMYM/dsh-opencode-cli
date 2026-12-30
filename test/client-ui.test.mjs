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
      contains() { return true },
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
  const windowObject = {
    __ModuleLoader__: { load(value) { definition = value } },
    innerWidth: 1280,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
  }
  const documentObject = { addEventListener() {}, removeEventListener() {} }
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

  return { mount, reloadModule() { loadModule() }, detach() { active = null } }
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
const hostState = { enabled: true, model: 'provider/model-a', visible: ['provider/model-a'] }
const executed = []

function descriptor() {
  const payload = {
    v: 2,
    e: hostState.enabled ? 1 : 0,
    m: hostState.model,
    mv: [...hostState.visible],
    c: models.map(item => [item.id, item.label, 1]),
    ds: 'ok',
    dn: models.length,
    di: 1,
    de: null,
  }
  return {
    name: 'opencode',
    definitionId: STATE_TAG + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'),
  }
}

const commands = {
  async list() { return { ok: true, value: [descriptor()] } },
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
harness.detach()
console.log('客户端界面测试通过：蓝色勾选框可见，勾选模型保持菜单打开，模块重新求值与重挂载后恢复设置页和滚动位置，不同会话互不串状态')
