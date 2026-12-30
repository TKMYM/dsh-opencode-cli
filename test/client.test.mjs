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

// 0.4+ canonical colon key.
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

// 0.3 dotted key remains readable without a version-specific static inject.
{
  const commands = { list() {}, execute() {} }
  const host = createClientContext({ 'remote.commands': commands })
  plugin.apply(host.ctx)
  assert.equal(host.registered().component({ sessionId: 'ses_legacy' }).props.getCommands(), commands)
}

// A future runtime that moves the namespace still works through the base remote facade.
{
  const commands = { list() {}, execute() {} }
  const host = createClientContext({}, { commands })
  plugin.apply(host.ctx)
  assert.equal(host.registered().component({ sessionId: 'ses_fallback' }).props.getCommands(), commands)
}

// Missing service is resolved lazily, so retry can succeed after the runtime mounts it.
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

// Discovery status is read from the descriptor and surfaces a retryable alert.
assert.match(source, /data-opencode-discovery': 'failed'/)
assert.match(source, /data-opencode-discovery-retry/)
assert.match(source, /'\/opencode refresh'/)
assert.match(source, /data-opencode-refresh/)

console.log('client tests passed: dynamic remote command resolution across DSH service-key conventions and discovery refresh controls')
