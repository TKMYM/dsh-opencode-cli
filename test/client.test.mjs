import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadClientPlugin() {
  let definition
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
  })
  assert.ok(definition, 'client module registers through the DSH module loader')
  const React = {
    createElement(type, props) { return { type, props } },
  }
  return definition.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
}

function createClientContext(services, remote) {
  let registered
  const ctx = {
    remote: remote ?? {},
    get(name) { return services[name] },
    slots: {
      inject(slot, callback) {
        assert.equal(slot, 'conversation.input.right')
        callback()
      },
      register(options, component) {
        registered = { options, component }
        return () => {}
      },
    },
  }
  return { ctx, registered: () => registered }
}

const plugin = loadClientPlugin()
assert.deepEqual([...plugin.inject], ['slots', 'remote'], 'static inject contains only names stable across DSH versions')

// 0.4+ 规范的冒号键。
{
  const commands = { list() {}, execute() {} }
  const host = createClientContext({ 'remote:commands': commands })
  plugin.apply(host.ctx)
  const entry = host.registered()
  assert.deepEqual(Object.assign({}, entry.options), { name: 'conversation.input.right', id: 'opencode-cli', order: 80 })
  const element = entry.component({ sessionId: 'ses_modern' })
  assert.equal(element.props.sessionId, 'ses_modern')
  assert.equal(element.props.getCommands(), commands)
}

// 0.3 的点号键仍可读取，无需针对版本的静态 inject。
{
  const commands = { list() {}, execute() {} }
  const host = createClientContext({ 'remote.commands': commands })
  plugin.apply(host.ctx)
  assert.equal(host.registered().component({ sessionId: 'ses_legacy' }).props.getCommands(), commands)
}

// 未来运行时即使迁移命名空间，也可通过基础 remote 门面工作。
{
  const commands = { list() {}, execute() {} }
  const host = createClientContext({}, { commands })
  plugin.apply(host.ctx)
  assert.equal(host.registered().component({ sessionId: 'ses_fallback' }).props.getCommands(), commands)
}

// 缺少服务时惰性解析，因此运行时稍后挂载后重试可以成功。
{
  const commands = { list() {}, execute() {} }
  const services = {}
  const host = createClientContext(services)
  plugin.apply(host.ctx)
  const resolve = host.registered().component({ sessionId: 'ses_later' }).props.getCommands
  assert.equal(resolve(), undefined)
  services['remote:commands'] = commands
  assert.equal(resolve(), commands)
}

// 从描述符读取发现状态，并暴露可重试的提示。
assert.match(source, /data-opencode-discovery': 'failed'/)
assert.match(source, /data-opencode-discovery-retry/)
assert.match(source, /'\/opencode refresh'/)
assert.match(source, /data-opencode-refresh/)
assert.match(source, /data-opencode-multi-model/)
assert.match(source, /data-opencode-model-scope/)
assert.match(source, /data-opencode-multi-model-confirm/)

console.log('client tests passed: dynamic remote command resolution across DSH service-key conventions and discovery refresh controls')
