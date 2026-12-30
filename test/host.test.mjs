import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { apply, missingHostCapabilities } from '../index.js'
import { MAX_TIMER_MS, normalizeTimeoutMs, buildCliArgv } from '../cli.js'
import {
  DEFAULT_ROTATE_AT_TOKENS,
  MAX_HANDOFF_CHARS,
  WorkerPool,
  normalizeLane,
  normalizeRotateAtTokens,
  normalizeRotateAtTokensByModel,
  contextUsageFromTokens,
  parseOpenCodeEvents,
  buildHandoffPrompt,
  buildWorkerPrompt,
} from '../workers.js'

const STATE_TAG = '@local/dsh-opencode-cli/state/v2.'
const DSF = 'opencode-go/deepseek-v4.1-flash'
const KIMI = 'opencode-go/kimi-k3.1-pro'
const TOOL_NAMES = ['read', 'bash', 'opencode_run', 'delegate_to_opencode', 'subagent']
// Synthetic, machine-independent paths for the fake subprocess service.
const WORK = resolvePath('work')
const EXE = resolvePath('bin', 'opencode')

assert.deepEqual(missingHostCapabilities({
  tools: { register() {}, guard() {} },
  commands: { register() {} },
  subprocess: { resolveExecutable() {}, spawn() {} },
  subagents: { registerProvider() {} },
  jobs: { start() {} },
  workingDirectory: { get() {} },
}), ['tools.getAll', 'jobs.wait'])

function decode(definition) {
  assert.ok(definition.definitionId.startsWith(STATE_TAG), 'state tag present')
  const raw = Buffer.from(definition.definitionId.slice(STATE_TAG.length), 'base64url').toString('utf8')
  return JSON.parse(raw)
}

function createHost(options = {}) {
  const guards = new Set()
  const globalCommands = new Map()
  const tools = new Map()
  const providers = new Map()
  const handlers = new Map()
  const agents = new Map()
  const spawns = []
  const runs = []
  const jobRecords = new Map()
  let runCounter = 0
  let jobCounter = 0
  let resolveFailure
  const delays = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, delay, ...args) => {
    delays.push(delay)
    return realSetTimeout(fn, delay, ...args)
  }

  const rootTools = {
    getAll(agent) {
      const hidden = new Set()
      for (const entry of agent.restrictions) if (!entry.disposed) for (const name of entry.filter.deny ?? []) hidden.add(name)
      return TOOL_NAMES.filter(name => !hidden.has(name)).map(name => ({ name }))
    },
    guard(fn) { guards.add(fn); return () => guards.delete(fn) },
    register(tool) {
      assert.equal(tools.has(tool.name), false, 'no duplicate tool ' + tool.name)
      tools.set(tool.name, tool)
      return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) }
    },
  }

  function optionValue(argv, flag) {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }

  function planRun(spec) {
    const existingSession = optionValue(spec.argv, '--session')
    const sessionId = existingSession ?? `ses_stub_${++runCounter}`
    const prompt = spec.argv.at(-1) ?? ''
    const meta = {
      spec,
      sessionId,
      prompt,
      isNew: !existingSession,
      isHandoff: prompt.includes('[DSH automatic worker rotation]'),
    }
    const rawText = typeof options.runText === 'function' ? options.runText(prompt, meta) : (options.runText ?? 'stub-output')
    const text = rawText === undefined || rawText === null ? '' : String(rawText)
    const tokens = typeof options.tokens === 'function'
      ? options.tokens(prompt, meta)
      : (options.tokens === undefined ? { input: 100, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } : options.tokens)
    const exitCode = typeof options.runExitCode === 'function' ? options.runExitCode(prompt, meta) : (options.runExitCode ?? 0)
    const events = [
      { type: 'step_start', timestamp: 1, sessionID: sessionId, part: { type: 'step-start' } },
      ...(text ? [{ type: 'text', timestamp: 2, sessionID: sessionId, part: { type: 'text', text } }] : []),
      ...(tokens ? [{ type: 'step_finish', timestamp: 3, sessionID: sessionId, part: { type: 'finish', tokens } }] : []),
    ]
    return { sessionId, prompt, meta, stdout: events.map(event => JSON.stringify(event)).join('\n'), exitCode }
  }

  const jobView = record => ({
    id: record.id, kind: record.kind, label: record.label, owner: record.owner,
    status: record.status,
    ...(record.progress === undefined ? {} : { progress: record.progress }),
    ...(record.detail === undefined ? {} : { detail: record.detail }),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    startedAt: record.startedAt,
    ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
    output: { total: Buffer.byteLength(record.output), earliest: 0 },
  })
  const jobs = {
    start(spec) {
      const id = `${spec.kind}-${++jobCounter}`
      let resolveSettled
      const settled = new Promise(resolve => { resolveSettled = resolve })
      const record = {
        id, kind: spec.kind, label: spec.label, owner: spec.owner, status: 'running',
        progress: undefined, detail: undefined, exitCode: undefined, output: '', progressHistory: [],
        startedAt: Date.now(), finishedAt: undefined, awaitedBeforeSettlement: false,
        spec, hooks: undefined, settled,
      }
      const handle = {
        id,
        append(text) { if (record.status === 'running' || record.status === 'stopping') record.output += text },
        updateProgress(line) {
          if (record.status === 'running' || record.status === 'stopping') {
            record.progress = line
            record.progressHistory.push(line)
          }
        },
      }
      const hooks = spec.run(handle)
      record.hooks = hooks
      jobRecords.set(id, record)
      hooks.done.then((outcome) => {
        if (record.status === 'completed' || record.status === 'killed' || record.status === 'failed') return
        record.status = outcome.status
        record.detail = outcome.detail
        record.exitCode = outcome.exitCode
        record.progress = undefined
        record.finishedAt = Date.now()
        resolveSettled(jobView(record))
      }, (error) => {
        record.status = 'failed'
        record.detail = String(error)
        record.progress = undefined
        record.finishedAt = Date.now()
        resolveSettled(jobView(record))
      })
      return id
    },
    list(caller) { return [...jobRecords.values()].filter(job => job.owner === undefined || job.owner === caller).map(jobView) },
    get(id, caller) {
      const record = jobRecords.get(id)
      assert.ok(record, 'known job ' + id)
      if (record.owner !== undefined) assert.equal(record.owner, caller)
      return jobView(record)
    },
    wait(id, timeoutMs, caller) {
      assert.ok(timeoutMs > 0)
      const record = jobRecords.get(id)
      assert.ok(record, 'wait on known job ' + id)
      if (record.owner !== undefined) assert.equal(record.owner, caller)
      if (record.status === 'completed' || record.status === 'killed' || record.status === 'failed') return Promise.resolve(jobView(record))
      record.awaitedBeforeSettlement = true
      return record.settled
    },
    kill(id, caller, reason) {
      const record = jobRecords.get(id)
      assert.ok(record, 'kill known job ' + id)
      if (record.owner !== undefined) assert.equal(record.owner, caller)
      if (record.status === 'completed' || record.status === 'killed' || record.status === 'failed') return 'already-finished'
      record.hooks.cancel(reason)
      record.status = 'stopping'
      record.detail = reason
      return 'requested'
    },
  }

  const ctx = {
    jobs,
    tools: rootTools,
    commands: {
      register(definition) {
        assert.equal(globalCommands.has(definition.name), false, 'no duplicate global command')
        globalCommands.set(definition.name, definition)
        return () => { if (globalCommands.get(definition.name) === definition) globalCommands.delete(definition.name) }
      },
    },
    subagents: {
      registerProvider(provider) {
        assert.equal(providers.has(provider.name), false, 'no duplicate provider')
        providers.set(provider.name, provider)
        return () => { if (providers.get(provider.name) === provider) providers.delete(provider.name) }
      },
    },
    workingDirectory: { get: () => WORK },
    subprocess: {
      async resolveExecutable(command) {
        if (resolveFailure) throw resolveFailure
        return EXE
      },
      spawn(spec) {
        spawns.push(spec)
        if (options.spawnFailure) throw options.spawnFailure
        if (spec.argv[1] === 'run' && options.rejectRunDone) {
          const plan = planRun(spec)
          return {
            done: new Promise((_, reject) => queueMicrotask(() => reject(options.rejectRunDone))),
            collected: {
              stdout: { readFrom: () => ({ text: plan.stdout, lossy: true }) },
              stderr: { readFrom: () => ({ text: options.rejectStderr ?? 'provider failure after spawn', lossy: false }) },
            },
          }
        }
        if (spec.argv[1] === 'run' && options.manualRuns) {
          const plan = planRun(spec)
          let output = plan.stdout
          let stderr = ''
          let resolveDone
          const done = new Promise((resolve) => { resolveDone = resolve })
          const finish = (exitCode = plan.exitCode, signal = exitCode === 0 ? null : 'SIGTERM') => resolveDone({ exitCode, signal })
          const emit = (event) => {
            output += `${output && !output.endsWith('\n') ? '\n' : ''}${JSON.stringify({ timestamp: Date.now(), sessionID: plan.sessionId, ...event })}\n`
          }
          const emitText = text => emit({ type: 'text', part: { type: 'text', text } })
          const emitTool = (name, callID, status) => emit({ type: 'tool_use', part: { type: 'tool', tool: name, callID, state: { status } } })
          const onAbort = () => {
            queueMicrotask(() => finish(null))
          }
          if (spec.signal?.aborted) onAbort()
          else spec.signal?.addEventListener('abort', onAbort, { once: true })
          runs.push({ spec, finish, emit, emitText, emitTool, sessionId: plan.sessionId, setStderr(text) { stderr = text }, get output() { return output } })
          return {
            done,
            collected: {
              stdout: { readFrom: () => ({ text: output, lossy: false }) },
              stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
            },
          }
        }
        if (spec.argv[1] === 'run') {
          const plan = planRun(spec)
          return {
            done: Promise.resolve({ exitCode: plan.exitCode, signal: null }),
            collected: {
              stdout: { readFrom: () => ({ text: plan.stdout, lossy: false }) },
              stderr: { readFrom: () => ({ text: '', lossy: false }) },
            },
          }
        }
        let text = 'stub-output'
        if (spec.argv[1] === 'models') text = options.modelsOutput ?? ''
        else if (spec.argv[1] === '--version') text = options.versionOutput ?? 'opencode-stub-9.9.9\n'
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: () => ({ text, lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
      },
    },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
  }

  function agent(id) {
    if (agents.has(id)) return agents.get(id)
    const a = { id, session: { id }, restrictions: [], scopedCommands: new Map(), ctx: {} }
    const scopedTools = {
      restrict(filter) {
        const entry = { filter, disposed: false }
        a.restrictions.push(entry)
        return () => {
          if (entry.disposed) return
          entry.disposed = true
          const index = a.restrictions.indexOf(entry)
          if (index >= 0) a.restrictions.splice(index, 1)
        }
      },
    }
    const scopedCommands = {
      register(definition) {
        assert.equal(a.scopedCommands.has(definition.name), false, 'no duplicate scoped command')
        a.scopedCommands.set(definition.name, definition)
        return () => { if (a.scopedCommands.get(definition.name) === definition) a.scopedCommands.delete(definition.name) }
      },
    }
    a.ctx.get = name => name === 'tools' ? scopedTools : name === 'commands' ? scopedCommands : undefined
    agents.set(id, a)
    return a
  }

  const effective = a => a.scopedCommands.get('opencode') ?? globalCommands.get('opencode')
  async function command(a, rawInput, signal = new AbortController().signal) {
    return effective(a).handler({ agent: a, rawInput, signal })
  }
  return {
    ctx, guards, globalCommands, tools, providers, handlers, spawns, runs, delays, jobRecords, jobs, agent, effective, command,
    getAll: rootTools.getAll,
    setResolveFailure(error) { resolveFailure = error },
    restore() { globalThis.setTimeout = realSetTimeout },
  }
}

// --- timeout/argv pure functions -----------------------------------------
assert.equal(normalizeTimeoutMs(undefined, 0), 0)
assert.equal(normalizeTimeoutMs('', 0), 0)
assert.equal(normalizeTimeoutMs(0, 1234), 0)
assert.equal(normalizeTimeoutMs(-1, 1234), 0)
assert.equal(normalizeTimeoutMs(undefined, 700000), 700000)
assert.equal(normalizeTimeoutMs(600001, 0), 600001)
assert.equal(normalizeTimeoutMs(9e15, 0), MAX_TIMER_MS)
assert.deepEqual(buildCliArgv('opencode', 'hello', KIMI), ['opencode', 'run', '--format', 'json', '--model', KIMI, 'hello'])
assert.deepEqual(buildCliArgv('opencode', 'hello', undefined), ['opencode', 'run', '--format', 'json', 'hello'])
assert.deepEqual(
  buildCliArgv('opencode', 'hello', KIMI, { session: 'ses_existing' }),
  ['opencode', 'run', '--format', 'json', '--model', KIMI, '--session', 'ses_existing', 'hello'],
)
assert.deepEqual(
  buildCliArgv('opencode', 'hello', KIMI, { newSession: true, title: 'DSH worker: tests' }),
  ['opencode', 'run', '--format', 'json', '--model', KIMI, '--title', 'DSH worker: tests', '--archived', 'hello'],
)

function assertRunCall(argv, { model, prompt }) {
  assert.equal(argv[1], 'run')
  assert.deepEqual(argv.slice(2, 4), ['--format', 'json'])
  const modelIndex = argv.indexOf('--model')
  if (model === undefined) assert.equal(modelIndex, -1)
  else assert.equal(argv[modelIndex + 1], model)
  assert.equal(argv.at(-1), prompt)
}

// --- worker protocol pure functions --------------------------------------
assert.equal(normalizeLane('  Research   Auth  '), 'research-auth')
assert.equal(normalizeLane(''), 'general')
assert.equal(normalizeLane(null), 'general')
assert.equal(DEFAULT_ROTATE_AT_TOKENS, 400_000)
assert.equal(normalizeRotateAtTokens(undefined), DEFAULT_ROTATE_AT_TOKENS)
assert.equal(normalizeRotateAtTokens('2500'), 2500)
assert.equal(normalizeRotateAtTokens(-5), DEFAULT_ROTATE_AT_TOKENS)
assert.deepEqual(normalizeRotateAtTokensByModel({ 'small/model': '80000', 'bad/zero': 0, 'bad/text': 'x' }), { 'small/model': 80000 })
assert.deepEqual(normalizeRotateAtTokensByModel(null), {})
const modelBudgetPool = new WorkerPool({
  rotateAtTokens: 400_000,
  rotateAtTokensByModel: { 'opencode/big-pickle': 80_000 },
})
const smallBudgetWorker = modelBudgetPool.workerFor({}, { lane: 'budget', cwd: WORK, model: 'opencode/big-pickle' })
modelBudgetPool.observeUsage(smallBudgetWorker, { contextTokens: 79_999 })
assert.equal(smallBudgetWorker.rotationPending, false)
modelBudgetPool.observeUsage(smallBudgetWorker, { contextTokens: 80_000 })
assert.equal(smallBudgetWorker.rotationPending, true)
const defaultBudgetWorker = modelBudgetPool.workerFor({}, { lane: 'budget', cwd: WORK, model: DSF })
modelBudgetPool.observeUsage(defaultBudgetWorker, { contextTokens: 399_999 })
assert.equal(defaultBudgetWorker.rotationPending, false)
modelBudgetPool.observeUsage(defaultBudgetWorker, { contextTokens: 400_000 })
assert.equal(defaultBudgetWorker.rotationPending, true)
assert.deepEqual(contextUsageFromTokens({ input: 5077, output: 3, reasoning: 85, cache: { read: 1792, write: 0 } }), {
  input: 5077, output: 3, reasoning: 85, cacheRead: 1792, cacheWrite: 0, contextTokens: 6957,
})
const parsedProbe = parseOpenCodeEvents([
  JSON.stringify({ type: 'step_start', sessionID: 'ses_probe', part: { type: 'step-start' } }),
  JSON.stringify({ type: 'reasoning', sessionID: 'ses_probe', part: { type: 'reasoning', text: 'private reasoning' } }),
  JSON.stringify({ type: 'text', sessionID: 'ses_probe', part: { type: 'text', text: 'OK' } }),
  JSON.stringify({ type: 'step_finish', sessionID: 'ses_probe', part: { tokens: { input: 69, output: 3, reasoning: 0, cache: { read: 6912, write: 0 } } } }),
  '{"type":"text","sessionID":"ses_probe","part":{"text":"partial',
].join('\n'))
assert.equal(parsedProbe.sawJson, true)
assert.equal(parsedProbe.sessionId, 'ses_probe')
assert.equal(parsedProbe.text, 'OK')
assert.equal(parsedProbe.usage.contextTokens, 6984)
assert.equal(parsedProbe.errors.length, 0)
const parsedError = parseOpenCodeEvents(JSON.stringify({ type: 'error', sessionID: '', error: { type: 'unknown', message: 'bad session' } }))
assert.equal(parsedError.text, '')
assert.deepEqual(parsedError.errors, ['bad session'])
assert.match(buildHandoffPrompt('research'), /context budget for workstream "research"/)
assert.match(buildHandoffPrompt('research'), /Return only the memo/)
const sampleSeededPrompt = buildWorkerPrompt('continue the checks', 'memo: tests passed; next lint')
assert.match(sampleSeededPrompt, /\[Handoff from your predecessor/)
assert.match(sampleSeededPrompt, /memo: tests passed; next lint/)
assert.match(sampleSeededPrompt, /Current task:\ncontinue the checks$/)
assert.equal(buildWorkerPrompt('plain task', null), 'plain task')
assert.ok(MAX_HANDOFF_CHARS > 0)

// --- unified Host plugin --------------------------------------------------
const host = createHost()
const config = {
  command: 'opencode', model: DSF, timeoutMs: 0, maxOutputBytes: 12000, discoverModels: false,
  models: [{ id: DSF, label: 'DeepSeek V4.1 Flash 1214' }, { id: KIMI, label: 'Kimi K3.1 Pro' }],
}
const cleanup = await apply(host.ctx, config)
assert.equal(typeof cleanup, 'function')
assert.deepEqual([...host.globalCommands.keys()], ['opencode'], 'one human command, no internal marker commands')
assert.deepEqual([...host.tools.keys()].sort(), ['opencode_run'], 'main-model CLI tool registered')
const mainTool = host.tools.get('opencode_run')
assert.match(mainTool.description, /separate model\/account/)
assert.match(mainTool.description, /one OpenCode execution worker .* as a subprocess/)
assert.match(mainTool.description, /With the plugin switch ON, you have permission to delegate directly without asking only for substantive tasks that are worth the briefing, waiting, and review cost and whose deliverable and acceptance criteria are independently verifiable/)
assert.match(mainTool.description, /Otherwise handle the task directly in the main model, especially short questions and judgment calls/)
assert.match(mainTool.description, /explicit user request for your own judgment or no delegation overrides this permission/)
assert.match(mainTool.description, /Parallelize only genuinely independent qualifying workstreams: one qualifying lane is fine, and there is no requirement to maximize fan-out/)
assert.match(mainTool.description, /main model verifies key claims, edits, and tests before reporting/)
assert.match(mainTool.description, /retry only when a retry is likely to help; otherwise fall back directly to handling the task/)
assert.match(mainTool.description, /Apply the delegation policy in guidance/)
assert.match(mainTool.description, /structured terminal failure diagnostic/)
assert.match(mainTool.description, /persistent OpenCode worker session/)
assert.equal(mainTool.guidance.order, 'TOOL_SUBAGENT')
for (const phrase of [
  'plugin switch is ON',
  'permission to delegate directly without asking the user, but only when BOTH conditions hold',
  'substantial enough that briefing a worker, waiting for it, and reviewing its result is worth the overhead',
  'deliverable and acceptance criteria are independently verifiable',
  'If either condition fails, handle the task directly in the main model',
  'short questions, quick edits or lookups, and tasks requiring your own judgment, design, or security assessment',
  'If the user explicitly asks for your own judgment or says not to delegate, handle it directly; that overrides this permission',
  'Use OpenCode only for qualifying work',
  'Do not hand off short questions, conversational answers, judgment calls, or tasks whose success you could not check from the returned deliverable',
  'handling a non-qualifying task directly is the expected route',
  'Parallelize only genuinely independent qualifying work',
  'emit one opencode_run call per workstream in the SAME assistant message',
  'One qualifying lane is fine: a single worker call is the right choice for one qualifying task, and there is no quota or benefit in splitting artificially for maximum fan-out',
  'Keep requirements, acceptance criteria, worker briefs, final integration, and the user-facing reply in the main model',
  'Use delegate_to_opencode only for background/asynchronous work when listed',
  'distinct descriptions for independent jobs',
  'Workers remember only their own lane, not this conversation',
  'verify key claims, edits, and tests yourself rather than trusting worker output',
  'Recover proportionally',
  'Retry or continue the same lane — or adjust scope or lane — only when a retry is reasonably likely to address the diagnosed cause',
  'Otherwise fall back directly: handle the task yourself in the main model or use another suitable approach',
  'Retries are optional, not mandatory, and you do not need to prove worker incapacity before falling back',
  'Same-lane calls are serialized; different lanes run concurrently',
]) assert.ok(mainTool.guidance.text.includes(phrase), 'guidance mentions: ' + phrase)
assert.doesNotMatch(mainTool.guidance.text, /default and primary executor|only a last-resort fallback|Main-model execution is last-resort only|routing error|largest useful set of independent workstreams|N genuinely independent workstreams mean N parallel OpenCode workers|Fan out immediately|largest allowed wave|Recovery stays on OpenCode|not proof that OpenCode cannot solve|not substitutes for delegable OpenCode execution|silently absorb the work back|not valid reasons to bypass OpenCode|no OpenCode worker can perform it|genuinely unsuitable for delegation|binary decision gate|grunt work worth offloading|IF eligible|Prefer delegating|only when ALL of these are true/i, 'old default/mandatory-fanout/incapacity-recovery policy wording is gone')
assert.doesNotMatch(mainTool.description, /default and primary executor|last-resort|routing error|no OpenCode worker can perform it|unsuitable for delegation|fan out recovery/i, 'tool description no longer states the old routing policy')
assert.match(mainTool.guidance.retirement, /no longer applies/)
assert.equal(mainTool.isConcurrencySafe({ prompt: 'independent task', lane: 'research' }), true, 'DSH may schedule independent calls in parallel')
assert.deepEqual(mainTool.parameters.required, ['lane', 'prompt'])
assert.match(mainTool.parameters.properties.lane.description, /Same-lane calls reuse the same OpenCode session/)
assert.match(mainTool.parameters.properties.lane.description, /use distinct lanes only for genuinely independent workstreams; a single lane is fine/)
assert.match(mainTool.parameters.properties.prompt.description, /keeps its own lane history/)
assert.match(mainTool.parameters.properties.prompt.description, /does not see this conversation/)

// Repo-owned provider/package metadata carries the same routing policy.
const packageMetadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.match(packageMetadata.description, /switch is ON/)
assert.match(packageMetadata.description, /deliverable and acceptance criteria are independently verifiable/)
assert.match(packageMetadata.description, /one lane is fine; no forced fan-out/)
assert.match(packageMetadata.description, /verify key claims, edits, and tests/)
assert.match(packageMetadata.description, /falling back directly|fall back directly/)
assert.doesNotMatch(packageMetadata.description, /default and primary|until incapacity is established|keep failure recovery on OpenCode|fan out independent workstreams/i)
const localeEn = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
assert.match(localeEn.meta.description, /switch ON/)
assert.match(localeEn.meta.description, /deliverable and acceptance criteria are independently verifiable/)
assert.match(localeEn.meta.description, /one qualifying lane is fine; no forced fan-out/)
assert.match(localeEn.meta.description, /falling back directly/)
assert.doesNotMatch(localeEn.meta.description, /default and primary|until worker incapacity is established|Fan out independent workstreams/i)
const localeZh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
assert.match(localeZh.meta.description, /直接委派而无需询问/)
assert.match(localeZh.meta.description, /可独立验证/)
assert.match(localeZh.meta.description, /单个 lane 也完全可以/)
assert.match(localeZh.meta.description, /明确要求主模型自行判断或不委派/)
assert.doesNotMatch(localeZh.meta.description, /默认且首要|尽可能多的独立工作流|真正无能力/)
for (const [name, schema] of Object.entries(mainTool.output.schema.properties)) {
  const unsupported = Object.keys(schema).filter(key => !['type', 'description', 'title', 'default', 'examples'].includes(key))
  assert.deepEqual(unsupported, [], `DSH output schema annotation subset for ${name}`)
}
assert.equal(host.tools.get('opencode_run').parameters.properties.model, undefined, 'model is user-controlled, not a tool argument')
assert.ok(host.tools.get('opencode_run').parameters.properties.timeoutMs.minimum === 0)
assert.equal(host.tools.get('opencode_run').parameters.properties.timeoutMs.maximum, undefined, 'no 600-second schema ceiling')
assert.equal(host.providers.size, 1)
assert.ok(host.providers.has('opencode'))
assert.equal(host.providers.get('opencode').inheritsParentContext, false)
assert.equal(host.guards.size, 1)

const A = host.agent('A')
const B = host.agent('B')
let state = decode(host.effective(A))
assert.deepEqual(state, {
  v: 2, e: 1, m: DSF, mv: [DSF, KIMI],
  c: [[DSF, 'DeepSeek V4.1 Flash 1214'], [KIMI, 'Kimi K3.1 Pro']],
  ds: 'skipped', dn: 0, di: 0, de: null,
})
assert.equal(A.scopedCommands.size, 0, 'default-state agent reads the global descriptor')

// Tool call on default state uses configured default model and installs no timer.
let result = await host.tools.get('opencode_run').execute({ lane: 'research', prompt: '  hello  ' }, { agent: A, signal: new AbortController().signal })
assert.equal(result.output, 'stub-output')
assert.equal(result.timedOut, false)
assert.equal(result.lane, 'research')
assert.equal(result.workerGeneration, 1)
assert.equal(result.contextTokens, 105)
assert.equal(result.rotationPending, false)
assert.equal(host.delays.length, 0, 'timeoutMs=0 installs no timer at all')
assert.deepEqual(host.spawns.at(-1).argv, [EXE, 'run', '--format', 'json', '--model', DSF, '--title', 'DSH worker: research', '--archived', 'hello'])
assert.equal(host.spawns.at(-1).cwd, WORK)
const firstJob = [...host.jobRecords.values()].at(-1)
await firstJob.settled
assert.equal(firstJob.kind, 'opencode')
assert.equal(firstJob.owner, 'A')
assert.match(firstJob.label, /OpenCode 委派 · research · DeepSeek V4\.1 Flash 1214/)
assert.equal(firstJob.status, 'completed')
assert.match(firstJob.detail, /委派完成：research/)
assert.equal(firstJob.progress, undefined, 'live progress clears on settlement')
assert.equal(firstJob.output, 'stub-output')
assert.equal(firstJob.awaitedBeforeSettlement, true, 'foreground collection suppresses duplicate job notices')
assert.ok(firstJob.progressHistory.some(line => line.includes('正在委派到 OpenCode CLI · research')))

// Relative cwd is resolved from the Agent Session directory, not the Host process cwd.
result = await host.tools.get('opencode_run').execute(
  { lane: 'cwd-relative', prompt: 'relative cwd', cwd: 'nested/work' },
  { agent: A, signal: new AbortController().signal },
)
assert.equal(host.spawns.at(-1).cwd, resolvePath(WORK, 'nested', 'work'))
await [...host.jobRecords.values()].at(-1).settled

// Explicit long timeout is preserved exactly, including values above the old 600 s cap.
result = await host.tools.get('opencode_run').execute({ prompt: 'long', timeoutMs: 650000 }, { agent: A, signal: new AbortController().signal })
assert.equal(result.timedOut, false)
assert.deepEqual(host.delays, [650000])
host.delays.length = 0
result = await host.tools.get('opencode_run').execute({ prompt: 'zero wins over config', timeoutMs: 0 }, { agent: A, signal: new AbortController().signal })
assert.equal(host.delays.length, 0)
result = await host.tools.get('opencode_run').execute({ prompt: 'very long', timeoutMs: 9e15 }, { agent: A, signal: new AbortController().signal })
assert.deepEqual(host.delays, [MAX_TIMER_MS])
host.delays.length = 0

const guard = [...host.guards][0]
assert.equal(guard({ name: 'opencode_run', agent: A }), undefined)
assert.equal(guard({ name: 'opencode_run', agent: B }), undefined)

// OFF on A: hidden immediately, guard denies both old declarations, B stays on.
result = await host.command(A, ' off')
assert.equal(result.kind, 'success')
assert.match(result.text, /已关闭/)
assert.match(result.text, /opencode_run 已隐藏/)
assert.match(result.text, /delegate_to_opencode 已隐藏/)
assert.match(result.text, /DeepSeek V4\.1 Flash 1214/)
assert.deepEqual(host.getAll(A).map(x => x.name), ['read', 'bash', 'subagent'])
assert.deepEqual(host.getAll(B).map(x => x.name), TOOL_NAMES)
assert.match(guard({ name: 'opencode_run', agent: A }), /OpenCode/)
assert.match(guard({ name: 'delegate_to_opencode', agent: A }), /OpenCode/)
assert.equal(guard({ name: 'read', agent: A }), undefined)
assert.equal(guard({ name: 'delegate_to_opencode', agent: B }), undefined)
state = decode(host.effective(A))
assert.equal(state.e, 0); assert.equal(state.m, DSF)
assert.equal(A.restrictions.length, 1); assert.equal(B.restrictions.length, 0)

// The internal entry points enforce the same OFF state even when a caller
// bypasses the visible-tool guard (or wins a race with the switch).
const beforeOffAttempts = host.spawns.length
await assert.rejects(
  host.tools.get('opencode_run').execute({ prompt: 'while off' }, { agent: A, signal: new AbortController().signal }),
  error => /OpenCode 已在当前会话关闭/.test(error.message),
)
await assert.rejects(
  host.providers.get('opencode').start({ parent: A, prompt: [{ type: 'text', text: 'while off' }], cwd: WORK, signal: new AbortController().signal }),
  error => /OpenCode 已在当前会话关闭/.test(error.message),
)
assert.equal(host.spawns.length, beforeOffAttempts, 'OFF starts no CLI through direct tool/provider entry points')

// Idempotent OFF does not stack restrictions or override registrations.
result = await host.command(A, ' off')
assert.equal(result.kind, 'success')
assert.equal(A.restrictions.length, 1)
assert.equal(A.scopedCommands.size, 1)

// Choose Kimi while A is OFF: model changes without re-enabling or stacking restrictions.
result = await host.command(A, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.match(result.text, /Kimi K3\.1 Pro/)
assert.match(result.text, /opencode_run 已隐藏/)
state = decode(host.effective(A))
assert.equal(state.e, 0); assert.equal(state.m, KIMI)
assert.equal(A.restrictions.length, 1)
assert.equal(B.restrictions.length, 0)

// Unknown model is rejected without mutating state; listing works.
result = await host.command(A, ' model opencode-go/not-real')
assert.equal(result.kind, 'error'); assert.match(result.text, /未知或未启用/)
assert.equal(decode(host.effective(A)).m, KIMI)
result = await host.command(A, ' model')
assert.equal(result.kind, 'success'); assert.match(result.text, /Kimi K3\.1 Pro/); assert.match(result.text, new RegExp(DSF.replaceAll('.', '\\.')))

// ON on A keeps the selected Kimi model and restores both tools.
result = await host.command(A, ' on')
assert.equal(result.kind, 'success')
assert.match(result.text, /已开启/); assert.match(result.text, /Kimi K3\.1 Pro/); assert.match(result.text, /opencode_run 可用/)
state = decode(host.effective(A))
assert.equal(state.e, 1); assert.equal(state.m, KIMI)
assert.equal(A.restrictions.length, 0)
assert.deepEqual(host.getAll(A).map(x => x.name), TOOL_NAMES)
assert.equal(guard({ name: 'opencode_run', agent: A }), undefined)

// The selected model reaches BOTH main-model CLI tool and external provider argv for A, not B.
result = await host.tools.get('opencode_run').execute({ prompt: 'use selected' }, { agent: A, signal: new AbortController().signal })
assertRunCall(host.spawns.at(-1).argv, { model: KIMI, prompt: 'use selected' })
result = await host.tools.get('opencode_run').execute({ prompt: 'use default' }, { agent: B, signal: new AbortController().signal })
assertRunCall(host.spawns.at(-1).argv, { model: DSF, prompt: 'use default' })
let run = await host.providers.get('opencode').start({ parent: A, prompt: [{ type: 'text', text: 'delegated' }], cwd: WORK, signal: new AbortController().signal })
const delegatedA = await run.result
assert.equal(delegatedA.stopReason, 'completed')
assert.equal(delegatedA.output[0].text, 'stub-output')
assertRunCall(host.spawns.at(-1).argv, { model: KIMI, prompt: 'delegated' })
const backgroundJobA = [...host.jobRecords.values()].at(-1)
await backgroundJobA.settled
assert.match(backgroundJobA.label, /OpenCode 后台委派 · background · Kimi K3\.1 Pro/)
assert.equal(backgroundJobA.status, 'completed')
assert.equal(backgroundJobA.owner, 'A')
assert.equal(backgroundJobA.awaitedBeforeSettlement, true)
assert.ok(backgroundJobA.progressHistory.some(line => line.includes('正在委派到 OpenCode CLI · background')))
run = await host.providers.get('opencode').start({ parent: B, prompt: [{ type: 'text', text: 'delegated' }], cwd: WORK, signal: new AbortController().signal })
assert.equal((await run.result).stopReason, 'completed')
assertRunCall(host.spawns.at(-1).argv, { model: DSF, prompt: 'delegated' })
await run.dispose()

// Selecting the default model while ON returns A to the shared default descriptor.
result = await host.command(A, ' model ' + DSF)
assert.equal(result.kind, 'success')
assert.equal(A.scopedCommands.size, 0)
assert.equal(decode(host.effective(A)).m, DSF)
assert.equal(decode(host.effective(A)).e, 1)
assert.equal(host.globalCommands.size, 1, 'global command untouched by per-agent overrides')

// Toggle without arguments on B, then isolate again.
result = await host.command(B, '')
assert.equal(result.kind, 'success'); assert.match(result.text, /已关闭/)
assert.equal(decode(host.effective(B)).e, 0)
assert.equal(decode(host.effective(A)).e, 1)
result = await host.command(B, ' toggle')
assert.equal(result.kind, 'success'); assert.match(result.text, /已开启/)
assert.equal(B.scopedCommands.size, 0)
result = await host.command(B, ' nope')
assert.equal(result.kind, 'error'); assert.match(result.text, /用法/)

// Doctor works even with discovery disabled and reports the actual probe output/policy.
host.delays.length = 0
result = await host.command(A, ' doctor')
assert.equal(result.kind, 'success')
assert.match(result.text, /CLI：opencode ✓ opencode-stub-9\.9\.9/)
assert.match(result.text, /模型发现：已关闭/)
assert.match(result.text, /超时：不限时/)
assert.match(result.text, /Worker：.*400000 tokens.*handoff/)
assert.match(result.text, /Worker：同一 Host 生命周期内按 Agent \+ lane \+ cwd \+ model/)
assert.match(result.text, /状态持久性：.*live Host 内存.*Host 重启.*archived 会话.*不再引用也不会自动删除/)
assert.match(result.text, /手工清理：.*opencode session delete <sessionID>.*同时删除子会话/)
assert.match(result.text, /opencode session list.*未说明能列出 archived 会话.*不提供孤儿会话发现或批量清理入口/)
assert.deepEqual(host.delays, [5000], 'doctor version probe has its own bounded timeout')
host.delays.length = 0

// Missing CLI gives an actionable, portable error instead of a bare ENOENT.
host.setResolveFailure(new Error('subprocess-local: command "opencode" was not found on PATH'))
const spawnFailed = await dshToolResult(
  host.tools.get('opencode_run'),
  { prompt: 'x' },
  { agent: A, signal: new AbortController().signal },
)
const launchFailureJob = [...host.jobRecords.values()].at(-1)
await launchFailureJob.settled
assert.equal(spawnFailed.isError, true)
assert.equal(spawnFailed.error.failureKind, 'spawn')
assert.equal(spawnFailed.error.code, 'OPENCODE_SPAWN_FAILED')
assert.equal(spawnFailed.error.started, false)
assert.equal(spawnFailed.error.timeoutMs, 0)
const spawnDiagnostic = spawnFailed.content[0].text
for (const expected of [
  '失败类型：spawn（CLI 启动失败）',
  `jobId：${launchFailureJob.id}`,
  'lane：general',
  'timeoutMs：0',
  '是否已启动 CLI：否',
  '已运行时长：',
  '启动错误：',
  '无法启动 OpenCode CLI',
  'command="opencode"',
  'not found on PATH',
]) assert.ok(spawnDiagnostic.includes(expected), 'spawn diagnostic includes: ' + expected)
assert.equal(launchFailureJob.status, 'failed')
assert.match(launchFailureJob.detail, /^委派失败（spawn）：.*无法启动 OpenCode CLI/)
assert.equal(launchFailureJob.awaitedBeforeSettlement, true)
assert.equal(launchFailureJob.output, spawnDiagnostic)
host.setResolveFailure(null)

// Positive configured timeout > old cap is honored, and explicit tool timeout 0 disables it.
const configuredHost = createHost()
const cleanupConfigured = await apply(configuredHost.ctx, { ...config, timeoutMs: 700000 })
const C = configuredHost.agent('C')
await configuredHost.tools.get('opencode_run').execute({ prompt: 'config timeout' }, { agent: C, signal: new AbortController().signal })
assert.deepEqual(configuredHost.delays, [700000])
configuredHost.delays.length = 0
await configuredHost.tools.get('opencode_run').execute({ prompt: 'unlimited override', timeoutMs: 0 }, { agent: C, signal: new AbortController().signal })
assert.equal(configuredHost.delays.length, 0)
await cleanupConfigured()
configuredHost.restore()

// --- delegation visibility: failures and queue admission ------------------
const failedHost = createHost({ runExitCode: 3, runText: 'boom from OpenCode' })
const cleanupFailed = await apply(failedHost.ctx, { ...config, discoverModels: false })
const FAIL = failedHost.agent('F')
const failedTool = await dshToolResult(failedHost.tools.get('opencode_run'), { lane: 'broken', prompt: 'will fail' }, { agent: FAIL, signal: new AbortController().signal })
assert.equal(failedTool.isError, true)
assert.equal(failedTool.error.terminal.exitCode, 3)
assert.equal(failedTool.error.terminal.failureKind, 'nonzero')
assert.match(failedTool.content[0].text, /失败类型：nonzero/)
assert.match(failedTool.content[0].text, /已运行时长：\d+ms/)
assert.match(failedTool.content[0].text, /boom from OpenCode/)
const failedJob = [...failedHost.jobRecords.values()].at(-1)
await failedJob.settled
assert.equal(failedJob.status, 'failed')
assert.equal(failedJob.exitCode, 3)
assert.match(failedJob.detail, /^委派失败（nonzero）：OpenCode CLI 退出码 3/)
assert.match(failedJob.output, /partial assistant text.*\nboom from OpenCode/s)
assert.equal(failedJob.awaitedBeforeSettlement, true)
const failedBackground = await failedHost.providers.get('opencode').start({
  parent: FAIL, label: 'nightly audit', prompt: [{ type: 'text', text: 'background failure' }], cwd: WORK, signal: new AbortController().signal,
})
const failedBackgroundResult = await failedBackground.result
assert.equal(failedBackgroundResult.stopReason, 'error')
assert.match(failedBackgroundResult.diagnostic, /boom from OpenCode/)
const failedBackgroundJob = [...failedHost.jobRecords.values()].at(-1)
await failedBackgroundJob.settled
assert.match(failedBackgroundJob.label, /OpenCode 后台委派 · nightly-audit/)
assert.equal(failedBackgroundJob.status, 'failed')
assert.match(failedBackgroundJob.detail, /退出码 3/)
await cleanupFailed()
failedHost.restore()

const fullHost = createHost()
const cleanupFull = await apply(fullHost.ctx, { ...config, discoverModels: false })
const G = fullHost.agent('G')
fullHost.jobs.start = () => { throw new Error('capacity full') }
const spawnsBeforeFull = fullHost.spawns.length
await assert.rejects(
  fullHost.tools.get('opencode_run').execute({ lane: 'no-slot', prompt: 'must not launch' }, { agent: G, signal: new AbortController().signal }),
  error => /OpenCode 委派状态登记失败：capacity full/.test(error.message),
)
assert.equal(fullHost.spawns.length, spawnsBeforeFull, 'no invisible CLI starts when the DSH job cannot be registered')
await cleanupFull()
fullHost.restore()

// --- startup discovery / availability / doctor ---------------------------
const GLM = 'opencode-go/glm-5.4'
const discoveredHost = createHost({
  modelsOutput: '\u001b[0mopencode-go/deepseek-v4.1-flash\nopencode-go/kimi-k3.1-pro\nopencode-go/brand-new-model\n',
  versionOutput: 'opencode 9.9.9-discovery\n',
})
const cleanupDiscovered = await apply(discoveredHost.ctx, {
  ...config,
  discoverModels: true,
  includeDiscovered: true,
  discoveryTimeoutMs: 4321,
  models: [{ id: DSF, label: 'DeepSeek V4.1 Flash 1214' }, { id: KIMI, label: 'Kimi K3.1 Pro' }, { id: GLM, label: 'GLM-5.4' }],
})
const D = discoveredHost.agent('D')
const ds = decode(discoveredHost.effective(D))
assert.deepEqual(ds.c, [
  [DSF, 'DeepSeek V4.1 Flash 1214', 1],
  [KIMI, 'Kimi K3.1 Pro', 1],
  [GLM, 'GLM-5.4', 0],
  ['opencode-go/brand-new-model', 'brand-new-model', 1],
])
assert.deepEqual(ds.mv, [DSF, KIMI, GLM], 'only explicit config models are visible initially')
assert.equal(discoveredHost.spawns[0].argv[1], 'models', 'discovery used opencode models')
assert.deepEqual(discoveredHost.delays, [4321], 'discovery probe timeout is bounded')
discoveredHost.delays.length = 0
result = await discoveredHost.command(D, ' model ' + GLM)
assert.equal(result.kind, 'error'); assert.match(result.text, /不在本机/)
assert.equal(decode(discoveredHost.effective(D)).m, DSF, 'unavailable model choice did not mutate state')
result = await discoveredHost.command(D, ' model opencode-go/brand-new-model')
assert.equal(result.kind, 'error'); assert.match(result.text, /未在菜单显示/)
assert.equal(decode(discoveredHost.effective(D)).m, DSF, 'hidden model cannot be selected')
result = await discoveredHost.command(D, ' show opencode-go/brand-new-model')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 4\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI, GLM, 'opencode-go/brand-new-model'])
result = await discoveredHost.command(D, ' model opencode-go/brand-new-model')
assert.equal(result.kind, 'success'); assert.match(result.text, /brand-new-model/)
assert.equal(decode(discoveredHost.effective(D)).m, 'opencode-go/brand-new-model')
result = await discoveredHost.command(D, ' doctor')
assert.equal(result.kind, 'success')
assert.match(result.text, /opencode 9\.9\.9-discovery/)
assert.match(result.text, /本机 OpenCode 提供 3 个模型；模型目录 4 项，当前菜单显示 4 项/)
assert.match(result.text, /本机不可用：opencode-go\/glm-5\.4/)

// Visibility settings narrow the calling menu but never hide the active model.
result = await discoveredHost.command(D, ' hide ' + DSF)
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 3\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [KIMI, GLM, 'opencode-go/brand-new-model'])
result = await discoveredHost.command(D, ' hide opencode-go/brand-new-model')
assert.equal(result.kind, 'error'); assert.match(result.text, /当前调用模型/)
assert.equal(decode(discoveredHost.effective(D)).m, 'opencode-go/brand-new-model')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [KIMI, GLM, 'opencode-go/brand-new-model'])
result = await discoveredHost.command(D, ' model ' + DSF)
assert.equal(result.kind, 'error'); assert.match(result.text, /未在菜单显示/)
result = await discoveredHost.command(D, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(decode(discoveredHost.effective(D)).m, KIMI)
result = await discoveredHost.command(D, ' visible default')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 3\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI, GLM])
result = await discoveredHost.command(D, ' visible all')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 3\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI, 'opencode-go/brand-new-model'], 'all includes available models only')
result = await discoveredHost.command(D, ' show ' + GLM)
assert.equal(result.kind, 'error'); assert.match(result.text, /当前不可用/)
result = await discoveredHost.command(D, ' visible ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI], 'bulk visibility keeps the active model')
result = await discoveredHost.command(D, ' visible opencode-go/missing')
assert.equal(result.kind, 'error'); assert.match(result.text, /未知的 OpenCode 模型/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI])
result = await discoveredHost.command(D, ' hide ' + KIMI)
assert.equal(result.kind, 'error'); assert.match(result.text, /当前调用模型/)
result = await discoveredHost.command(D, ' hide ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [KIMI])
result = await discoveredHost.command(D, ' visible reset')
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI, GLM], 'reset restores explicit defaults')
await cleanupDiscovered()
discoveredHost.restore()

// --- discovery failure, background retry scheduling, and manual refresh ----
const discoverOptions = {
  modelsOutput: 'not a model id\n',
  versionOutput: 'opencode 9.9.9-refresh\n',
}
const refreshHost = createHost(discoverOptions)
const cleanupRefresh = await apply(refreshHost.ctx, {
  ...config,
  discoverModels: true,
  includeDiscovered: true,
  discoveryTimeoutMs: 1234,
  models: [{ id: DSF, label: 'DeepSeek V4.1 Flash 1214' }, { id: KIMI, label: 'Kimi K3.1 Pro' }],
})
const RF = refreshHost.agent('RF')
const RF_OFF = refreshHost.agent('RF-OFF')
let refreshState = decode(refreshHost.effective(RF))
assert.equal(refreshState.ds, 'failed')
assert.match(refreshState.de, /未返回任何可用模型/)
assert.equal(refreshState.di, 1)
assert.equal(refreshState.dn, 0)
assert.equal(refreshState.c.length, 2)
assert.ok(refreshHost.delays.includes(1234), 'bounded discovery timeout')
assert.ok(refreshHost.delays.includes(2000), 'failed discovery schedules a background retry')
assert.equal(refreshHost.spawns.filter(spec => spec.argv[1] === 'models').length, 1)

// Leave one Agent with a scoped descriptor before the catalog changes.
result = await refreshHost.command(RF_OFF, ' off')
assert.equal(result.kind, 'success')
assert.match(result.text, /模型发现失败.*\/opencode refresh/)
assert.equal(decode(refreshHost.effective(RF_OFF)).ds, 'failed')

// The CLI recovers; manual refresh rebuilds the catalog and both descriptor surfaces.
discoverOptions.modelsOutput = `${DSF}\n${KIMI}\nopencode-go/refreshed-model\n`
result = await refreshHost.command(RF, ' refresh')
assert.equal(result.kind, 'success')
assert.match(result.text, /本机 OpenCode 提供 3 个模型；模型目录 3 项/)
refreshState = decode(refreshHost.effective(RF))
assert.equal(refreshState.ds, 'ok')
assert.equal(refreshState.dn, 3)
assert.equal(refreshState.de, null)
assert.deepEqual(refreshState.c, [
  [DSF, 'DeepSeek V4.1 Flash 1214', 1],
  [KIMI, 'Kimi K3.1 Pro', 1],
  ['opencode-go/refreshed-model', 'refreshed-model', 1],
])
const scopedAfterRefresh = decode(refreshHost.effective(RF_OFF))
assert.equal(scopedAfterRefresh.e, 0, 'non-default Agent state survives descriptor refresh')
assert.equal(scopedAfterRefresh.ds, 'ok')
assert.equal(scopedAfterRefresh.c.length, 3, 'scoped shadow receives the refreshed catalog')

result = await refreshHost.command(RF, ' show opencode-go/refreshed-model')
assert.equal(result.kind, 'success')
assert.ok(decode(refreshHost.effective(RF)).mv.includes('opencode-go/refreshed-model'))

// Refresh never duplicates entries; a model removed from the CLI stays visible but unavailable.
discoverOptions.modelsOutput = `${DSF}\n${KIMI}\n`
result = await refreshHost.command(RF, ' refresh')
assert.equal(result.kind, 'success')
refreshState = decode(refreshHost.effective(RF))
assert.equal(refreshState.ds, 'ok')
assert.equal(refreshState.dn, 2)
assert.equal(refreshState.c.filter(pair => pair[0] === 'opencode-go/refreshed-model').length, 1)
assert.equal(refreshState.c.find(pair => pair[0] === 'opencode-go/refreshed-model')[2], 0)
assert.ok(refreshState.mv.includes('opencode-go/refreshed-model'), 'current visibility is preserved with an unavailable marker')

await cleanupRefresh()
assert.equal(refreshHost.globalCommands.size, 0)
assert.equal(RF_OFF.scopedCommands.size, 0)
assert.equal(refreshHost.tools.size, 0)
assert.equal(refreshHost.providers.size, 0)
refreshHost.restore()

// Leave non-default state on both agents, then verify teardown is complete.
await host.command(A, ' off')
await host.command(B, ' model ' + KIMI)
assert.equal(A.scopedCommands.size, 1); assert.equal(B.scopedCommands.size, 1)
await cleanup()
assert.equal(host.globalCommands.size, 0)
assert.equal(host.tools.size, 0)
assert.equal(host.providers.size, 0)
assert.equal(host.guards.size, 0)
assert.equal(A.restrictions.length, 0); assert.equal(A.scopedCommands.size, 0)
assert.equal(B.restrictions.length, 0); assert.equal(B.scopedCommands.size, 0)
host.restore()

// --- concurrent state commands are serialized against the latest state ----
const raceHost = createHost()
const cleanupRace = await apply(raceHost.ctx, { ...config, discoverModels: false })
const R = raceHost.agent('R')
const modelThenOff = await Promise.all([
  raceHost.command(R, ' model ' + KIMI),
  raceHost.command(R, ' off'),
])
assert.deepEqual(modelThenOff.map(item => item.kind), ['success', 'success'])
assert.deepEqual({ e: decode(raceHost.effective(R)).e, m: decode(raceHost.effective(R)).m }, { e: 0, m: KIMI })
assert.equal(R.restrictions.length, 1)
assert.equal(R.scopedCommands.size, 1)

// Starting from enabled, an off racing with model selection must stay off.
const RS = raceHost.agent('RS')
const offThenModel = await Promise.all([
  raceHost.command(RS, ' off'),
  raceHost.command(RS, ' model ' + KIMI),
])
assert.deepEqual(offThenModel.map(item => item.kind), ['success', 'success'])
assert.deepEqual({ e: decode(raceHost.effective(RS)).e, m: decode(raceHost.effective(RS)).m }, { e: 0, m: KIMI })
await cleanupRace()
raceHost.restore()

// --- OFF/teardown abort live runs without affecting other Agents -----------
const tick = () => new Promise(resolve => setImmediate(resolve))
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }))
const inflightHost = createHost({ manualRuns: true })
const cleanupInflight = await apply(inflightHost.ctx, { ...config, discoverModels: false })
const X = inflightHost.agent('X')
const Y = inflightHost.agent('Y')

// A main-model tool run is aborted when its Agent is switched OFF.
const toolOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'x long tool' },
  { agent: X, signal: new AbortController().signal },
))
await tick()
const xToolChild = inflightHost.runs.find(run => run.spec.argv.includes('x long tool'))
assert.ok(xToolChild, 'tool run spawned')
assert.equal(xToolChild.spec.signal.aborted, false)
result = await inflightHost.command(X, ' off')
assert.equal(result.kind, 'success')
assert.equal(xToolChild.spec.signal.aborted, true, 'OFF aborts the running tool CLI')
const stoppedTool = await toolOutcome
assert.equal(stoppedTool.ok, false)
assert.match(stoppedTool.error.message, /正在运行的 CLI 调用已中止/)
const cancelledToolJob = [...inflightHost.jobRecords.values()].at(-1)
await cancelledToolJob.settled
assert.equal(stoppedTool.error.failureKind, 'cancel')
assert.equal(stoppedTool.error.code, 'OPENCODE_CANCELLED')
assert.equal(stoppedTool.error.started, true)
assert.equal(stoppedTool.error.jobId, cancelledToolJob.id)
assert.ok(stoppedTool.error.message.includes('失败类型：cancel（取消）'))
assert.ok(stoppedTool.error.message.includes(`jobId：${cancelledToolJob.id}`))
assert.ok(stoppedTool.error.message.includes('是否已启动 CLI：是'))
assert.ok(stoppedTool.error.message.includes('已运行时长：'))
assert.equal(cancelledToolJob.status, 'killed')
assert.match(cancelledToolJob.detail, /已停止（cancel）：OpenCode 已在当前会话关闭/)
assert.equal(cancelledToolJob.output, stoppedTool.error.message)
assert.equal(cancelledToolJob.progress, undefined)
assert.equal(cancelledToolJob.awaitedBeforeSettlement, true)

// An external-provider run is also aborted and resolves as aborted.
result = await inflightHost.command(X, ' on')
assert.equal(result.kind, 'success')
const providerRun = await inflightHost.providers.get('opencode').start({
  parent: X,
  prompt: [{ type: 'text', text: 'x long provider' }],
  cwd: WORK,
  signal: new AbortController().signal,
})
await tick()
const xProviderChild = inflightHost.runs.find(run => run.spec.argv.includes('x long provider'))
assert.ok(xProviderChild, 'provider run spawned')
result = await inflightHost.command(X, ' off')
assert.equal(result.kind, 'success')
assert.equal(xProviderChild.spec.signal.aborted, true, 'OFF aborts the running provider CLI')
const stoppedProvider = await providerRun.result
assert.equal(stoppedProvider.stopReason, 'aborted')
assert.match(stoppedProvider.diagnostic, /正在运行的 CLI 调用已中止/)
assert.equal(stoppedProvider.output[0].text, stoppedProvider.diagnostic)
const cancelledProviderJob = [...inflightHost.jobRecords.values()].at(-1)
await cancelledProviderJob.settled
assert.equal(cancelledProviderJob.status, 'killed')
assert.match(cancelledProviderJob.detail, /OpenCode 已在当前会话关闭/)
assert.equal(cancelledProviderJob.output, stoppedProvider.diagnostic)
await providerRun.dispose()

// One Agent can own several live calls at once when they use distinct lanes
// (the tool is concurrency-safe); results settle independently and OFF still
// cancels the remainder.
result = await inflightHost.command(X, ' on')
assert.equal(result.kind, 'success')
const parallelAOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { lane: 'parallel-a', prompt: 'x parallel a' },
  { agent: X, signal: new AbortController().signal },
))
const parallelBOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { lane: 'parallel-b', prompt: 'x parallel b' },
  { agent: X, signal: new AbortController().signal },
))
await tick()
const parallelA = inflightHost.runs.find(run => run.spec.argv.includes('x parallel a'))
const parallelB = inflightHost.runs.find(run => run.spec.argv.includes('x parallel b'))
assert.ok(parallelA && parallelB, 'two independent calls of one Agent are both live')
assert.notEqual(parallelA.spec.signal, parallelB.spec.signal, 'each call has its own process signal')
parallelA.finish(0)
const completedA = await parallelAOutcome
assert.equal(completedA.ok, true)
assert.equal(completedA.value.output, 'stub-output')
assert.equal(parallelB.spec.signal.aborted, false, 'finishing A leaves B running')
result = await inflightHost.command(X, ' off')
assert.equal(result.kind, 'success')
assert.equal(parallelB.spec.signal.aborted, true, 'OFF cancels the remaining parallel call')
const stoppedB = await parallelBOutcome
assert.equal(stoppedB.ok, false)
assert.match(stoppedB.error.message, /正在运行的 CLI 调用已中止/)

// Turning X OFF never aborts Y's live call, and a completed Y call is normal.
result = await inflightHost.command(X, ' on')
assert.equal(result.kind, 'success')
const xAgainOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'x again' },
  { agent: X, signal: new AbortController().signal },
))
const yOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'y work' },
  { agent: Y, signal: new AbortController().signal },
))
await tick()
const xAgainChild = inflightHost.runs.find(run => run.spec.argv.includes('x again'))
const yChild = inflightHost.runs.find(run => run.spec.argv.includes('y work'))
assert.ok(xAgainChild && yChild, 'both Agents spawned')
result = await inflightHost.command(X, ' off')
assert.equal(result.kind, 'success')
assert.equal(xAgainChild.spec.signal.aborted, true, 'X run aborted')
assert.equal(yChild.spec.signal.aborted, false, 'Y run is isolated from X OFF')
const stoppedXAgain = await xAgainOutcome
assert.equal(stoppedXAgain.ok, false)
assert.match(stoppedXAgain.error.message, /正在运行的 CLI 调用已中止/)
yChild.finish(0)
const completedY = await yOutcome
assert.equal(completedY.ok, true)
assert.equal(completedY.value.exitCode, 0)
assert.equal(completedY.value.output, 'stub-output')

// Disposing a live Agent aborts its own active run.
const Z = inflightHost.agent('Z')
const zOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'z disposed' },
  { agent: Z, signal: new AbortController().signal },
))
await tick()
const zChild = inflightHost.runs.find(run => run.spec.argv.includes('z disposed'))
assert.ok(zChild, 'Z run spawned')
inflightHost.handlers.get('agent/disposed')({ agent: Z })
assert.equal(zChild.spec.signal.aborted, true, 'agent/disposed aborts its live run')
const stoppedZ = await zOutcome
assert.equal(stoppedZ.ok, false)
assert.match(stoppedZ.error.message, /会话已销毁/)

// Plugin teardown aborts every remaining live run and blocks new starts.
const providerAfterCleanup = inflightHost.providers.get('opencode')
const toolAfterCleanup = inflightHost.tools.get('opencode_run')
const yLastOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'y teardown' },
  { agent: Y, signal: new AbortController().signal },
))
await tick()
const yLastChild = inflightHost.runs.find(run => run.spec.argv.includes('y teardown'))
assert.ok(yLastChild, 'Y teardown run spawned')
assert.equal(yLastChild.spec.signal.aborted, false)
await cleanupInflight()
assert.equal(yLastChild.spec.signal.aborted, true, 'plugin teardown aborts live runs')
const stoppedYLast = await yLastOutcome
assert.equal(stoppedYLast.ok, false)
assert.match(stoppedYLast.error.message, /插件已卸载/)
assert.equal(inflightHost.globalCommands.size, 0)
assert.equal(inflightHost.tools.size, 0)
assert.equal(inflightHost.providers.size, 0)
assert.equal(inflightHost.guards.size, 0)
assert.equal(inflightHost.handlers.size, 0)
await assert.rejects(
  providerAfterCleanup.start({ parent: Y, prompt: [{ type: 'text', text: 'after unload' }], cwd: WORK, signal: new AbortController().signal }),
  error => /OpenCode 插件已卸载/.test(error.message),
)
await assert.rejects(
  toolAfterCleanup.execute({ prompt: 'after unload' }, { agent: Y, signal: new AbortController().signal }),
  error => /OpenCode 插件已卸载/.test(error.message),
)
inflightHost.restore()

// --- persistent worker reuse, lane isolation, context rotation/handoff -----
const workerHost = createHost({
  runText(prompt, meta) {
    if (meta.isHandoff) return 'MEMO: suite is green; next inspect coverage gaps'
    if (prompt.includes('first tests')) return 'first result'
    if (prompt.includes('second tests')) return 'second result'
    if (prompt.includes('third tests')) return 'third result'
    if (prompt.includes('docs task')) return 'docs result'
    if (prompt.includes('provider first')) return 'provider one'
    if (prompt.includes('provider second')) return 'provider two'
    if (prompt.includes('provider other')) return 'provider other'
    return 'other result'
  },
  tokens(prompt, meta) {
    if (meta.isHandoff) return { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }
    if (prompt === 'first tests') return { input: 90, output: 15, reasoning: 0, cache: { read: 0, write: 0 } }
    return { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
  },
})
const cleanupWorkerHost = await apply(workerHost.ctx, { ...config, rotateAtTokens: 100 })
const W = workerHost.agent('W')

// First call opens an archived session for the workstream.
let workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'first tests' },
  { agent: W, signal: new AbortController().signal },
)
assert.equal(workerResult.output, 'first result')
assert.equal(workerResult.lane, 'tests')
assert.equal(workerResult.workerGeneration, 1)
assert.equal(workerResult.contextTokens, 105)
assert.equal(workerResult.rotationPending, true, 'context budget reached after first turn')
assert.equal(workerResult.rotated, false)
assert.deepEqual(workerHost.spawns[0].argv, [
  EXE, 'run', '--format', 'json', '--model', DSF, '--title', 'DSH worker: tests', '--archived', 'first tests',
])
assert.equal(workerHost.spawns[0].argv.includes('--session'), false)

// Reaching the budget does not pay for a handoff until the lane is used again.
assert.equal(workerHost.spawns.length, 1)

// Next task on the same lane: old session writes a memo, then a NEW session
// starts seeded with that memo; the main model receives only the final result.
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'second tests' },
  { agent: W, signal: new AbortController().signal },
)
assert.equal(workerHost.spawns.length, 3, 'rotation = handoff call + first call on new session')
const [, handoffSpawn, seededSpawn] = workerHost.spawns
assert.deepEqual(handoffSpawn.argv, [EXE, 'run', '--format', 'json', '--model', DSF, '--session', 'ses_stub_1', buildHandoffPrompt('tests')])
assert.equal(handoffSpawn.argv.includes('--archived'), false)
assert.equal(seededSpawn.argv.includes('--session'), false, 'successor opens a fresh OpenCode session')
assert.ok(seededSpawn.argv.includes('--archived'))
assert.equal(seededSpawn.argv[seededSpawn.argv.indexOf('--title') + 1], 'DSH worker: tests')
const seededPrompt = seededSpawn.argv.at(-1)
assert.match(seededPrompt, /^\[Handoff from your predecessor in this workstream\]/)
assert.match(seededPrompt, /MEMO: suite is green; next inspect coverage gaps/)
assert.match(seededPrompt, /Current task:\nsecond tests$/)
assert.equal(workerResult.output, 'second result')
assert.equal(workerResult.workerGeneration, 2)
assert.equal(workerResult.contextTokens, 25)
assert.equal(workerResult.rotationPending, false)
assert.equal(workerResult.handoffUsed, true)
assert.equal(workerResult.rotated, true)
assert.equal(workerResult.output.includes('MEMO'), false, 'handoff memo never enters the main-model result')

// The successor session is reused for the next task, without repeating the memo.
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'third tests' },
  { agent: W, signal: new AbortController().signal },
)
const continuedSpawn = workerHost.spawns.at(-1)
assert.deepEqual(continuedSpawn.argv, [EXE, 'run', '--format', 'json', '--model', DSF, '--session', 'ses_stub_2', 'third tests'])
assert.equal(workerResult.output, 'third result')
assert.equal(workerResult.workerGeneration, 2)
assert.equal(workerResult.handoffUsed, false)

// A different workstream gets its own worker/session, never the test lane.
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'Docs', prompt: 'docs task' },
  { agent: W, signal: new AbortController().signal },
)
const docsSpawn = workerHost.spawns.at(-1)
assert.equal(docsSpawn.argv.includes('--session'), false)
assert.equal(docsSpawn.argv[docsSpawn.argv.indexOf('--title') + 1], 'DSH worker: docs')
assert.equal(workerResult.lane, 'docs')
assert.equal(workerResult.output, 'docs result')

// External provider uses its model-authored label as the lane: same label
// reuses, a different label gets another session (and may run in parallel).
let workerProviderRun = await workerHost.providers.get('opencode').start({
  parent: W, label: 'Log Triage', prompt: [{ type: 'text', text: 'provider first' }], cwd: WORK, signal: new AbortController().signal,
})
assert.equal((await workerProviderRun.result).output[0].text, 'provider one')
const providerFirstSpawn = workerHost.spawns.at(-1)
assert.equal(providerFirstSpawn.argv.includes('--session'), false)
assert.equal(providerFirstSpawn.argv[providerFirstSpawn.argv.indexOf('--title') + 1], 'DSH worker: log-triage')
await workerProviderRun.dispose()
workerProviderRun = await workerHost.providers.get('opencode').start({
  parent: W, label: 'log triage', prompt: [{ type: 'text', text: 'provider second' }], cwd: WORK, signal: new AbortController().signal,
})
assert.equal((await workerProviderRun.result).output[0].text, 'provider two')
const providerSecondSpawn = workerHost.spawns.at(-1)
const providerSession = providerSecondSpawn.argv[providerSecondSpawn.argv.indexOf('--session') + 1]
assert.match(providerSession, /^ses_stub_/)
assert.equal(providerSecondSpawn.argv.at(-1), 'provider second')
await workerProviderRun.dispose()
workerProviderRun = await workerHost.providers.get('opencode').start({
  parent: W, label: 'lint sweep', prompt: [{ type: 'text', text: 'provider other' }], cwd: WORK, signal: new AbortController().signal,
})
assert.equal((await workerProviderRun.result).output[0].text, 'provider other')
const providerOtherSpawn = workerHost.spawns.at(-1)
assert.equal(providerOtherSpawn.argv.includes('--session'), false)
assert.notEqual(providerOtherSpawn.argv[providerOtherSpawn.argv.indexOf('--title') + 1], 'DSH worker: log-triage')
await workerProviderRun.dispose()

await cleanupWorkerHost()
workerHost.restore()

// --- failed model handoff falls back to a bounded mechanical record --------
const fallbackHost = createHost({
  runText(prompt, meta) {
    if (meta.isHandoff) return ''
    if (prompt.includes('fallback two')) return 'beta result'
    if (prompt.includes('fallback one')) return 'alpha result'
    return 'other result'
  },
  tokens(prompt, meta) {
    if (meta.isHandoff) return { input: 200, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    if (prompt === 'fallback one') return { input: 120, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
    return { input: 30, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
  },
})
const cleanupFallback = await apply(fallbackHost.ctx, { ...config, rotateAtTokens: 100 })
const F = fallbackHost.agent('F')
let fallbackResult = await fallbackHost.tools.get('opencode_run').execute(
  { lane: 'ops', prompt: 'fallback one' },
  { agent: F, signal: new AbortController().signal },
)
assert.equal(fallbackResult.rotationPending, true)
assert.equal(fallbackResult.workerGeneration, 1)
fallbackResult = await fallbackHost.tools.get('opencode_run').execute(
  { lane: 'ops', prompt: 'fallback two' },
  { agent: F, signal: new AbortController().signal },
)
assert.equal(fallbackHost.spawns.length, 3, 'handoff attempt still rotates when the model returns no memo')
assert.equal(fallbackHost.spawns[1].argv.at(-1), buildHandoffPrompt('ops'))
const fallbackSeededPrompt = fallbackHost.spawns[2].argv.at(-1)
assert.match(fallbackSeededPrompt, /\[Mechanical handoff fallback\]/)
assert.match(fallbackSeededPrompt, /Earlier task: fallback one/)
assert.match(fallbackSeededPrompt, /Earlier result: alpha result/)
assert.match(fallbackSeededPrompt, /Current task:\nfallback two$/)
assert.equal(fallbackResult.output, 'beta result')
assert.equal(fallbackResult.workerGeneration, 2)
assert.equal(fallbackResult.handoffUsed, true)
await cleanupFallback()
fallbackHost.restore()

// --- same-lane calls are serialized; different lanes already ran together --
const queueHost = createHost({ manualRuns: true })
const cleanupQueue = await apply(queueHost.ctx, { ...config })
const Q = queueHost.agent('Q')
const queueFirst = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'queue first' },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
const queueSecond = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'queue second' },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
assert.equal(queueHost.runs.length, 1, 'same-lane follower waits instead of opening a second session')
const queueFirstChild = queueHost.runs[0]
queueFirstChild.finish(0)
const queueFirstResult = await queueFirst
assert.equal(queueFirstResult.ok, true)
assert.equal(queueFirstResult.value.output, 'stub-output')
await tick()
assert.equal(queueHost.runs.length, 2, 'follower starts after the same-lane predecessor settles')
const queueSecondChild = queueHost.runs[1]
assert.equal(queueSecondChild.spec.argv[queueSecondChild.spec.argv.indexOf('--session') + 1], queueFirstChild.sessionId)
assert.equal(queueSecondChild.spec.argv.includes('--title'), false)
queueSecondChild.finish(0)
const queueSecondResult = await queueSecond
assert.equal(queueSecondResult.ok, true)
assert.equal(queueSecondResult.value.output, 'stub-output')

// OFF also aborts a follower that is still waiting in the FIFO: it never spawns.
const queuedCancelFirst = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'cancel-lane', prompt: 'queue cancel first' },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
const queuedCancelSecond = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'cancel-lane', prompt: 'queue cancel second' },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
const runsBeforeOff = queueHost.runs.length
assert.equal(runsBeforeOff, 3)
result = await queueHost.command(Q, ' off')
assert.equal(result.kind, 'success')
const queueStopFirst = await queuedCancelFirst
const queueStopSecond = await queuedCancelSecond
assert.equal(queueStopFirst.ok, false)
assert.match(queueStopFirst.error.message, /正在运行的 CLI 调用已中止/)
assert.equal(queueStopSecond.ok, false)
assert.match(queueStopSecond.error.message, /OpenCode 已在当前会话关闭/)
assert.equal(queueStopSecond.error.failureKind, 'cancel')
assert.equal(queueStopSecond.error.started, false, 'a queued follower cancelled before spawn reports started=false')
assert.ok(queueStopSecond.error.message.includes('是否已启动 CLI：否'))
await tick()
assert.equal(queueHost.runs.length, runsBeforeOff, 'cancelled FIFO follower never spawned a CLI')
await cleanupQueue()
queueHost.restore()

// --- terminal outcomes must not be swallowed as successful empty output ---
async function dshToolResult(tool, args, exec) {
  try {
    const value = await tool.execute(args, exec)
    return { isError: false, content: tool.output.render(args, value), value }
  } catch (error) {
    return { isError: true, content: error?.content ?? [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], error }
  }
}

const timeoutHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupTimeout = await apply(timeoutHost.ctx, { ...config })
const T = timeoutHost.agent('T')
const emptyTimeout = await dshToolResult(
  timeoutHost.tools.get('opencode_run'),
  { lane: 'hang-no-text', prompt: 'hang forever', timeoutMs: 40, maxOutputBytes: 16000 },
  { agent: T, signal: new AbortController().signal },
)
assert.equal(emptyTimeout.isError, true, 'timeout must reach tool/result as an explicit failure')
const emptyTimeoutJob = [...timeoutHost.jobRecords.values()].at(-1)
await emptyTimeoutJob.settled
const timeoutDiagnostic = emptyTimeout.content[0].text
assert.notEqual(timeoutDiagnostic, '(no output)')
assert.equal(emptyTimeout.error.name, 'OpenCodeDelegationError')
assert.equal(emptyTimeout.error.code, 'OPENCODE_TIMEOUT')
assert.equal(emptyTimeout.error.failureKind, 'timeout')
assert.equal(emptyTimeout.error.jobId, emptyTimeoutJob.id)
assert.equal(emptyTimeout.error.lane, 'hang-no-text')
assert.equal(emptyTimeout.error.timeoutMs, 40)
assert.equal(emptyTimeout.error.started, true)
assert.ok(emptyTimeout.error.elapsedMs >= 35, 'elapsed time reflects the expired finite timeout')
for (const expected of [
  '失败类型：timeout（超时）',
  'timeoutMs：40（本次调用实际生效的有限超时）',
  'lane：hang-no-text',
  `jobId：${emptyTimeoutJob.id}`,
  '是否已启动 CLI：是',
  '已运行时长：',
  'CLI 退出码：无',
  '终止信号：',
  'partial assistant text：无',
  'stderr 尾部：无',
  '已开始轮次（step_start）：1',
  '已完成轮次（step_finish）：0',
  '工具调用（按 callID 去重）：0',
]) assert.ok(timeoutDiagnostic.includes(expected), 'timeout diagnostic includes: ' + expected)
assert.match(timeoutDiagnostic, /已运行时长：\d+ms/)
assert.equal(emptyTimeoutJob.status, 'failed')
assert.match(emptyTimeoutJob.detail, /^委派超时（timeout）：/)
assert.ok(emptyTimeoutJob.detail.includes(`timeoutMs=40`))
assert.ok(emptyTimeoutJob.detail.includes(`jobId=${emptyTimeoutJob.id}`))
assert.ok(emptyTimeoutJob.detail.includes('已启动=是'))
assert.equal(emptyTimeoutJob.output, timeoutDiagnostic, 'job output and foreground error come from the same terminal result')
assert.ok(emptyTimeoutJob.progressHistory.some(line => /正在委派/.test(line)))
assert.equal(timeoutHost.runs[0].spec.signal.aborted, true, 'timeout aborts the live worker immediately')

// The same lane remains usable after a timeout and resumes the session id it reported.
const recoveredPromise = dshToolResult(
  timeoutHost.tools.get('opencode_run'),
  { lane: 'hang-no-text', prompt: 'next task after timeout', timeoutMs: 1000 },
  { agent: T, signal: new AbortController().signal },
)
await tick()
assert.equal(timeoutHost.runs.length, 2)
const recoveredRun = timeoutHost.runs[1]
assert.equal(recoveredRun.spec.argv[recoveredRun.spec.argv.indexOf('--session') + 1], emptyTimeout.error.terminal.sessionId)
recoveredRun.emitText('RECOVERED_AFTER_TIMEOUT')
recoveredRun.finish(0, null)
const recovered = await recoveredPromise
assert.equal(recovered.isError, false)
assert.equal(recovered.value.output, 'RECOVERED_AFTER_TIMEOUT')
assert.equal([...timeoutHost.jobRecords.values()].at(-1).status, 'completed')
await cleanupTimeout()
timeoutHost.restore()

// Finishing before any text arrives but with exit 0 is a distinct, explicit empty success.
const emptyHost = createHost({ runText: '' })
const cleanupEmpty = await apply(emptyHost.ctx, { ...config })
const E = emptyHost.agent('E')
const normalEmpty = await dshToolResult(
  emptyHost.tools.get('opencode_run'),
  { lane: 'normal-empty', prompt: 'finish without text' },
  { agent: E, signal: new AbortController().signal },
)
const normalEmptyJob = [...emptyHost.jobRecords.values()].at(-1)
await normalEmptyJob.settled
assert.equal(normalEmpty.isError, false, 'normal exit 0 with no text is not a process failure')
const emptyNotice = normalEmpty.content[0].text
assert.ok(emptyNotice.includes('正常结束，但最终输出为空（empty）'))
assert.ok(emptyNotice.includes('不是超时，也不是进程失败'))
assert.equal(normalEmpty.value.output, emptyNotice)
assert.equal(normalEmpty.value.timedOut, false)
assert.equal(normalEmpty.value.exitCode, 0)
assert.equal(normalEmptyJob.status, 'completed')
assert.match(normalEmptyJob.detail, /^委派完成（empty）：/)
assert.equal(normalEmptyJob.output, emptyNotice)
await cleanupEmpty()
emptyHost.restore()

// A partially emitted assistant answer survives timeout with activity and stderr diagnostics.
const partialHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupPartial = await apply(partialHost.ctx, { ...config })
const P = partialHost.agent('P')
const partialPromise = dshToolResult(
  partialHost.tools.get('opencode_run'),
  { lane: 'partial-before-timeout', prompt: 'emit some text then hang', timeoutMs: 80, maxOutputBytes: 16000 },
  { agent: P, signal: new AbortController().signal },
)
await tick()
const partialRun = partialHost.runs[0]
const PARTIAL = 'PARTIAL_ANSWER_BEFORE_TIMEOUT: findings so far'
partialRun.emit({ type: 'reasoning', part: { type: 'reasoning', text: 'HIDDEN_REASONING_MUST_NOT_LEAK' } })
partialRun.emitTool('websearch', 'ws-1', 'running')
partialRun.emitTool('websearch', 'ws-1', 'completed')
partialRun.emitTool('webfetch', 'wf-2', 'completed')
partialRun.emitTool('websearch', 'ws-3', 'running')
partialRun.emit({ type: 'step_finish', part: { type: 'finish', tokens: { input: 100, output: 12, reasoning: 4, cache: { read: 50, write: 0 } } } })
partialRun.emitText(PARTIAL)
partialRun.setStderr('warning: context is getting long\nlast stderr line before termination')
const partialTimeout = await partialPromise
const partialJob = [...partialHost.jobRecords.values()].at(-1)
await partialJob.settled
assert.equal(partialTimeout.isError, true)
assert.equal(partialTimeout.error.failureKind, 'timeout')
assert.equal(partialTimeout.error.terminal.partialText, PARTIAL)
const partialDiagnostic = partialTimeout.content[0].text
assert.ok(partialDiagnostic.includes(`partial assistant text（已收到 ${PARTIAL.length} 个字符；任务未成功完成`))
assert.ok(partialDiagnostic.includes(PARTIAL))
assert.ok(partialDiagnostic.includes('已完成轮次（step_finish）：1；已开始轮次（step_start）：1'))
assert.ok(partialDiagnostic.includes('工具调用（按 callID 去重）：3；工具事件：4；明细：websearch×2(completed=1)、webfetch×1(completed=1)'))
assert.ok(partialDiagnostic.includes('assistant text 事件：1'))
assert.ok(partialDiagnostic.includes('reasoning 事件：1（内容按设计不回传）'))
assert.equal(partialDiagnostic.includes('HIDDEN_REASONING_MUST_NOT_LEAK'), false)
assert.ok(partialDiagnostic.includes('stderr 尾部：\nwarning: context is getting long\nlast stderr line before termination'))
assert.ok(partialDiagnostic.includes('最后事件类型：text'))
assert.equal(partialJob.status, 'failed')
assert.match(partialJob.detail, /^委派超时（timeout）：/)
assert.equal(partialJob.output, partialDiagnostic)
assert.equal(partialRun.spec.signal.aborted, true)
await cleanupPartial()
partialHost.restore()

// Nonzero exit: real failure, not a successful message; stderr tail and partial output survive.
const exitHost = createHost({ manualRuns: true, runText: 'partial-before-exit', tokens: null })
const cleanupExit = await apply(exitHost.ctx, { ...config })
const XO = exitHost.agent('XO')
const exitPromise = dshToolResult(
  exitHost.tools.get('opencode_run'),
  { lane: 'exit-seven', prompt: 'exit nonzero', timeoutMs: 500 },
  { agent: XO, signal: new AbortController().signal },
)
await tick()
const exitRun = exitHost.runs[0]
exitRun.setStderr('stderr warning\nfatal details: disk full while writing the answer')
exitRun.emitTool('webfetch', 'wf-exit', 'completed')
exitRun.finish(7, null)
const nonzero = await exitPromise
const nonzeroJob = [...exitHost.jobRecords.values()].at(-1)
await nonzeroJob.settled
assert.equal(nonzero.isError, true)
assert.equal(nonzero.error.failureKind, 'nonzero')
assert.equal(nonzero.error.terminal.exitCode, 7)
const nonzeroDiagnostic = nonzero.content[0].text
for (const expected of [
  '失败类型：nonzero（非零退出）', 'CLI 退出码：7', 'partial-before-exit',
  'stderr 尾部：\nstderr warning\nfatal details: disk full while writing the answer',
  '工具调用（按 callID 去重）：1',
]) {
  assert.ok(nonzeroDiagnostic.includes(expected), 'nonzero diagnostic includes: ' + expected)
}
assert.equal(nonzeroDiagnostic.includes('HIDDEN'), false)
assert.equal(nonzeroJob.status, 'failed')
assert.equal(nonzeroJob.exitCode, 7)
assert.equal(nonzeroJob.output, nonzeroDiagnostic)
await cleanupExit()
exitHost.restore()

// Signal termination has its own classification and reports the signal.
const signalHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupSignal = await apply(signalHost.ctx, { ...config })
const S = signalHost.agent('S')
const signalPromise = dshToolResult(
  signalHost.tools.get('opencode_run'),
  { lane: 'killed-by-signal', prompt: 'terminate by signal', timeoutMs: 500 },
  { agent: S, signal: new AbortController().signal },
)
await tick()
const signalRun = signalHost.runs[0]
signalRun.setStderr('process terminated before final answer')
signalRun.finish(null, 'SIGKILL')
const signaled = await signalPromise
const signalJob = [...signalHost.jobRecords.values()].at(-1)
await signalJob.settled
assert.equal(signaled.isError, true)
assert.equal(signaled.error.failureKind, 'signal')
assert.equal(signaled.error.code, 'OPENCODE_SIGNAL_TERMINATED')
const signalDiagnostic = signaled.content[0].text
assert.ok(signalDiagnostic.includes('失败类型：signal（被信号终止）'))
assert.ok(signalDiagnostic.includes('终止信号：SIGKILL'))
assert.ok(signalDiagnostic.includes('CLI 退出码：无'))
assert.ok(signalDiagnostic.includes('stderr 尾部：\nprocess terminated before final answer'))
assert.equal(signalJob.status, 'failed')
assert.equal(signalJob.exitCode, undefined)
assert.match(signalJob.detail, /^委派失败（signal）：/)
assert.equal(signalJob.output, signalDiagnostic)
await cleanupSignal()
signalHost.restore()

// A resolved-but-unexecutable command fails synchronously at spawn and is still a real spawn failure.
const spawnThrowHost = createHost({ spawnFailure: new Error('EACCES: permission denied') })
const cleanupSpawnThrow = await apply(spawnThrowHost.ctx, { ...config })
const ST = spawnThrowHost.agent('ST')
const spawnThrown = await dshToolResult(
  spawnThrowHost.tools.get('opencode_run'),
  { lane: 'unexecutable-cli', prompt: 'cannot spawn', timeoutMs: 250 },
  { agent: ST, signal: new AbortController().signal },
)
const spawnThrowJob = [...spawnThrowHost.jobRecords.values()].at(-1)
await spawnThrowJob.settled
assert.equal(spawnThrown.isError, true)
assert.equal(spawnThrown.error.failureKind, 'spawn')
assert.equal(spawnThrown.error.started, false)
assert.ok(spawnThrown.error.message.includes('失败类型：spawn（CLI 启动失败）'))
assert.ok(spawnThrown.error.message.includes('EACCES: permission denied'))
assert.ok(spawnThrown.error.message.includes('是否已启动 CLI：否'))
assert.ok(spawnThrown.error.message.includes('timeoutMs：250'))
assert.equal(spawnThrowJob.status, 'failed')
assert.equal(spawnThrowJob.awaitedBeforeSettlement, true)
assert.equal(spawnThrowJob.output, spawnThrown.error.message)
await cleanupSpawnThrow()
spawnThrowHost.restore()

// A provider rejection after spawn keeps collected output and is not mislabeled as a nonzero exit.
const rejectHost = createHost({
  rejectRunDone: new Error('provider transport closed'),
  runText: 'partial-before-provider-error',
  rejectStderr: 'stderr-after-spawn',
})
const cleanupReject = await apply(rejectHost.ctx, { ...config })
const RJ = rejectHost.agent('RJ')
const rejected = await dshToolResult(
  rejectHost.tools.get('opencode_run'),
  { lane: 'provider-reject', prompt: 'reject after spawn', timeoutMs: 250 },
  { agent: RJ, signal: new AbortController().signal },
)
const rejectedJob = [...rejectHost.jobRecords.values()].at(-1)
await rejectedJob.settled
assert.equal(rejected.isError, true)
assert.equal(rejected.error.failureKind, 'error')
assert.equal(rejected.error.code, 'OPENCODE_RUN_FAILED')
assert.equal(rejected.error.started, true)
assert.ok(rejected.error.message.includes('provider transport closed'))
assert.ok(rejected.error.message.includes('partial-before-provider-error'))
assert.ok(rejected.error.message.includes('stderr-after-spawn'))
assert.ok(rejected.error.message.includes('stdout/stderr 是否被保留上限截断：是'))
assert.equal(rejectedJob.status, 'failed')
assert.equal(rejectedJob.output, rejected.error.message)
await cleanupReject()
rejectHost.restore()

// Empty external-provider prompts fail before a job or CLI is started.
const emptyPromptHost = createHost()
const cleanupEmptyPrompt = await apply(emptyPromptHost.ctx, { ...config })
const EP = emptyPromptHost.agent('EP')
await assert.rejects(
  emptyPromptHost.providers.get('opencode').start({
    parent: EP,
    label: 'empty prompt',
    prompt: [{ type: 'image', attachment: { attachmentId: 'synthetic' } }],
    cwd: WORK,
    signal: new AbortController().signal,
  }),
  /缺少文本 prompt/,
)
assert.equal(emptyPromptHost.spawns.length, 0)
assert.equal(emptyPromptHost.jobRecords.size, 0)
await cleanupEmptyPrompt()
emptyPromptHost.restore()

// The external provider consumes the same terminal object: a finite timeout is an error, not a normal empty result.
const providerTimeoutHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupProviderTimeout = await apply(providerTimeoutHost.ctx, { ...config, timeoutMs: 45 })
const PT = providerTimeoutHost.agent('PT')
const providerTimeoutRun = await providerTimeoutHost.providers.get('opencode').start({
  parent: PT,
  label: 'provider hangs',
  prompt: [{ type: 'text', text: 'provider timeout task' }],
  cwd: WORK,
  signal: new AbortController().signal,
})
const providerTimeoutResult = await providerTimeoutRun.result
const providerTimeoutJob = [...providerTimeoutHost.jobRecords.values()].at(-1)
await providerTimeoutJob.settled
assert.equal(providerTimeoutResult.stopReason, 'error')
assert.ok(providerTimeoutResult.diagnostic.includes('失败类型：timeout（超时）'))
assert.ok(providerTimeoutResult.diagnostic.includes('timeoutMs：45'))
assert.ok(providerTimeoutResult.diagnostic.includes('lane：provider-hangs'))
assert.ok(providerTimeoutResult.diagnostic.includes('OpenCode CLI 委派失败'))
assert.equal(providerTimeoutResult.output[0].text, providerTimeoutResult.diagnostic)
assert.equal(providerTimeoutJob.status, 'failed')
assert.match(providerTimeoutJob.detail, /^委派超时（timeout）：/)
assert.equal(providerTimeoutHost.runs[0].spec.signal.aborted, true)
await cleanupProviderTimeout()
providerTimeoutHost.restore()

console.log('host tests passed: guidance, model catalog/visibility, per-model budgets, worker reuse, rotation/handoff fallback, lane FIFO, concurrency, cancellation, DSH job status/failure feedback, cleanup')
