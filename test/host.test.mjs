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
  createUsageTotals,
  accumulateUsageTotals,
  parseOpenCodeEvents,
  buildHandoffPrompt,
  buildWorkerPrompt,
} from '../workers.js'

const STATE_TAG = '@local/dsh-opencode-cli/state/v2.'
const DSF = 'opencode-go/deepseek-v4.1-flash'
const KIMI = 'opencode-go/kimi-k3.1-pro'
const TOOL_NAMES = ['read', 'bash', 'opencode_run', 'delegate_to_opencode', 'subagent']
// 假子进程服务使用的合成、与机器无关的路径。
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
      const names = TOOL_NAMES.filter(name => !hidden.has(name))
      for (const name of agent.scopedTools.keys()) if (!names.includes(name)) names.push(name)
      return names.map(name => ({ name }))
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
    const a = { id, session: { id }, restrictions: [], scopedCommands: new Map(), scopedTools: new Map(), ctx: {} }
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
      register(tool) {
        assert.equal(a.scopedTools.has(tool.name), false, 'no duplicate scoped tool ' + tool.name)
        a.scopedTools.set(tool.name, tool)
        return () => { if (a.scopedTools.get(tool.name) === tool) a.scopedTools.delete(tool.name) }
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
    resolvedTool: (a, name) => a.scopedTools.get(name) ?? tools.get(name),
    setResolveFailure(error) { resolveFailure = error },
    restore() { globalThis.setTimeout = realSetTimeout },
  }
}

// --- 超时/argv 纯函数 ----------------------------------------------------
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

// --- worker 协议纯函数 ---------------------------------------------------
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
  JSON.stringify({ type: 'step_finish', sessionID: 'ses_probe', part: { tokens: { input: 11, output: 5, reasoning: 7, cache: { read: 13, write: 2 } } } }),
  '{"type":"text","sessionID":"ses_probe","part":{"text":"partial',
].join('\n'))
assert.equal(parsedProbe.sawJson, true)
assert.equal(parsedProbe.sessionId, 'ses_probe')
assert.equal(parsedProbe.text, 'OK')
assert.equal(parsedProbe.usage.contextTokens, 38, 'usage keeps the last step for context budgeting')
assert.deepEqual(parsedProbe.usageTotals, {
  input: 80, output: 8, reasoning: 7, cacheRead: 6925, cacheWrite: 2, total: 7022, steps: 2,
})
assert.deepEqual(parseOpenCodeEvents('').usageTotals, {
  input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, steps: 0,
})
const accumulatedUsage = createUsageTotals()
accumulateUsageTotals(accumulatedUsage, parsedProbe.usageTotals)
accumulateUsageTotals(accumulatedUsage, parsedProbe.usage)
assert.deepEqual(accumulatedUsage, {
  input: 91, output: 13, reasoning: 14, cacheRead: 6938, cacheWrite: 4, total: 7060, steps: 3,
})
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

// --- 统一的 Host 插件 ----------------------------------------------------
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
assert.match(mainTool.description, /model argument changes only the OpenCode CLI model/)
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
  'MODEL ROUTING',
  `DeepSeek V4.1 Flash 1214 (${DSF})`,
  'When only one model is allowed, the model argument is optional and the call uses that sole allowed model',
  'Match each task to a suitable model based on task difficulty, required capability, and cost/latency',
  'never changes the DSH main model',
  'QUALITY & RECOVERY',
  'acknowledgment-only reply',
  'review that makes no required edits is INCOMPLETE',
  'do not accept it or continue prompting the same persistent lane',
  'fresh lowercase lane with a shorter declarative brief',
  'allowed files, deliverable, and exact verification command',
  '60000–180000 for short checks',
  '600000–1200000 for focused implementation',
  'never use one short timeout for broad exploration',
  'no sessionId and no events',
  'retry once on a fresh lane with the same task',
  'narrow or split the scope or raise timeoutMs',
]) assert.ok(mainTool.guidance.text.includes(phrase), 'guidance mentions: ' + phrase)
assert.doesNotMatch(mainTool.guidance.text, /default and primary executor|only a last-resort fallback|Main-model execution is last-resort only|routing error|largest useful set of independent workstreams|N genuinely independent workstreams mean N parallel OpenCode workers|Fan out immediately|largest allowed wave|Recovery stays on OpenCode|not proof that OpenCode cannot solve|not substitutes for delegable OpenCode execution|silently absorb the work back|not valid reasons to bypass OpenCode|no OpenCode worker can perform it|genuinely unsuitable for delegation|binary decision gate|grunt work worth offloading|IF eligible|Prefer delegating|only when ALL of these are true/i, 'old default/mandatory-fanout/incapacity-recovery policy wording is gone')
assert.doesNotMatch(mainTool.description, /default and primary executor|last-resort|routing error|no OpenCode worker can perform it|unsuitable for delegation|fan out recovery/i, 'tool description no longer states the old routing policy')
assert.match(mainTool.guidance.retirement, /no longer applies/)
assert.equal(mainTool.isConcurrencySafe({ prompt: 'independent task', lane: 'research' }), true, 'DSH may schedule independent calls in parallel')
assert.deepEqual(mainTool.parameters.required, ['lane', 'prompt'], 'single default visible model keeps model optional')
assert.deepEqual(mainTool.parameters.properties.model.enum, [DSF], 'default visible set contains only the default model')
assert.match(mainTool.parameters.properties.model.description, /DeepSeek V4\.1 Flash 1214 \(opencode-go\/deepseek-v4\.1-flash\)/)
assert.match(mainTool.parameters.properties.model.description, /not the DSH main model/)
assert.match(mainTool.description, /MODEL ROUTING/)
assert.doesNotMatch(mainTool.description, /MODEL LOCK/)
assert.doesNotMatch(mainTool.guidance.text, /MODEL LOCK/)
assert.match(mainTool.parameters.properties.lane.description, /Same-lane calls reuse the same OpenCode session/)
assert.match(mainTool.parameters.properties.lane.description, /use distinct lanes only for genuinely independent workstreams; a single lane is fine/)
assert.match(mainTool.parameters.properties.prompt.description, /keeps its own lane history/)
assert.match(mainTool.parameters.properties.prompt.description, /does not see this conversation/)
assert.match(mainTool.parameters.properties.timeoutMs.description, /60000–180000 for short checks/)
assert.match(mainTool.parameters.properties.timeoutMs.description, /600000–1200000 for focused implementation/)
assert.match(mainTool.parameters.properties.timeoutMs.description, /never apply one short timeout to broad exploration/)

// 仓库自有的 provider/package 元数据携带同一套路由策略。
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
assert.equal(host.tools.get('opencode_run').parameters.properties.model.type, 'string', 'model is a constrained tool argument')
assert.deepEqual(host.tools.get('opencode_run').parameters.properties.model.enum, [DSF], 'default locked enum contains only the active model')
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
  v: 2, e: 1, f: 0, m: DSF, mv: [DSF], av: [DSF],
  c: [[DSF, 'DeepSeek V4.1 Flash 1214'], [KIMI, 'Kimi K3.1 Pro']],
  ds: 'skipped', dn: 0, di: 0, de: null,
})
assert.equal(A.scopedCommands.size, 0, 'default-state agent reads the global descriptor')

// 默认状态下的工具调用使用已配置的默认模型，且不安装计时器。
let result = await host.tools.get('opencode_run').execute({ lane: 'research', prompt: '  hello  ', model: DSF }, { agent: A, signal: new AbortController().signal })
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

// 相对 cwd 按 Agent 会话目录解析，而不是 Host 进程的 cwd。
result = await host.tools.get('opencode_run').execute(
  { lane: 'cwd-relative', prompt: 'relative cwd', cwd: 'nested/work', model: DSF },
  { agent: A, signal: new AbortController().signal },
)
assert.equal(host.spawns.at(-1).cwd, resolvePath(WORK, 'nested', 'work'))
await [...host.jobRecords.values()].at(-1).settled

// 显式长超时会被原样保留，包括超过旧 600 秒上限的值。
result = await host.tools.get('opencode_run').execute({ prompt: 'long', timeoutMs: 650000, model: DSF }, { agent: A, signal: new AbortController().signal })
assert.equal(result.timedOut, false)
assert.deepEqual(host.delays, [650000])
host.delays.length = 0
result = await host.tools.get('opencode_run').execute({ prompt: 'zero wins over config', timeoutMs: 0, model: DSF }, { agent: A, signal: new AbortController().signal })
assert.equal(host.delays.length, 0)
result = await host.tools.get('opencode_run').execute({ prompt: 'very long', timeoutMs: 9e15, model: DSF }, { agent: A, signal: new AbortController().signal })
assert.deepEqual(host.delays, [MAX_TIMER_MS])
host.delays.length = 0

const guard = [...host.guards][0]
assert.equal(guard({ name: 'opencode_run', agent: A }), undefined)
assert.equal(guard({ name: 'opencode_run', agent: B }), undefined)

// 关闭 A：两项工具立即隐藏，guard 拒绝旧的声明，B 保持开启。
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

// 即使调用方绕过可见工具 guard（或在开关竞态中胜出），内部入口也会强制执行
// 同一关闭状态。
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

// 幂等的关闭不会叠加限制，也不会覆盖已有注册。
result = await host.command(A, ' off')
assert.equal(result.kind, 'success')
assert.equal(A.restrictions.length, 1)
assert.equal(A.scopedCommands.size, 1)

// A 关闭时先勾选 Kimi 再选择它：模型改变，但不会重新启用 A 或叠加限制。
result = await host.command(A, ' show ' + KIMI)
assert.equal(result.kind, 'success')
result = await host.command(A, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.match(result.text, /Kimi K3\.1 Pro/)
assert.match(result.text, /opencode_run 已隐藏/)
state = decode(host.effective(A))
assert.equal(state.e, 0); assert.equal(state.m, KIMI)
assert.equal(A.restrictions.length, 1)
assert.equal(B.restrictions.length, 0)

// 未知模型会被拒绝且不改变状态；列出模型仍可用。
result = await host.command(A, ' model opencode-go/not-real')
assert.equal(result.kind, 'error'); assert.match(result.text, /未知或未启用/)
assert.equal(decode(host.effective(A)).m, KIMI)
result = await host.command(A, ' model')
assert.equal(result.kind, 'success'); assert.match(result.text, /Kimi K3\.1 Pro/); assert.match(result.text, new RegExp(DSF.replaceAll('.', '\\.')))

// 重新开启 A 会保留已选的 Kimi 模型，并恢复两项工具。
result = await host.command(A, ' on')
assert.equal(result.kind, 'success')
assert.match(result.text, /已开启/); assert.match(result.text, /Kimi K3\.1 Pro/); assert.match(result.text, /opencode_run 可用/)
state = decode(host.effective(A))
assert.equal(state.e, 1); assert.equal(state.m, KIMI)
assert.equal(A.restrictions.length, 0)
assert.deepEqual(host.getAll(A).map(x => x.name), TOOL_NAMES)
assert.equal(guard({ name: 'opencode_run', agent: A }), undefined)

// 选中的模型会传给 A 的主模型 CLI 工具与 external provider 的 argv，不影响 B。
result = await host.tools.get('opencode_run').execute({ prompt: 'use selected', model: KIMI }, { agent: A, signal: new AbortController().signal })
assertRunCall(host.spawns.at(-1).argv, { model: KIMI, prompt: 'use selected' })
result = await host.tools.get('opencode_run').execute({ prompt: 'use default', model: DSF }, { agent: B, signal: new AbortController().signal })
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

// 开启状态下选回默认模型并隐藏额外模型，会让 A 回到共享的默认描述符。
result = await host.command(A, ' model ' + DSF)
assert.equal(result.kind, 'success')
result = await host.command(A, ' hide ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(A.scopedCommands.size, 0)
assert.equal(A.scopedTools.size, 0, 'default state returns to the global tool definition')
assert.equal(decode(host.effective(A)).m, DSF)
assert.equal(decode(host.effective(A)).e, 1)
assert.equal(host.globalCommands.size, 1, 'global command untouched by per-agent overrides')

// 强制委派：只影响当前 Agent 的会话状态与作用域内 opencode_run 指引。
const baseModelTool = host.tools.get('opencode_run')
result = await host.command(A, ' force on')
assert.equal(result.kind, 'success')
assert.match(result.text, /强制委派已开启/)
assert.match(result.text, /2 个及以上可同步步骤时必须立即开始委派/)
state = decode(host.effective(A))
assert.equal(state.e, 1); assert.equal(state.f, 1); assert.equal(state.m, DSF)
assert.equal(A.scopedCommands.size, 1, '强制委派属于非默认会话状态，需要作用域命令描述符')
assert.equal(A.scopedTools.size, 1, '开启强制委派时注册一个仅当前 Agent 可见的工具覆盖')
const forceTool = host.resolvedTool(A, 'opencode_run')
assert.notEqual(forceTool, baseModelTool)
assert.equal(host.resolvedTool(B, 'opencode_run'), baseModelTool, '其他 Agent 继续使用普通工具定义')
assert.equal(B.scopedTools.size, 0)
assert.equal(decode(host.effective(B)).f, 0)
assert.equal(forceTool.name, 'opencode_run')
assert.deepEqual(forceTool.parameters.required, ['lane', 'prompt'])
assert.deepEqual(forceTool.parameters.properties.model.enum, [DSF])
assert.match(forceTool.guidance.text, /MODEL ROUTING/)
assert.doesNotMatch(forceTool.guidance.text, /MODEL LOCK/)
assert.equal(forceTool.isConcurrencySafe({}), true)
assert.equal(forceTool.guidance.order, 'TOOL_SUBAGENT')
assert.equal(forceTool.guidance.section, 'tool:opencode_run:force')
assert.match(forceTool.guidance.retirement, /forced OpenCode delegation policy/)
assert.equal(baseModelTool.guidance.section, undefined, '普通会话保留原有的共享 guidance section')
assert.doesNotMatch(baseModelTool.guidance.text, /FORCED DELEGATION MODE IS ON/)
for (const phrase of [
  'FORCED DELEGATION MODE IS ON',
  'two or more synchronizable actionable steps',
  'steps that can run concurrently or independently',
  'MUST start delegating to OpenCode in this assistant turn',
  'emit at least one opencode_run call immediately',
  'SAME assistant message',
  'distinct lowercase lanes',
  'Do not do those steps yourself first',
  'do not answer directly',
  'do not ask the user whether to delegate',
  'one self-contained worker can cover the whole set',
  'delegation must begin immediately',
]) assert.ok(forceTool.description.includes(phrase), '强制委派工具描述包含：' + phrase)
for (const phrase of [
  'MANDATORY TRIGGER',
  'two or more synchronizable steps',
  'executed concurrently or independently in the same wave',
  'MUST start delegating to OpenCode in this assistant turn',
  'Do not answer directly',
  'do not do those steps yourself first',
  'do not ask the user whether to delegate',
  'Emit at least one opencode_run call now',
  'SAME assistant message',
  'distinct lowercase lane',
  'one self-contained worker can cover the whole set',
  'delegation must begin immediately',
  'strictly sequential steps',
  'explicit user instruction not to delegate',
  'Verify key claims, edits, and tests before reporting',
  'retry the same lane or adjust scope when that is likely to help',
  'MODEL ROUTING',
  'When only one model is allowed, the model argument is optional and the call uses that sole allowed model',
  'Match each task to a suitable model based on task difficulty, required capability, and cost/latency',
  'never changes the DSH main model',
  'QUALITY & RECOVERY',
  'retry once in a fresh lowercase lane with a shorter declarative brief',
  'retry once on a fresh lane with the same task',
  'narrow or split the scope or raise timeoutMs',
]) assert.ok(forceTool.guidance.text.includes(phrase), '强制委派 guidance 包含：' + phrase)

// 显示设置勾选 Kimi 后允许集合扩大并重建作用域工具；强制委派保留。
result = await host.command(A, ' show ' + KIMI)
assert.equal(result.kind, 'success')
result = await host.command(A, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.match(result.text, /强制委派已开启/)
assert.match(host.effective(A).description, /强制委派/)
assert.equal(decode(host.effective(A)).f, 1)
assert.equal(A.scopedTools.size, 1)
const forceKimiTool = host.resolvedTool(A, 'opencode_run')
assert.notEqual(forceKimiTool, forceTool, '显示集合扩大后必须重建 schema')
assert.deepEqual(forceKimiTool.parameters.properties.model.enum, [DSF, KIMI])
assert.deepEqual(forceKimiTool.parameters.required, ['lane', 'prompt', 'model'])
result = await host.command(A, ' model ' + DSF)
assert.equal(result.kind, 'success')
assert.equal(decode(host.effective(A)).f, 1)
assert.equal(A.scopedTools.size, 1)
assert.equal(host.resolvedTool(A, 'opencode_run'), forceKimiTool, '当前模型在允许集合内切换不重建 schema')

// 不传参数时切换强制委派；隐藏额外模型后回到普通工具与默认描述符。
result = await host.command(A, ' force status')
assert.equal(result.kind, 'success'); assert.match(result.text, /强制委派已开启/)
result = await host.command(A, ' force')
assert.equal(result.kind, 'success'); assert.match(result.text, /强制委派未开启/)
assert.equal(decode(host.effective(A)).f, 0)
result = await host.command(A, ' hide ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(A.scopedTools.size, 0)
assert.equal(A.scopedCommands.size, 0)
assert.equal(host.resolvedTool(A, 'opencode_run'), baseModelTool)
result = await host.command(A, ' force maybe')
assert.equal(result.kind, 'error'); assert.match(result.text, /用法：\/opencode force/)

// 关闭主开关时不能开启强制委派；先强制开启再关闭主开关会清掉强制委派。
await host.command(A, ' off')
result = await host.command(A, ' force on')
assert.equal(result.kind, 'error'); assert.match(result.text, /只能在 OpenCode 已开启时设置/)
assert.equal(decode(host.effective(A)).e, 0)
assert.equal(decode(host.effective(A)).f, 0)
assert.equal(A.scopedTools.size, 0)
await host.command(A, ' on')
assert.equal(decode(host.effective(A)).f, 0)
assert.equal(A.scopedTools.size, 0)
result = await host.command(A, ' force on')
assert.equal(result.kind, 'success')
assert.equal(A.scopedTools.size, 1)
result = await host.command(A, ' off')
assert.equal(result.kind, 'success')
state = decode(host.effective(A))
assert.equal(state.e, 0); assert.equal(state.f, 0)
assert.equal(A.scopedTools.size, 0, '关闭 OpenCode 必须同时释放作用域强制委派工具')
assert.deepEqual(host.getAll(A).map(entry => entry.name), ['read', 'bash', 'subagent'])
await host.command(A, ' on')
assert.equal(decode(host.effective(A)).f, 0)
assert.equal(A.scopedCommands.size, 0)
assert.equal(A.scopedTools.size, 0)

// 对 B 不带参数切换，然后再次隔离。
result = await host.command(B, '')
assert.equal(result.kind, 'success'); assert.match(result.text, /已关闭/)
assert.equal(decode(host.effective(B)).e, 0)
assert.equal(decode(host.effective(A)).e, 1)
result = await host.command(B, ' toggle')
assert.equal(result.kind, 'success'); assert.match(result.text, /已开启/)
assert.equal(B.scopedCommands.size, 0)
result = await host.command(B, ' nope')
assert.equal(result.kind, 'error'); assert.match(result.text, /用法/)

// 即使模型发现关闭，doctor 仍可用并报告实际探测输出与策略。
host.delays.length = 0
result = await host.command(A, ' doctor')
assert.equal(result.kind, 'success')
assert.match(result.text, /CLI：opencode ✓ opencode-stub-9\.9\.9/)
assert.match(result.text, /模型发现：已关闭/)
assert.match(result.text, /当前会话：开启；强制委派：未开启/)
assert.match(result.text, /超时：不限时/)
assert.match(result.text, /Worker：.*400000 tokens.*handoff/)
assert.match(result.text, /Worker：同一 Host 生命周期内按 Agent \+ lane \+ cwd \+ model/)
assert.match(result.text, /Token 遥测：最近缓存 \d+\/32 个任务/)
assert.match(result.text, /状态持久性：.*live Host 内存.*Host 重启.*archived 会话.*不再引用也不会自动删除/)
assert.match(result.text, /手工清理：.*opencode session delete <sessionID>.*同时删除子会话/)
assert.match(result.text, /opencode session list.*未说明能列出 archived 会话.*不提供孤儿会话发现或批量清理入口/)
assert.deepEqual(host.delays, [5000], 'doctor version probe has its own bounded timeout')
host.delays.length = 0

// 缺少 CLI 时返回可操作的可移植错误，而不是裸露的 ENOENT。
host.setResolveFailure(new Error('subprocess-local: command "opencode" was not found on PATH'))
const spawnFailed = await dshToolResult(
  host.tools.get('opencode_run'),
  { prompt: 'x', model: DSF },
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

// 大于旧上限的正数配置超时会被遵守，且工具显式传入超时 0 可禁用它。
const configuredHost = createHost()
const cleanupConfigured = await apply(configuredHost.ctx, { ...config, timeoutMs: 700000 })
const C = configuredHost.agent('C')
await configuredHost.tools.get('opencode_run').execute({ prompt: 'config timeout', model: DSF }, { agent: C, signal: new AbortController().signal })
assert.deepEqual(configuredHost.delays, [700000])
configuredHost.delays.length = 0
await configuredHost.tools.get('opencode_run').execute({ prompt: 'unlimited override', timeoutMs: 0, model: DSF }, { agent: C, signal: new AbortController().signal })
assert.equal(configuredHost.delays.length, 0)
await cleanupConfigured()
configuredHost.restore()

// --- 委派可见性：失败与队列准入 ------------------------------------------
const failedHost = createHost({ runExitCode: 3, runText: 'boom from OpenCode' })
const cleanupFailed = await apply(failedHost.ctx, { ...config, discoverModels: false })
const FAIL = failedHost.agent('F')
const failedTool = await dshToolResult(failedHost.tools.get('opencode_run'), { lane: 'broken', prompt: 'will fail', model: DSF }, { agent: FAIL, signal: new AbortController().signal })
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
  fullHost.tools.get('opencode_run').execute({ lane: 'no-slot', prompt: 'must not launch', model: DSF }, { agent: G, signal: new AbortController().signal }),
  error => /OpenCode 委派状态登记失败：capacity full/.test(error.message),
)
assert.equal(fullHost.spawns.length, spawnsBeforeFull, 'no invisible CLI starts when the DSH job cannot be registered')
await cleanupFull()
fullHost.restore()

// --- 启动时模型发现 / 可用性 / doctor ------------------------------------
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
assert.deepEqual(ds.mv, [DSF], 'only the default model is visible initially')
assert.deepEqual(ds.av, [DSF], 'only the default model is allowed initially')
assert.equal(discoveredHost.spawns[0].argv[1], 'models', 'discovery used opencode models')
assert.deepEqual(discoveredHost.delays, [4321], 'discovery probe timeout is bounded')
discoveredHost.delays.length = 0
result = await discoveredHost.command(D, ' model ' + GLM)
assert.equal(result.kind, 'error'); assert.match(result.text, /不在本机/)
assert.equal(decode(discoveredHost.effective(D)).m, DSF, 'unavailable model choice did not mutate state')
result = await discoveredHost.command(D, ' model opencode-go/brand-new-model')
assert.equal(result.kind, 'error'); assert.match(result.text, /未在显示菜单/)
assert.equal(decode(discoveredHost.effective(D)).m, DSF, 'hidden model cannot be selected')
// 总菜单显示新模型后，不会自动进入允许集合；必须再在初级菜单 allow。
result = await discoveredHost.command(D, ' show opencode-go/brand-new-model')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 2\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, 'opencode-go/brand-new-model'])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [DSF], 'show only adds to menu display, not allowed set')
result = await discoveredHost.command(D, ' allow opencode-go/brand-new-model')
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).av, [DSF, 'opencode-go/brand-new-model'])
result = await discoveredHost.command(D, ' model opencode-go/brand-new-model')
assert.equal(result.kind, 'success'); assert.match(result.text, /brand-new-model/)
assert.equal(decode(discoveredHost.effective(D)).m, 'opencode-go/brand-new-model')
result = await discoveredHost.command(D, ' doctor')
assert.equal(result.kind, 'success')
assert.match(result.text, /opencode 9\.9\.9-discovery/)
assert.match(result.text, /本机 OpenCode 提供 3 个模型；模型目录 4 项，当前菜单显示 2 项/)
assert.match(result.text, /允许 2 个模型/)
assert.match(result.text, /本机不可用：opencode-go\/glm-5\.4/)

// 总菜单隐藏会同时从允许集合移除；隐藏后允许集合可为空。
result = await discoveredHost.command(D, ' hide ' + DSF)
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 1\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, ['opencode-go/brand-new-model'])
assert.deepEqual(decode(discoveredHost.effective(D)).av, ['opencode-go/brand-new-model'])
result = await discoveredHost.command(D, ' hide opencode-go/brand-new-model')
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [])
result = await discoveredHost.command(D, ' show ' + KIMI)
assert.equal(result.kind, 'success')
result = await discoveredHost.command(D, ' allow ' + KIMI)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).av, [KIMI])
assert.equal(decode(discoveredHost.effective(D)).m, KIMI)
result = await discoveredHost.command(D, ' show ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [KIMI])
result = await discoveredHost.command(D, ' visible default')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 1\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [], 'visible reset keeps only allowed models still visible')
result = await discoveredHost.command(D, ' visible all')
assert.equal(result.kind, 'success'); assert.match(result.text, /菜单显示 3\/4/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF, KIMI, 'opencode-go/brand-new-model'], 'all includes available models only')
assert.deepEqual(decode(discoveredHost.effective(D)).av, [])
result = await discoveredHost.command(D, ' show ' + GLM)
assert.equal(result.kind, 'error'); assert.match(result.text, /当前不可用/)
result = await discoveredHost.command(D, ' visible ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF])
result = await discoveredHost.command(D, ' visible opencode-go/missing')
assert.equal(result.kind, 'error'); assert.match(result.text, /未知的 OpenCode 模型/)
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF])
result = await discoveredHost.command(D, ' allow opencode-go/brand-new-model')
assert.equal(result.kind, 'error'); assert.match(result.text, /未在显示设置中勾选/)
result = await discoveredHost.command(D, ' allow ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).av, [DSF])
assert.equal(decode(discoveredHost.effective(D)).m, DSF)
result = await discoveredHost.command(D, ' hide ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [])
result = await discoveredHost.command(D, ' visible reset')
assert.equal(result.kind, 'success')
assert.deepEqual(decode(discoveredHost.effective(D)).mv, [DSF])
assert.deepEqual(decode(discoveredHost.effective(D)).av, [])
await cleanupDiscovered()
discoveredHost.restore()

// 默认发现超时需覆盖 OpenCode 冷启动（实测约 8.1 秒）。
const defaultDiscoveryHost = createHost({
  modelsOutput: 'opencode-go/deepseek-v4.1-flash\n',
})
const cleanupDefaultDiscovery = await apply(defaultDiscoveryHost.ctx, {
  ...config,
  discoverModels: true,
  includeDiscovered: true,
})
assert.deepEqual(defaultDiscoveryHost.delays, [15000], 'default model-discovery timeout is 15s')
await cleanupDefaultDiscovery()
defaultDiscoveryHost.restore()

// --- 发现失败、后台重试调度与手动刷新 ------------------------------------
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

// 在目录变化前，先让一个 Agent 拥有作用域内描述符。
result = await refreshHost.command(RF_OFF, ' off')
assert.equal(result.kind, 'success')
assert.match(result.text, /模型发现失败.*\/opencode refresh/)
assert.equal(decode(refreshHost.effective(RF_OFF)).ds, 'failed')

// CLI 恢复后，手动刷新会重建目录并同步两个描述符层。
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

// 刷新不会重复登记条目；从 CLI 消失的模型仍可见但标为不可用。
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

// 让两个 Agent 停留在非默认状态，然后验证卸载清理完整。
await host.command(A, ' off')
await host.command(B, ' show ' + KIMI)
await host.command(B, ' model ' + KIMI)
result = await host.command(B, ' force on')
assert.equal(result.kind, 'success')
assert.equal(B.scopedTools.size, 1)
assert.equal(A.scopedCommands.size, 1); assert.equal(B.scopedCommands.size, 1)
await cleanup()
assert.equal(host.globalCommands.size, 0)
assert.equal(host.tools.size, 0)
assert.equal(host.providers.size, 0)
assert.equal(host.guards.size, 0)
assert.equal(A.restrictions.length, 0); assert.equal(A.scopedCommands.size, 0)
assert.equal(B.restrictions.length, 0); assert.equal(B.scopedCommands.size, 0)
assert.equal(B.scopedTools.size, 0, '卸载插件会释放强制委派的作用域工具覆盖')
host.restore()

// --- 并发状态命令基于最新状态串行化 --------------------------------------
const raceHost = createHost()
const cleanupRace = await apply(raceHost.ctx, { ...config, discoverModels: false })
const R = raceHost.agent('R')
await raceHost.command(R, ' show ' + KIMI)
const modelThenOff = await Promise.all([
  raceHost.command(R, ' model ' + KIMI),
  raceHost.command(R, ' off'),
])
assert.deepEqual(modelThenOff.map(item => item.kind), ['success', 'success'])
assert.deepEqual({ e: decode(raceHost.effective(R)).e, m: decode(raceHost.effective(R)).m }, { e: 0, m: KIMI })
assert.equal(R.restrictions.length, 1)
assert.equal(R.scopedCommands.size, 1)

// 从开启开始，关闭与选择模型竞态后必须保持关闭。
const RS = raceHost.agent('RS')
await raceHost.command(RS, ' show ' + KIMI)
const offThenModel = await Promise.all([
  raceHost.command(RS, ' off'),
  raceHost.command(RS, ' model ' + KIMI),
])
assert.deepEqual(offThenModel.map(item => item.kind), ['success', 'success'])
assert.deepEqual({ e: decode(raceHost.effective(RS)).e, m: decode(raceHost.effective(RS)).m }, { e: 0, m: KIMI })
await cleanupRace()
raceHost.restore()

// --- 关闭与卸载会中止运行中的调用，且不影响其他 Agent ---------------------
const tick = () => new Promise(resolve => setImmediate(resolve))
const capture = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }))
const inflightHost = createHost({ manualRuns: true })
const cleanupInflight = await apply(inflightHost.ctx, { ...config, discoverModels: false })
const X = inflightHost.agent('X')
const Y = inflightHost.agent('Y')

// 切换 Agent 关闭时，其主模型工具调用会被中止。
const toolOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'x long tool', model: DSF },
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

// external provider 运行也会被中止，并以 aborted 结束。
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

// 一个 Agent 可以在不同 lane 上同时拥有多个运行中调用（工具声明为并发安全）；
// 结果独立结算，关闭时仍会取消其余调用。
result = await inflightHost.command(X, ' on')
assert.equal(result.kind, 'success')
const parallelAOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { lane: 'parallel-a', prompt: 'x parallel a', model: DSF },
  { agent: X, signal: new AbortController().signal },
))
const parallelBOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { lane: 'parallel-b', prompt: 'x parallel b', model: DSF },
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

// 关闭 X 绝不影响 Y 的运行中调用，Y 完成的结果仍正常。
result = await inflightHost.command(X, ' on')
assert.equal(result.kind, 'success')
const xAgainOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'x again', model: DSF },
  { agent: X, signal: new AbortController().signal },
))
const yOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'y work', model: DSF },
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

// 销毁活跃 Agent 会中止它自己的运行中调用。
const Z = inflightHost.agent('Z')
const zOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'z disposed', model: DSF },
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

// 插件卸载会中止所有剩余运行中的调用，并拦截新的启动。
const providerAfterCleanup = inflightHost.providers.get('opencode')
const toolAfterCleanup = inflightHost.tools.get('opencode_run')
const yLastOutcome = capture(inflightHost.tools.get('opencode_run').execute(
  { prompt: 'y teardown', model: DSF },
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

// --- 持久 worker 复用、lane 隔离与上下文轮换/交接 -------------------------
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

// 第一次调用为工作流打开一个归档会话。
let workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'first tests', model: DSF },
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

// 达到预算不会立即支付交接成本，要等到该 lane 再次被使用。
assert.equal(workerHost.spawns.length, 1)

// 同一 lane 的下一个任务：旧会话撰写备忘录，然后新会话带着该备忘录开始；
// 主模型只收到最终结果。
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'second tests', model: DSF },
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
const [firstWorkerJob, secondWorkerJob] = [...workerHost.jobRecords.values()]
await Promise.all([firstWorkerJob.settled, secondWorkerJob.settled])
assert.deepEqual(decode(workerHost.effective(W)).ju[firstWorkerJob.id], [90, 15, 0, 0, 0, 105, 1])
assert.deepEqual(decode(workerHost.effective(W)).ju[secondWorkerJob.id], [220, 25, 0, 0, 0, 245, 2], 'success rotation counts handoff + main usage')

// 继任会话会复用于下一个任务，不重复注入备忘录。
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'third tests', model: DSF },
  { agent: W, signal: new AbortController().signal },
)
const continuedSpawn = workerHost.spawns.at(-1)
assert.deepEqual(continuedSpawn.argv, [EXE, 'run', '--format', 'json', '--model', DSF, '--session', 'ses_stub_2', 'third tests'])
assert.equal(workerResult.output, 'third result')
assert.equal(workerResult.workerGeneration, 2)
assert.equal(workerResult.handoffUsed, false)

// 不同工作流拥有自己的 worker/会话，不会混入测试 lane。
workerResult = await workerHost.tools.get('opencode_run').execute(
  { lane: 'Docs', prompt: 'docs task', model: DSF },
  { agent: W, signal: new AbortController().signal },
)
const docsSpawn = workerHost.spawns.at(-1)
assert.equal(docsSpawn.argv.includes('--session'), false)
assert.equal(docsSpawn.argv[docsSpawn.argv.indexOf('--title') + 1], 'DSH worker: docs')
assert.equal(workerResult.lane, 'docs')
assert.equal(workerResult.output, 'docs result')

// external provider 把模型撰写的 label 当作 lane：相同 label 复用，不同 label
// 获得另一个会话（并可并行运行）。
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

// --- 模型交接失败时回退到有界机械记录 ------------------------------------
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
  { lane: 'ops', prompt: 'fallback one', model: DSF },
  { agent: F, signal: new AbortController().signal },
)
assert.equal(fallbackResult.rotationPending, true)
assert.equal(fallbackResult.workerGeneration, 1)
fallbackResult = await fallbackHost.tools.get('opencode_run').execute(
  { lane: 'ops', prompt: 'fallback two', model: DSF },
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

// --- 同 lane 调用串行；不同 lane 已并发运行 --------------------------------
const queueHost = createHost({ manualRuns: true })
const cleanupQueue = await apply(queueHost.ctx, { ...config })
const Q = queueHost.agent('Q')
const queueFirst = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'queue first', model: DSF },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
const queueSecond = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'tests', prompt: 'queue second', model: DSF },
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

// 关闭还会中止仍在 FIFO 中等待的后续调用：它绝不会启动。
const queuedCancelFirst = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'cancel-lane', prompt: 'queue cancel first', model: DSF },
  { agent: Q, signal: new AbortController().signal },
))
await tick()
const queuedCancelSecond = capture(queueHost.tools.get('opencode_run').execute(
  { lane: 'cancel-lane', prompt: 'queue cancel second', model: DSF },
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

// --- 终态绝不能被吞成成功的空输出 ----------------------------------------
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
  { lane: 'hang-no-text', prompt: 'hang forever', timeoutMs: 40, maxOutputBytes: 16000, model: DSF },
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

// 超时后同一 lane 仍可继续使用，并续接它此前报告的会话 ID。
const recoveredPromise = dshToolResult(
  timeoutHost.tools.get('opencode_run'),
  { lane: 'hang-no-text', prompt: 'next task after timeout', timeoutMs: 1000, model: DSF },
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
const recoveredJob = [...timeoutHost.jobRecords.values()].at(-1)
await recoveredJob.settled
assert.equal(recoveredJob.status, 'completed')
await cleanupTimeout()
timeoutHost.restore()

// 在收到任何文本前以退出码 0 结束，是一种独立而明确的空输出成功。
const emptyHost = createHost({ runText: '' })
const cleanupEmpty = await apply(emptyHost.ctx, { ...config })
const E = emptyHost.agent('E')
const normalEmpty = await dshToolResult(
  emptyHost.tools.get('opencode_run'),
  { lane: 'normal-empty', prompt: 'finish without text', model: DSF },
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

// 已部分输出的助手回答在超时后仍保留，并附带活动与 stderr 诊断。
const partialHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupPartial = await apply(partialHost.ctx, { ...config })
const P = partialHost.agent('P')
const partialPromise = dshToolResult(
  partialHost.tools.get('opencode_run'),
  { lane: 'partial-before-timeout', prompt: 'emit some text then hang', timeoutMs: 80, maxOutputBytes: 16000, model: DSF },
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

// 非零退出：真实失败，不是成功消息；保留 stderr 尾部与部分输出。
const exitHost = createHost({ manualRuns: true, runText: 'partial-before-exit', tokens: null })
const cleanupExit = await apply(exitHost.ctx, { ...config })
const XO = exitHost.agent('XO')
const exitPromise = dshToolResult(
  exitHost.tools.get('opencode_run'),
  { lane: 'exit-seven', prompt: 'exit nonzero', timeoutMs: 500, model: DSF },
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

// 信号终止有独立分类，并报告信号。
const signalHost = createHost({ manualRuns: true, runText: '', tokens: null })
const cleanupSignal = await apply(signalHost.ctx, { ...config })
const S = signalHost.agent('S')
const signalPromise = dshToolResult(
  signalHost.tools.get('opencode_run'),
  { lane: 'killed-by-signal', prompt: 'terminate by signal', timeoutMs: 500, model: DSF },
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

// 可解析但无法执行的文件在启动时同步失败，仍属于真实的启动失败。
const spawnThrowHost = createHost({ spawnFailure: new Error('EACCES: permission denied') })
const cleanupSpawnThrow = await apply(spawnThrowHost.ctx, { ...config })
const ST = spawnThrowHost.agent('ST')
const spawnThrown = await dshToolResult(
  spawnThrowHost.tools.get('opencode_run'),
  { lane: 'unexecutable-cli', prompt: 'cannot spawn', timeoutMs: 250, model: DSF },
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

// 启动后 provider 拒绝仍保留已收集输出，且不会误标为非零退出。
const rejectHost = createHost({
  rejectRunDone: new Error('provider transport closed'),
  runText: 'partial-before-provider-error',
  rejectStderr: 'stderr-after-spawn',
})
const cleanupReject = await apply(rejectHost.ctx, { ...config })
const RJ = rejectHost.agent('RJ')
const rejected = await dshToolResult(
  rejectHost.tools.get('opencode_run'),
  { lane: 'provider-reject', prompt: 'reject after spawn', timeoutMs: 250, model: DSF },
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

// 空的外部 provider prompt 在登记任务或启动 CLI 之前就被拒绝。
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

// external provider 消费同一个终态对象：有限超时是错误，不是正常空结果。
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

// --- 默认锁定当前模型、多模型路由显式开关、作用域工具覆盖与排队复核 -------
const routingHost = createHost()
const cleanupRouting = await apply(routingHost.ctx, {
  ...config,
  discoverModels: false,
  models: [
    { id: DSF, label: 'DeepSeek V4.1 Flash 1214' },
    { id: KIMI, label: 'Kimi K3.1 Pro' },
    { id: GLM, label: 'GLM-5.4' },
  ],
})
const ROUTING_A = routingHost.agent('ROUTING-A')
const ROUTING_B = routingHost.agent('ROUTING-B')
const ROUTING_D = routingHost.agent('ROUTING-D')
const routingBaseTool = routingHost.tools.get('opencode_run')
assert.deepEqual(routingBaseTool.parameters.required, ['lane', 'prompt'])
assert.deepEqual(routingBaseTool.parameters.properties.model.enum, [DSF])
assert.match(routingBaseTool.description, /MODEL ROUTING/)
assert.match(routingBaseTool.guidance.text, /When only one model is allowed/)
assert.equal(routingHost.resolvedTool(ROUTING_B, 'opencode_run'), routingBaseTool)
assert.equal(ROUTING_B.scopedTools.size, 0)

// 默认显示设置只勾选默认模型 1214：其他模型与未知模型都在启动前拒绝，零 job 零 spawn。
const defaultSpawnsBefore = routingHost.spawns.length
const defaultJobsBefore = routingHost.jobRecords.size
for (const model of [KIMI, GLM, 'opencode-go/not-real']) {
  await assert.rejects(
    routingHost.tools.get('opencode_run').execute(
      { lane: 'not-allowed-' + model, prompt: 'must reject not allowed', model },
      { agent: ROUTING_A, signal: new AbortController().signal },
    ),
    error => /不在当前会话允许的模型集合|未知的 OpenCode 模型/.test(error.message),
  )
}
assert.equal(routingHost.spawns.length, defaultSpawnsBefore, '未勾选模型不启动 CLI')
assert.equal(routingHost.jobRecords.size, defaultJobsBefore, '未勾选模型不登记 job')
result = await routingHost.tools.get('opencode_run').execute(
  { lane: 'default-omit', prompt: 'default model omit' },
  { agent: ROUTING_A, signal: new AbortController().signal },
)
assertRunCall(routingHost.spawns.at(-1).argv, { model: DSF, prompt: 'default model omit' })
await [...routingHost.jobRecords.values()].at(-1).settled
result = await routingHost.tools.get('opencode_run').execute(
  { lane: 'default-explicit', prompt: 'default model explicit', model: DSF },
  { agent: ROUTING_A, signal: new AbortController().signal },
)
assertRunCall(routingHost.spawns.at(-1).argv, { model: DSF, prompt: 'default model explicit' })
await [...routingHost.jobRecords.values()].at(-1).settled

// 总菜单 show 只扩大初级菜单显示；必须在初级菜单二次 allow 才扩大允许集合。
result = await routingHost.command(ROUTING_A, ' show ' + KIMI)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).mv, [DSF, KIMI])
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).av, [DSF], 'show does not allow delegation')
const shownOnlyTool = routingHost.resolvedTool(ROUTING_A, 'opencode_run')
assert.deepEqual(shownOnlyTool.parameters.properties.model.enum, [DSF])
assert.deepEqual(shownOnlyTool.parameters.required, ['lane', 'prompt'])
result = await routingHost.command(ROUTING_A, ' allow ' + KIMI)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).av, [DSF, KIMI])
assert.equal(ROUTING_A.scopedTools.size, 1)
const twoAllowedTool = routingHost.resolvedTool(ROUTING_A, 'opencode_run')
assert.notEqual(twoAllowedTool, routingBaseTool)
assert.deepEqual(twoAllowedTool.parameters.required, ['lane', 'prompt', 'model'])
assert.deepEqual(twoAllowedTool.parameters.properties.model.enum, [DSF, KIMI])
assert.match(twoAllowedTool.guidance.text, /MODEL ROUTING/)
assert.match(twoAllowedTool.guidance.text, /allows two or more models/)
assert.ok(twoAllowedTool.guidance.text.includes(`DeepSeek V4.1 Flash 1214 (${DSF})`))
assert.ok(twoAllowedTool.guidance.text.includes(`Kimi K3.1 Pro (${KIMI})`))
assert.equal(twoAllowedTool.guidance.text.includes('GLM-5.4'), false)
assert.equal(routingHost.resolvedTool(ROUTING_B, 'opencode_run'), routingBaseTool, '其他 Agent 仍使用默认工具')
assert.deepEqual(routingHost.tools.get('opencode_run').parameters.properties.model.enum, [DSF], '全局默认工具仍只含默认模型')

// 允许集合两项时省略 model 在启动前拒绝。
const multiSpawnsBefore = routingHost.spawns.length
const multiJobsBefore = routingHost.jobRecords.size
await assert.rejects(
  routingHost.tools.get('opencode_run').execute(
    { lane: 'multi-missing', prompt: 'must choose an allowed model' },
    { agent: ROUTING_A, signal: new AbortController().signal },
  ),
  error => /model is required when two or more models are allowed/.test(error.message),
)
assert.equal(routingHost.spawns.length, multiSpawnsBefore)
assert.equal(routingHost.jobRecords.size, multiJobsBefore)

// 显式传允许集合内的 Kimi 合法，且不修改用户当前模型；未勾选的 GLM 与未知模型仍被拒绝。
result = await routingHost.tools.get('opencode_run').execute(
  { lane: 'route-kimi', prompt: 'route to allowed kimi', model: KIMI },
  { agent: ROUTING_A, signal: new AbortController().signal },
)
assertRunCall(routingHost.spawns.at(-1).argv, { model: KIMI, prompt: 'route to allowed kimi' })
assert.equal(decode(routingHost.effective(ROUTING_A)).m, DSF, '单次路由不修改用户当前模型')
await [...routingHost.jobRecords.values()].at(-1).settled
const rejectedBefore = routingHost.spawns.length
await assert.rejects(
  routingHost.tools.get('opencode_run').execute(
    { lane: 'route-glm-hidden', prompt: 'must reject hidden glm', model: GLM },
    { agent: ROUTING_A, signal: new AbortController().signal },
  ),
  error => /不在当前会话允许的模型集合/.test(error.message),
)
await assert.rejects(
  routingHost.tools.get('opencode_run').execute(
    { lane: 'route-unknown', prompt: 'must reject unknown', model: 'opencode-go/not-real' },
    { agent: ROUTING_A, signal: new AbortController().signal },
  ),
  error => /未知的 OpenCode 模型/.test(error.message),
)
assert.equal(routingHost.spawns.length, rejectedBefore)

// 选择未勾选的模型被拒绝；先勾选再选择 Kimi，当前模型与允许集合分离。
result = await routingHost.command(ROUTING_A, ' model ' + GLM)
assert.equal(result.kind, 'error'); assert.match(result.text, /未在显示菜单/)
result = await routingHost.command(ROUTING_A, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(decode(routingHost.effective(ROUTING_A)).m, KIMI)
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).mv, [DSF, KIMI])

// 隐藏非当前模型 DSF 收窄允许集合；旧 schema 持有者传 DSF 被后端实时拒绝。
result = await routingHost.command(ROUTING_A, ' hide ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).mv, [KIMI])
const soloAllowedTool = routingHost.resolvedTool(ROUTING_A, 'opencode_run')
assert.notEqual(soloAllowedTool, twoAllowedTool)
assert.deepEqual(soloAllowedTool.parameters.required, ['lane', 'prompt'])
assert.deepEqual(soloAllowedTool.parameters.properties.model.enum, [KIMI])
assert.equal(soloAllowedTool.guidance.text.includes('DeepSeek V4.1 Flash 1214'), false)
const staleSpawnsBefore = routingHost.spawns.length
await assert.rejects(
  twoAllowedTool.execute(
    { lane: 'stale-two', prompt: 'old schema must reject hidden DSF', model: DSF },
    { agent: ROUTING_A, signal: new AbortController().signal },
  ),
  error => /不在当前会话允许的模型集合/.test(error.message),
)
assert.equal(routingHost.spawns.length, staleSpawnsBefore)
result = await routingHost.tools.get('opencode_run').execute(
  { lane: 'solo-kimi', prompt: 'solo allowed kimi' },
  { agent: ROUTING_A, signal: new AbortController().signal },
)
assertRunCall(routingHost.spawns.at(-1).argv, { model: KIMI, prompt: 'solo allowed kimi' })
await [...routingHost.jobRecords.values()].at(-1).settled

// 隐藏当前模型会同时移出允许集合；重新显示并二次允许 GLM 后允许集合再次变化。
result = await routingHost.command(ROUTING_A, ' hide ' + KIMI)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).mv, [])
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).av, [])
result = await routingHost.command(ROUTING_A, ' show ' + GLM)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).mv, [GLM])
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).av, [])
result = await routingHost.command(ROUTING_A, ' allow ' + GLM)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(routingHost.effective(ROUTING_A)).av, [GLM])
const restoredAllowedTool = routingHost.resolvedTool(ROUTING_A, 'opencode_run')
assert.deepEqual(restoredAllowedTool.parameters.properties.model.enum, [GLM])
assert.deepEqual(restoredAllowedTool.parameters.required, ['lane', 'prompt'])
// 强制委派与允许集合共同重建作用域工具。
result = await routingHost.command(ROUTING_A, ' force on')
assert.equal(result.kind, 'success')
const forcedAllowedTool = routingHost.resolvedTool(ROUTING_A, 'opencode_run')
assert.notEqual(forcedAllowedTool, restoredAllowedTool)
assert.equal(forcedAllowedTool.guidance.section, 'tool:opencode_run:force')
assert.deepEqual(forcedAllowedTool.parameters.properties.model.enum, [GLM])
result = await routingHost.command(ROUTING_A, ' force off')
assert.equal(result.kind, 'success')

// 排队任务在真正启动前复核实时允许集合：收窄显示集合后旧模型排队任务不启动。
const modelQueueHost = createHost({ manualRuns: true })
const cleanupModelQueue = await apply(modelQueueHost.ctx, {
  ...config,
  discoverModels: false,
  models: [
    { id: DSF, label: 'DeepSeek V4.1 Flash 1214' },
    { id: KIMI, label: 'Kimi K3.1 Pro' },
    { id: GLM, label: 'GLM-5.4' },
  ],
})
const MQ = modelQueueHost.agent('MODEL-QUEUE')
result = await modelQueueHost.command(MQ, ' show ' + KIMI)
assert.equal(result.kind, 'success')
const mqFirst = capture(modelQueueHost.tools.get('opencode_run').execute(
  { lane: 'mq-lane', prompt: 'held first task', model: DSF },
  { agent: MQ, signal: new AbortController().signal },
))
await tick()
const mqSecond = capture(modelQueueHost.tools.get('opencode_run').execute(
  { lane: 'mq-lane', prompt: 'queued second task', model: DSF },
  { agent: MQ, signal: new AbortController().signal },
))
await tick()
assert.equal(modelQueueHost.runs.length, 1, '同 lane 第二个任务在排队')
result = await modelQueueHost.command(MQ, ' model ' + KIMI)
assert.equal(result.kind, 'success')
result = await modelQueueHost.command(MQ, ' hide ' + DSF)
assert.equal(result.kind, 'success')
assert.deepEqual(decode(modelQueueHost.effective(MQ)).mv, [KIMI])
const mqFirstRun = modelQueueHost.runs[0]
mqFirstRun.finish(0)
const mqFirstResult = await mqFirst
assert.equal(mqFirstResult.ok, true, '已启动任务不因允许集合收窄被自动终止')
await tick()
assert.equal(modelQueueHost.runs.length, 1, '排队任务在启动前复核失败，不交给 CLI')
const mqSecondResult = await mqSecond
assert.equal(mqSecondResult.ok, false)
assert.match(mqSecondResult.error.message, /不在当前会话允许的模型集合|任务未启动/)
const mqJobs = [...modelQueueHost.jobRecords.values()]
assert.equal(mqJobs[0].status, 'completed')
assert.equal(mqJobs[1].status, 'failed')
await cleanupModelQueue()
modelQueueHost.restore()

// Agent 销毁与插件卸载都会释放作用域工具覆盖。
result = await routingHost.command(ROUTING_D, ' show ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(ROUTING_D.scopedTools.size, 1)
routingHost.handlers.get('agent/disposed')({ agent: ROUTING_D })
await tick()
assert.equal(ROUTING_D.scopedTools.size, 0, 'Agent 销毁释放作用域工具覆盖')
assert.equal(ROUTING_A.scopedTools.size, 1)
await cleanupRouting()
assert.equal(routingHost.globalCommands.size, 0)
assert.equal(routingHost.tools.size, 0)
assert.equal(routingHost.providers.size, 0)
assert.equal(ROUTING_A.scopedTools.size, 0, '插件卸载释放作用域工具覆盖')
routingHost.restore()

// 当前模型在发现结果中不可用：拒绝启动且不登记 job。
const unavailableRoutingHost = createHost({
  modelsOutput: `${DSF}\n`,
  versionOutput: 'opencode 9.9.9-route\n',
})
const cleanupUnavailableRouting = await apply(unavailableRoutingHost.ctx, {
  ...config,
  model: KIMI,
  discoverModels: true,
  discoveryTimeoutMs: 1234,
  models: [{ id: KIMI, label: 'Kimi K3.1 Pro' }],
})
const UNAVAILABLE_AGENT = unavailableRoutingHost.agent('UNAVAILABLE')
const unavailableTool = unavailableRoutingHost.tools.get('opencode_run')
assert.deepEqual(unavailableTool.parameters.required, ['lane', 'prompt'])
assert.deepEqual(unavailableTool.parameters.properties.model.enum, [KIMI])
const unavailableSpawnsBefore = unavailableRoutingHost.spawns.length
await assert.rejects(
  unavailableTool.execute(
    { lane: 'unavailable-fallback', prompt: 'must reject unavailable active fallback' },
    { agent: UNAVAILABLE_AGENT, signal: new AbortController().signal },
  ),
  error => /当前不可用/.test(error.message),
)
await assert.rejects(
  unavailableTool.execute(
    { lane: 'unavailable-explicit', prompt: 'must reject unavailable explicit', model: KIMI },
    { agent: UNAVAILABLE_AGENT, signal: new AbortController().signal },
  ),
  error => /当前不可用/.test(error.message),
)
await assert.rejects(
  unavailableRoutingHost.providers.get('opencode').start({
    parent: UNAVAILABLE_AGENT,
    prompt: [{ type: 'text', text: 'provider must reject unavailable current model' }],
    cwd: WORK,
    signal: new AbortController().signal,
  }),
  error => /当前不可用/.test(error.message),
)
assert.equal(unavailableRoutingHost.spawns.length, unavailableSpawnsBefore, '不可用模型不启动 CLI')
assert.equal(unavailableRoutingHost.jobRecords.size, 0, '不可用模型不登记后台任务')
await cleanupUnavailableRouting()
unavailableRoutingHost.restore()

// 空模型目录：不生成空 enum（非法 JSON Schema），且没有有效模型时明确报错，不静默使用 CLI 默认模型。
const emptyCatalogHost = createHost()
const cleanupEmptyCatalog = await apply(emptyCatalogHost.ctx, { discoverModels: false, models: [] })
const EMPTY_CATALOG_AGENT = emptyCatalogHost.agent('EMPTY-CATALOG')
const emptyCatalogTool = emptyCatalogHost.tools.get('opencode_run')
assert.equal(Object.hasOwn(emptyCatalogTool.parameters.properties, 'model'), false, '空目录时完全不生成 model 属性')
assert.deepEqual(emptyCatalogTool.parameters.required, ['lane', 'prompt'])
assert.match(emptyCatalogTool.guidance.text, /No valid OpenCode CLI model is available/)
assert.match(emptyCatalogTool.description, /No valid OpenCode CLI model is available/)
assert.doesNotMatch(emptyCatalogTool.description, /model argument is required/)
await assert.rejects(
  emptyCatalogTool.execute(
    { lane: 'empty-catalog', prompt: 'must fail without a valid model' },
    { agent: EMPTY_CATALOG_AGENT, signal: new AbortController().signal },
  ),
  error => /没有允许主模型委派的 OpenCode 模型/.test(error.message),
)
assert.equal(emptyCatalogHost.spawns.length, 0, '无有效模型不启动 CLI')
assert.equal(emptyCatalogHost.jobRecords.size, 0, '无有效模型不登记 job')
await cleanupEmptyCatalog()
emptyCatalogHost.restore()

// --- 任务 token 累计、终态 tokenUsage 与描述符 ju -------------------------
const tokenFailHost = createHost({
  runText(prompt, meta) {
    if (meta.isHandoff) return 'TOKEN-HANDOFF-MEMO'
    if (prompt.includes('fail main')) return 'partial token failure text'
    if (prompt.includes('seed tokens')) return 'seed tokens result'
    return 'other token result'
  },
  tokens(prompt, meta) {
    if (meta.isHandoff) return { input: 25, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
    if (prompt.includes('seed tokens')) return { input: 15, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
    if (prompt.includes('fail main')) return { input: 30, output: 10, reasoning: 3, cache: { read: 4, write: 2 } }
    return { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
  },
  runExitCode(prompt, meta) {
    if (meta.isHandoff) return 0
    if (prompt.includes('fail main')) return 5
    return 0
  },
})
const cleanupTokenFail = await apply(tokenFailHost.ctx, { ...config, discoverModels: false, rotateAtTokens: 20 })
const TOKEN_FAIL_AGENT = tokenFailHost.agent('TOKEN-FAIL')
await tokenFailHost.tools.get('opencode_run').execute(
  { lane: 'usage-lane', prompt: 'seed tokens', model: DSF },
  { agent: TOKEN_FAIL_AGENT, signal: new AbortController().signal },
)
const seedTokenJob = [...tokenFailHost.jobRecords.values()].at(-1)
await seedTokenJob.settled
assert.deepEqual(decode(tokenFailHost.effective(TOKEN_FAIL_AGENT)).ju[seedTokenJob.id], [15, 5, 0, 0, 0, 20, 1])
const tokenFailResult = await dshToolResult(
  tokenFailHost.tools.get('opencode_run'),
  { lane: 'usage-lane', prompt: 'fail main after handoff', model: DSF },
  { agent: TOKEN_FAIL_AGENT, signal: new AbortController().signal },
)
assert.equal(tokenFailResult.isError, true)
assert.equal(tokenFailResult.error.failureKind, 'nonzero')
assert.deepEqual(tokenFailResult.error.terminal.tokenUsage, {
  input: 55, output: 15, reasoning: 3, cacheRead: 4, cacheWrite: 2, total: 79, steps: 2,
})
assert.equal(Object.isFrozen(tokenFailResult.error.terminal.tokenUsage), true)
const tokenFailJob = [...tokenFailHost.jobRecords.values()].at(-1)
await tokenFailJob.settled
assert.equal(tokenFailJob.status, 'failed')
assert.doesNotMatch(tokenFailJob.label, /token/i)
const tokenFailState = decode(tokenFailHost.effective(TOKEN_FAIL_AGENT))
assert.deepEqual(tokenFailState.ju[tokenFailJob.id], [55, 15, 3, 4, 2, 79, 2], 'handoff + main CLI 调用都计入任务')
await cleanupTokenFail()
tokenFailHost.restore()

// 单次任务内多个 step_finish 的用量按五类累计，steps 记录已计量步数。
const multiTokenHost = createHost({ manualRuns: true, runText: 'multi-step-output', tokens: null })
const cleanupMultiToken = await apply(multiTokenHost.ctx, { ...config, discoverModels: false })
const MULTI_AGENT = multiTokenHost.agent('MULTI')
const multiPromise = dshToolResult(
  multiTokenHost.tools.get('opencode_run'),
  { lane: 'multi-step', prompt: 'emit two steps', model: DSF },
  { agent: MULTI_AGENT, signal: new AbortController().signal },
)
await tick()
const multiRun = multiTokenHost.runs[0]
multiRun.emit({ type: 'step_finish', part: { type: 'finish', tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } } } })
multiRun.emit({ type: 'step_finish', part: { type: 'finish', tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 6, write: 7 } } } })
multiRun.finish(0, null)
const multiResult = await multiPromise
assert.equal(multiResult.isError, false)
assert.equal(multiResult.value.output, 'multi-step-output')
const multiJob = [...multiTokenHost.jobRecords.values()].at(-1)
await multiJob.settled
assert.equal(multiJob.status, 'completed')
assert.equal(multiJob.output, 'multi-step-output')
assert.doesNotMatch(multiJob.label, /token/i)
assert.deepEqual(decode(multiTokenHost.effective(MULTI_AGENT)).ju[multiJob.id], [30, 7, 1, 9, 11, 58, 2])
await cleanupMultiToken()
multiTokenHost.restore()

// 运行中的任务按 step_finish 实时发布累计用量，客户端无需等待结算即可看到增长。
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms))
const liveTokenHost = createHost({ manualRuns: true, runText: 'live token output', tokens: null })
const cleanupLiveToken = await apply(liveTokenHost.ctx, { ...config, discoverModels: false })
const LIVE_TOKEN_AGENT = liveTokenHost.agent('LIVE-TOKEN')
const liveTokenPromise = dshToolResult(
  liveTokenHost.tools.get('opencode_run'),
  { lane: 'live-token', prompt: 'stream cumulative tokens', model: DSF },
  { agent: LIVE_TOKEN_AGENT, signal: new AbortController().signal },
)
await tick()
const liveTokenRun = liveTokenHost.runs[0]
const liveTokenJob = [...liveTokenHost.jobRecords.values()].at(-1)
assert.equal(liveTokenJob.status, 'running')
assert.equal(decode(liveTokenHost.effective(LIVE_TOKEN_AGENT)).ju, undefined, '运行中尚未收到 step_finish 时不发布空统计')
liveTokenRun.emit({ type: 'step_finish', part: { type: 'finish', tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } } } })
await waitMs(220)
assert.equal(liveTokenJob.status, 'running', '发布运行中用量不得提前结算任务')
assert.deepEqual(decode(liveTokenHost.effective(LIVE_TOKEN_AGENT)).ju[liveTokenJob.id], [10, 2, 1, 3, 4, 20, 1], '首个 step_finish 后运行中描述符即携带累计用量')
assert.match(liveTokenJob.progress, /已累计 Token 20（1 步）/, '运行中进度同步显示累计 Token')
liveTokenRun.emit({ type: 'step_finish', part: { type: 'finish', tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 6, write: 7 } } } })
await waitMs(380)
assert.deepEqual(decode(liveTokenHost.effective(LIVE_TOKEN_AGENT)).ju[liveTokenJob.id], [30, 7, 1, 9, 11, 58, 2], '后续 step_finish 继续累加并节流发布')
assert.equal(liveTokenJob.status, 'running')
liveTokenRun.finish(0, null)
const liveTokenResult = await liveTokenPromise
assert.equal(liveTokenResult.isError, false)
assert.equal(liveTokenResult.value.output, 'live token output')
await liveTokenJob.settled
assert.equal(liveTokenJob.status, 'completed')
assert.equal(liveTokenJob.progress, undefined)
assert.deepEqual(decode(liveTokenHost.effective(LIVE_TOKEN_AGENT)).ju[liveTokenJob.id], [30, 7, 1, 9, 11, 58, 2], '结算保留最终累计')
await cleanupLiveToken()
liveTokenHost.restore()

// 最近任务 token 映射最多保留 32 项并按 jobId 回传。
const boundedTokenHost = createHost()
const cleanupBoundedToken = await apply(boundedTokenHost.ctx, { ...config, discoverModels: false })
const BOUNDED_AGENT = boundedTokenHost.agent('BOUNDED')
const boundedJobIds = []
for (let index = 0; index < 34; index++) {
  await boundedTokenHost.tools.get('opencode_run').execute(
    { lane: `bounded-${index}`, prompt: `bounded task ${index}`, model: DSF },
    { agent: BOUNDED_AGENT, signal: new AbortController().signal },
  )
  const job = [...boundedTokenHost.jobRecords.values()].at(-1)
  await job.settled
  boundedJobIds.push(job.id)
}
const boundedTokenState = decode(boundedTokenHost.effective(BOUNDED_AGENT))
const boundedKeys = Object.keys(boundedTokenState.ju)
assert.equal(boundedKeys.length, 32)
assert.equal(boundedKeys.includes(boundedJobIds[0]), false)
assert.equal(boundedKeys.includes(boundedJobIds[1]), false)
assert.equal(boundedKeys.includes(boundedJobIds[2]), true)
assert.equal(boundedKeys.includes(boundedJobIds[33]), true)
assert.equal(boundedTokenState.ju[boundedJobIds[33]].length, 7)
assert.deepEqual(boundedTokenState.ju[boundedJobIds[33]], [100, 5, 0, 0, 0, 105, 1])
await cleanupBoundedToken()
boundedTokenHost.restore()

// --- Host 侧可靠性：worker 池、失败后会话续接、登记失败清理与销毁竞态 -------
const fifoPool = new WorkerPool()
const fifoAgent = {}
const fifoWorker = fifoPool.workerFor(fifoAgent, { lane: 'fifo', cwd: WORK, model: DSF })
await assert.rejects(
  fifoPool.withTurn(fifoWorker, undefined, async () => { throw new Error('turn failed') }),
  /turn failed/,
)
assert.equal(await fifoPool.withTurn(fifoWorker, undefined, async () => 'next turn'), 'next turn', 'a thrown turn releases the FIFO gate')

const retirePool = new WorkerPool()
const retireAgent = {}
const retireWorkerEntry = retirePool.workerFor(retireAgent, { lane: 'retire', cwd: WORK, model: DSF })
let releaseRetiredFirst
const retiredFirstGate = new Promise((resolve) => { releaseRetiredFirst = resolve })
let markRetiredFirstStarted
const retiredFirstStarted = new Promise((resolve) => { markRetiredFirstStarted = resolve })
const retiredFirstTurn = retirePool.withTurn(retireWorkerEntry, undefined, async () => {
  markRetiredFirstStarted()
  await retiredFirstGate
  return 'first still finishes'
})
await retiredFirstStarted
const retiredQueuedOutcome = capture(retirePool.withTurn(retireWorkerEntry, new AbortController().signal, async () => 'queued'))
retirePool.retireAgent(retireAgent)
const retiredQueued = await retiredQueuedOutcome
assert.equal(retiredQueued.ok, false)
assert.equal(retiredQueued.error.code, 'OPENCODE_WORKER_RETIRED', 'retire rejects queued turns without waiting for a blocked predecessor')
releaseRetiredFirst()
assert.equal(await retiredFirstTurn, 'first still finishes')
await assert.rejects(
  retirePool.withTurn(retireWorkerEntry, undefined, async () => 'after retire'),
  error => error.code === 'OPENCODE_WORKER_RETIRED',
)

// 启动后 provider 拒绝仍推出了 sessionId：下一次同 lane 调用必须续接该会话。
const adoptOptions = { rejectRunDone: new Error('transport closed after session start'), runText: 'adopted worker result' }
const adoptHost = createHost(adoptOptions)
const cleanupAdopt = await apply(adoptHost.ctx, { ...config, discoverModels: false })
const AD = adoptHost.agent('AD')
const adoptFirst = await dshToolResult(
  adoptHost.tools.get('opencode_run'),
  { lane: 'adopt-resume', prompt: 'first fails after session', timeoutMs: 500, model: DSF },
  { agent: AD, signal: new AbortController().signal },
)
assert.equal(adoptFirst.isError, true)
assert.equal(adoptFirst.error.failureKind, 'error')
const adoptSessionId = adoptFirst.error.terminal.sessionId
assert.match(adoptSessionId, /^ses_stub_/, 'failed run still reports the session created before the provider error')
adoptOptions.rejectRunDone = null
const adoptSecond = await adoptHost.tools.get('opencode_run').execute(
  { lane: 'adopt-resume', prompt: 'second continues the session', model: DSF },
  { agent: AD, signal: new AbortController().signal },
)
const adoptSpawns = adoptHost.spawns.filter(spec => spec.argv[1] === 'run')
assert.equal(adoptSpawns.length, 2)
assert.equal(adoptSpawns[1].argv[adoptSpawns[1].argv.indexOf('--session') + 1], adoptSessionId)
assert.equal(adoptSpawns[1].argv.includes('--title'), false)
assert.equal(adoptSecond.output, 'adopted worker result')
await [...adoptHost.jobRecords.values()].at(-1).settled
await cleanupAdopt()
adoptHost.restore()

// jobs.start 在接收并启动 hooks 后抛错：必须取消任务且不得留下不可见 CLI。
const lateJobHost = createHost({ manualRuns: true })
const cleanupLateJob = await apply(lateJobHost.ctx, { ...config, discoverModels: false })
const LJ = lateJobHost.agent('LJ')
let lateJobHooks
lateJobHost.jobs.start = (spec) => {
  lateJobHooks = spec.run({ append() {}, updateProgress() {} })
  throw new Error('registry rejected after hooks')
}
await assert.rejects(
  lateJobHost.tools.get('opencode_run').execute(
    { lane: 'late-job', prompt: 'must not spawn after failed registration', model: DSF },
    { agent: LJ, signal: new AbortController().signal },
  ),
  error => /OpenCode 委派状态登记失败：registry rejected after hooks/.test(error.message),
)
assert.ok(lateJobHooks && typeof lateJobHooks.cancel === 'function')
await lateJobHooks.done.catch(() => {})
await tick()
assert.equal(lateJobHost.spawns.length, 0, 'failed job registration after hooks starts no CLI')
assert.equal(lateJobHost.runs.length, 0)
await cleanupLateJob()
lateJobHost.restore()

// Agent 销毁释放限制、作用域命令与作用域工具覆盖，并拒绝后续直接入口。
const disposeResourcesHost = createHost()
const cleanupDisposeResources = await apply(disposeResourcesHost.ctx, { ...config, discoverModels: false })
const DR_OFF = disposeResourcesHost.agent('DR-OFF')
const DR_FORCE = disposeResourcesHost.agent('DR-FORCE')
await disposeResourcesHost.command(DR_OFF, ' off')
await disposeResourcesHost.command(DR_FORCE, ' model ' + KIMI)
await disposeResourcesHost.command(DR_FORCE, ' force on')
assert.equal(DR_OFF.restrictions.length, 1)
assert.equal(DR_OFF.scopedCommands.size, 1)
assert.equal(DR_FORCE.scopedCommands.size, 1)
assert.equal(DR_FORCE.scopedTools.size, 1)
disposeResourcesHost.handlers.get('agent/disposed')({ agent: DR_OFF })
disposeResourcesHost.handlers.get('agent/disposed')({ agent: DR_FORCE })
await tick()
assert.equal(DR_OFF.restrictions.length, 0, 'agent disposal releases tools.restrict')
assert.equal(DR_OFF.scopedCommands.size, 0, 'agent disposal releases scoped command')
assert.equal(DR_FORCE.scopedCommands.size, 0)
assert.equal(DR_FORCE.scopedTools.size, 0, 'agent disposal releases scoped tool override')
assert.deepEqual(disposeResourcesHost.getAll(DR_OFF).map(entry => entry.name), TOOL_NAMES)
await assert.rejects(
  disposeResourcesHost.tools.get('opencode_run').execute(
    { prompt: 'after agent disposed', model: DSF },
    { agent: DR_OFF, signal: new AbortController().signal },
  ),
  error => /会话已销毁/.test(error.message),
)
await assert.rejects(
  disposeResourcesHost.providers.get('opencode').start({
    parent: DR_FORCE,
    prompt: [{ type: 'text', text: 'after agent disposed' }],
    cwd: WORK,
    signal: new AbortController().signal,
  }),
  error => /会话已销毁/.test(error.message),
)
const disposedCommand = await disposeResourcesHost.command(DR_OFF, ' on')
assert.equal(disposedCommand.kind, 'error')
assert.match(disposedCommand.text, /会话已销毁/)
assert.equal(disposeResourcesHost.spawns.length, 0)
await cleanupDisposeResources()
disposeResourcesHost.restore()

// 卸载发生在状态命令等待异步 disposer 期间：中止转换、释放新旧资源且 cleanup 幂等。
const unloadRaceHost = createHost()
const cleanupUnloadRace = await apply(unloadRaceHost.ctx, { ...config, discoverModels: false })
const UR = unloadRaceHost.agent('UR')
const urCommands = UR.ctx.get('commands')
const originalUrRegister = urCommands.register.bind(urCommands)
let urGate = null
let markUrDisposeStarted
const urDisposeStarted = new Promise((resolve) => { markUrDisposeStarted = resolve })
urCommands.register = (definition) => {
  const dispose = originalUrRegister(definition)
  return async () => {
    if (urGate) {
      markUrDisposeStarted()
      await urGate
    }
    dispose()
  }
}
result = await unloadRaceHost.command(UR, ' show ' + KIMI)
assert.equal(result.kind, 'success')
result = await unloadRaceHost.command(UR, ' model ' + KIMI)
assert.equal(result.kind, 'success')
assert.equal(UR.scopedCommands.size, 1)
let releaseUrGate
urGate = new Promise((resolve) => { releaseUrGate = resolve })
const pendingUrReturn = unloadRaceHost.command(UR, ' model ' + DSF)
await urDisposeStarted
const cleanupUrOne = cleanupUnloadRace()
const cleanupUrTwo = cleanupUnloadRace()
assert.equal(cleanupUrOne, cleanupUrTwo, 'concurrent unload calls share one cleanup promise')
releaseUrGate()
const interruptedUrCommand = await pendingUrReturn
assert.equal(interruptedUrCommand.kind, 'error')
assert.match(interruptedUrCommand.text, /插件已卸载/)
await Promise.all([cleanupUrOne, cleanupUrTwo])
assert.equal(UR.scopedCommands.size, 0)
assert.equal(UR.scopedTools.size, 0)
assert.equal(UR.restrictions.length, 0)
assert.equal(unloadRaceHost.globalCommands.size, 0)
assert.equal(unloadRaceHost.tools.size, 0)
assert.equal(unloadRaceHost.providers.size, 0)
assert.equal(unloadRaceHost.guards.size, 0)
assert.equal(unloadRaceHost.handlers.size, 0)
unloadRaceHost.restore()

console.log('host tests passed: guidance, forced-delegation scoped override, model routing/scoped model enum, token totals/job payload, model catalog/visibility, per-model budgets, worker reuse, rotation/handoff fallback, lane FIFO, concurrency, cancellation, DSH job status/failure feedback, cleanup, Host reliability hardening')
