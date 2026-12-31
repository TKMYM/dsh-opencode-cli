/**
 * OpenCode 桥接与会话级用户控制。
 *
 * 由同一个 Host 插件持有实时会话状态，确保工具、外部子代理 provider 与
 * 人工命令对 CLI 调用模型的认知始终一致：
 *   - `opencode_run` 与 `delegate_to_opencode` 在调用时读取接收方 Agent 当前
 *     选中的模型（用户在菜单里的选择是权威来源）。
 *   - `/opencode`（开关、模型、显示集合、刷新、诊断等）是输入栏按钮与次级
 *     菜单使用的、按会话授权的控制与诊断通道。
 *   - 非默认状态的 Agent 会获得作用域内的 `/opencode` 注册，其带版本的
 *     `definitionId` 携带 {enabled, forceDelegate, model, catalog}。Web Client 从纯读取的
 *     `commands.list(agent)` 恢复状态，不写会话日志。
 *
 * 不使用私有 Remote 命名空间、生成式 codec 或外部 npm 依赖。
 */

import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeTimeoutMs, runUtility, startCli } from './cli.js'
import {
  WorkerPool,
  MAX_HANDOFF_CHARS,
  normalizeLane,
  normalizeRotateAtTokens,
  normalizeRotateAtTokensByModel,
  parseOpenCodeEvents,
  createUsageTotals,
  accumulateUsageTotals,
  buildHandoffPrompt,
  buildWorkerPrompt,
} from './workers.js'

export const name = 'opencode-cli'
export const inject = ['tools', 'workingDirectory', 'subprocess', 'subagents', 'commands', 'jobs']

const OPENCODE_TOOLS = Object.freeze(['opencode_run', 'delegate_to_opencode'])
const DENIED_TOOL_SET = new Set(OPENCODE_TOOLS)
const COMMAND_NAME = 'opencode'
const STATE_TAG = '@local/dsh-opencode-cli/state/v2.'
const MAX_JOB_WAIT_MS = 2_147_483_647
const DISABLED_MESSAGE = 'OpenCode 已在当前会话关闭；请让用户在输入栏重新打开 OpenCode 开关后再调用。'
const DISABLED_RUN_MESSAGE = 'OpenCode 已在当前会话关闭，正在运行的 CLI 调用已中止。'
const AGENT_DISPOSED_MESSAGE = 'OpenCode CLI 调用已中止：会话已销毁。'
const PLUGIN_DISPOSED_MESSAGE = 'OpenCode 插件已卸载，CLI 调用已停止；请重新加载插件后再调用。'
const PLUGIN_UNLOADED_RUN_MESSAGE = 'OpenCode CLI 调用已中止：插件已卸载。'
const RUN_DISPOSED_MESSAGE = 'OpenCode CLI 调用已中止：调用方已释放该任务。'
const DEFAULT_HANDOFF_TIMEOUT_MS = 60_000
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000
const MAX_RECENT_JOB_TOKEN_ENTRIES = 32
const LIVE_TOKEN_PUBLISH_MS = 200
const MODEL_ROUTING_DESCRIPTION = 'MODEL ROUTING — Choose the model argument deliberately for every call from the models currently allowed in this session, based on task difficulty, required capability, and cost/latency. When two or more models are allowed the model argument is required on every opencode_run call; when only one model is allowed it is optional and falls back to that model. Do not route the simplest or mechanical work to the strongest, smartest, or most expensive model just because it is active or strongest; complex implementation or research should use a capable model rather than automatically the cheapest. If all delegated tasks are complex and only one allowed model can handle them, route all of those tasks to that model, but emit a separate opencode_run call per task/lane so each runs in its own CLI subprocess rather than one worker doing everything. The model argument changes only the OpenCode CLI model for that call, not the DSH main model.'
const LOCKED_MODEL_DESCRIPTION = 'MODEL LOCK — This session is locked to the user-selected OpenCode CLI model. The model argument is optional and may be omitted or set only to that model; the Host rejects any other model before creating a job or starting the CLI. The model argument changes only the OpenCode CLI model for that call, not the DSH main model.'
const NO_MODEL_DESCRIPTION = 'No valid OpenCode CLI model is available for this session; opencode_run fails until the user selects an available model or fixes the model configuration.'
const DELEGATION_RECOVERY_GUIDANCE = [
  'QUALITY & RECOVERY — An acknowledgment-only reply, a request to restate the task, or a review that makes no required edits is INCOMPLETE, not success. Treat it as a failed delegation: do not accept it or continue prompting the same persistent lane; retry once in a fresh lowercase lane with a shorter declarative brief that names the first action, allowed files, deliverable, and exact verification command. Verify changed files and test results before reporting.',
  'Timeout and startup recovery — Set timeoutMs by task size: 60000–180000 for short checks, 600000–1200000 for focused implementation, or omit/use 0 for genuinely long work; never use one short timeout for broad exploration. If a call fails before an OpenCode session exists (spawn failure, or an early nonzero exit with no sessionId and no events), retry once on a fresh lane with the same task. If a call times out, narrow or split the scope or raise timeoutMs instead of retrying identically.',
].join('\n')
const HOST_CONTRACT = Object.freeze([
  ['tools', 'register'],
  ['tools', 'guard'],
  ['tools', 'getAll'],
  ['commands', 'register'],
  ['subprocess', 'resolveExecutable'],
  ['subprocess', 'spawn'],
  ['subagents', 'registerProvider'],
  ['jobs', 'start'],
  ['jobs', 'wait'],
  ['workingDirectory', 'get'],
])

/** 激活前使用的能力探测；名称只用于诊断，不做版本号判断。 */
export function missingHostCapabilities(ctx) {
  return HOST_CONTRACT
    .filter(([service, method]) => typeof ctx?.[service]?.[method] !== 'function')
    .map(([service, method]) => `${service}.${method}`)
}

// 面向模型的委派策略。它作为 tool guidance 附加到 opencode_run，DSH 只在当前
// Agent 的 OpenCode 工具可见时渲染它；关闭 OpenCode 会同时隐藏工具与这份策略。
const OFFLOAD_GUIDANCE = [
  'OpenCode delegation policy (active for this session — the plugin switch is ON). The switch grants permission to delegate directly without asking the user, but only when BOTH conditions hold: (a) the task is substantial enough that briefing a worker, waiting for it, and reviewing its result is worth the overhead; and (b) its deliverable and acceptance criteria are independently verifiable. If either condition fails, handle the task directly in the main model — in particular short questions, quick edits or lookups, and tasks requiring your own judgment, design, or security assessment. If the user explicitly asks for your own judgment or says not to delegate, handle it directly; that overrides this permission.',
  'STEP 1 — Decide honestly whether to delegate. Use OpenCode only for qualifying work. Do not hand off short questions, conversational answers, judgment calls, or tasks whose success you could not check from the returned deliverable. Do not force delegation just because the switch is on: handling a non-qualifying task directly is the expected route.',
  'STEP 2 — Parallelize only genuinely independent qualifying work. When two or more qualifying workstreams have separate deliverables and do not depend on each other, emit one opencode_run call per workstream in the SAME assistant message, each with a distinct lowercase lane and a self-contained prompt. One qualifying lane is fine: a single worker call is the right choice for one qualifying task, and there is no quota or benefit in splitting artificially for maximum fan-out. Dependent stages stay ordered. If more independent workstreams exist than available concurrent slots, dispatch what fits now and the rest as slots free.',
  'STEP 3 — Brief, reuse lanes, and verify. Keep requirements, acceptance criteria, worker briefs, final integration, and the user-facing reply in the main model. Each worker prompt must include paths/URLs, constraints, acceptance checks, and the exact concise deliverable wanted. Reuse the same lowercase lane for follow-ups in one workstream; use a new lane for each genuinely independent workstream. Same-lane calls are serialized; different lanes run concurrently. Give concurrent writers disjoint files/directories or isolated worktrees. Use delegate_to_opencode only for background/asynchronous work when listed, with distinct descriptions for independent jobs. Workers remember only their own lane, not this conversation. Before reporting, verify key claims, edits, and tests yourself rather than trusting worker output.',
  'STEP 4 — Recover proportionally. After a timeout, failure, cancellation, empty result, or incomplete output, read the terminal diagnostic (type, lane, jobId, activity, partial text). Retry or continue the same lane — or adjust scope or lane — only when a retry is reasonably likely to address the diagnosed cause. Otherwise fall back directly: handle the task yourself in the main model or use another suitable approach. Retries are optional, not mandatory, and you do not need to prove worker incapacity before falling back.',
].join('\n')

// 强制委派模式：只对开启该模式的 Agent 通过作用域内工具覆盖生效，不污染其他会话。
const FORCE_GUIDANCE_SECTION = 'tool:opencode_run:force'
const FORCE_OFFLOAD_GUIDANCE = [
  'OpenCode delegation policy — FORCED DELEGATION MODE IS ON for this session (the plugin switch is ON and the user enabled "强制委派" in the OpenCode submenu). The mandatory trigger below replaces the normal conditional decision whenever it applies.',
  'MANDATORY TRIGGER — If the user request contains two or more synchronizable steps (two or more actionable steps that can be executed concurrently or independently in the same wave, without one waiting for another), you MUST start delegating to OpenCode in this assistant turn. Do not answer directly, do not do those steps yourself first, and do not ask the user whether to delegate. Emit at least one opencode_run call now. When the steps are separate workstreams, emit one opencode_run call per workstream in the SAME assistant message, each with a distinct lowercase lane and a self-contained prompt so they run in parallel. If one self-contained worker can cover the whole set, one opencode_run call is sufficient, but delegation must begin immediately.',
  'BOUNDARY — Trigger only when the user request itself presents at least two actionable steps that can proceed concurrently or synchronously. A single step, a pure question or conversation, or strictly sequential steps with no parallelizable component does not trigger the mandate; handle those under the normal conditional policy: delegate only substantive, independently verifiable work where briefing, waiting, and review are worthwhile, otherwise handle them in the main model. An explicit user instruction not to delegate in this request overrides this mode.',
  'WHILE DELEGATING — Keep requirements, task decomposition, worker briefs, final integration, verification, and the user-facing answer in the main model. Each worker prompt must include the relevant paths/context, constraints, acceptance checks, and exact deliverable. Same-lane calls run serially; different lanes run concurrently. Verify key claims, edits, and tests before reporting. On timeout, failure, cancellation, empty or incomplete output, read the diagnostic, then retry the same lane or adjust scope when that is likely to help; do not claim success without verification.',
].join('\n')
const OPENCODE_RUN_DESCRIPTION = 'Run one OpenCode execution worker on a separate model/account as a subprocess of this DSH main model. With the plugin switch ON, you have permission to delegate directly without asking only for substantive tasks that are worth the briefing, waiting, and review cost and whose deliverable and acceptance criteria are independently verifiable. Otherwise handle the task directly in the main model, especially short questions and judgment calls; an explicit user request for your own judgment or no delegation overrides this permission. Parallelize only genuinely independent qualifying workstreams: one qualifying lane is fine, and there is no requirement to maximize fan-out. The main model verifies key claims, edits, and tests before reporting. On failure or timeout, retry only when a retry is likely to help; otherwise fall back directly to handling the task. Apply the delegation policy in guidance. The same lane reuses one persistent OpenCode worker session with automatic context rotation and handoff. Returns bounded text output on success or a structured terminal failure diagnostic.'
const FORCE_OPENCODE_RUN_DESCRIPTION = 'FORCED DELEGATION MODE IS ON for this session. Whenever the user request contains two or more synchronizable actionable steps (steps that can run concurrently or independently without waiting for each other), you MUST start delegating to OpenCode in this assistant turn: emit at least one opencode_run call immediately, and for independent workstreams emit one call per workstream in the SAME assistant message with distinct lowercase lanes. Do not do those steps yourself first, do not answer directly, and do not ask the user whether to delegate. If one self-contained worker can cover the whole set, one opencode_run call is sufficient, but delegation must begin immediately. One step, pure questions, or strictly sequential steps use the normal conditional policy. An explicit user instruction not to delegate in this request overrides this mode. ' + OPENCODE_RUN_DESCRIPTION

class OpenCodeCancelledError extends Error {
  constructor(reason, cause) {
    super(reason, cause === undefined ? undefined : { cause })
    this.name = 'OpenCodeCancelledError'
    this.code = 'OPENCODE_CANCELLED'
  }
}

  /** 以真正工具错误的形式暴露给 DSH 的结构化终态失败。 */
class OpenCodeDelegationError extends Error {
  constructor(terminal) {
    super(terminal.diagnostic, terminal.cause === undefined ? undefined : { cause: terminal.cause })
    this.name = 'OpenCodeDelegationError'
    this.code = terminal.code
    this.failureKind = terminal.failureKind
    this.terminal = terminal
    this.jobId = terminal.jobId
    this.lane = terminal.lane
    this.timeoutMs = terminal.timeoutMs
    this.elapsedMs = terminal.elapsedMs
    this.started = terminal.started
  }
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const readText = (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const stripAnsi = (text) => String(text ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
const errorMessage = (error) => error instanceof Error ? error.message : String(error)
const oneLine = (text, max = 240) => {
  const compact = stripAnsi(text).replace(/\s+/gu, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}
const tailText = (text, max = 1200) => {
  const clean = stripAnsi(text).trim()
  if (clean.length <= max) return clean
  return `…（仅保留末尾 ${max} 个字符）\n${clean.slice(-max)}`
}

function labelFromId(id) {
  return id.split('/').filter(Boolean).pop() || id
}

function parseModelList(output) {
  const ids = []
  const seen = new Set()
  for (const raw of stripAnsi(output).split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || /\s/u.test(line) || !line.includes('/')) continue
    if (!seen.has(line)) { seen.add(line); ids.push(line) }
  }
  return ids
}

function toDisposer(value) {
  if (typeof value === 'function') return value
  if (value && typeof value.dispose === 'function') return () => value.dispose()
  return () => {}
}

async function disposeSafely(disposer) {
  if (typeof disposer !== 'function') return
  try {
    await disposer()
  } catch {
      // 清理是幂等的；两个资源中的任何一个都不能让另一个遗留下来。
  }
}

/** 同步 disposer 不引入额外微任务空档，异步 disposer 仍会等待完成。 */
function invokeDisposerSafely(disposer) {
  if (typeof disposer !== 'function') return undefined
  try {
    return disposer()
  } catch {
    return undefined
  }
}

function buildCatalog(config) {
  const configured = readText(config.model)
  const options = []
  const seen = new Set()
  for (const item of Array.isArray(config.models) ? config.models : []) {
    const id = readText(typeof item === 'string' ? item : item?.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = readText(typeof item === 'object' && item !== null ? item.label : undefined) || labelFromId(id)
    options.push({ id, label, available: null })
  }
  if (configured && !seen.has(configured)) {
    options.unshift({ id: configured, label: configured === 'opencode-go/deepseek-v4.1-flash' ? 'DeepSeek V4.1 Flash 1214' : labelFromId(configured), available: null })
    seen.add(configured)
  }
  return {
    defaultModel: configured ?? options[0]?.id,
    models: options,
    defaultVisible: options.map(option => option.id),
  }
}

export async function apply(ctx, rawConfig = {}) {
  const missingHost = missingHostCapabilities(ctx)
  if (missingHost.length > 0) {
    throw new Error(`OpenCode 插件与当前 DSH 的 Host API 不兼容：缺少 ${missingHost.join('、')}。请更新插件或使用兼容的 DSH 版本。`)
  }
  const config = rawConfig ?? {}
  const command = readText(config.command) || 'opencode'
  const providerName = readText(config.providerName) || 'opencode'
  const configuredTimeout = normalizeTimeoutMs(config.timeoutMs, 0)
  const maxOutputBytes = clamp(Number(config.maxOutputBytes) || 12000, 1024, 64000)
  const discoveryTimeoutMs = clamp(Number(config.discoveryTimeoutMs) || DEFAULT_DISCOVERY_TIMEOUT_MS, 500, 20000)
  const rotateAtTokens = normalizeRotateAtTokens(config.rotateAtTokens)
  const rotateAtTokensByModel = normalizeRotateAtTokensByModel(config.rotateAtTokensByModel)
  const handoffTimeoutMs = normalizeTimeoutMs(config.handoffTimeoutMs, DEFAULT_HANDOFF_TIMEOUT_MS) || DEFAULT_HANDOFF_TIMEOUT_MS
  const { defaultModel, models, defaultVisible } = buildCatalog(config)
  const defaultState = Object.freeze({
    enabled: true,
    forceDelegate: false,
    multiModel: false,
    model: defaultModel,
    visible: Object.freeze([...defaultVisible]),
  })
  let disposed = false
  let cleanupPromise
  const disposedAgents = new WeakSet()
  const discovery = {
    state: config.discoverModels === false ? 'skipped' : 'idle',
    error: null,
    count: 0,
    updatedAt: 0,
  }
  const DISCOVERY_RETRY_DELAYS_MS = [2000, 5000]
  let discoveryFlight = null
  let discoveryFlightOptions = null
  let discoveryController = null
  let discoveryRetryTimer
  let discoveryRetryAttempt = 0

  function clearDiscoveryRetry() {
    if (discoveryRetryTimer !== undefined) {
      clearTimeout(discoveryRetryTimer)
      discoveryRetryTimer = undefined
    }
    discoveryRetryAttempt = 0
  }

  function scheduleDiscoveryRetry() {
    if (disposed || config.discoverModels === false || discoveryRetryTimer !== undefined) return
    if (discoveryRetryAttempt >= DISCOVERY_RETRY_DELAYS_MS.length) return
    const delay = DISCOVERY_RETRY_DELAYS_MS[discoveryRetryAttempt++]
    discoveryRetryTimer = setTimeout(() => {
      discoveryRetryTimer = undefined
      if (!disposed) void discoverModels({ retry: true, republish: true })
    }, delay)
    // 不要为了等待后台重试而让 CLI 或测试进程保持存活。
    if (typeof discoveryRetryTimer?.unref === 'function') discoveryRetryTimer.unref()
  }

  function applyModelIds(ids) {
    const available = new Set(ids)
    for (const option of models) option.available = available.has(option.id)
    if (config.includeDiscovered === true) {
      for (const id of ids) {
        if (!models.some(option => option.id === id)) models.push({ id, label: labelFromId(id), available: true })
      }
    }
    discovery.state = 'ok'
    discovery.error = null
    discovery.count = ids.length
    discovery.updatedAt = Date.now()
  }

  // 可选的模型发现。只读取模型 id，不发送 prompt 或用户数据。发现失败不会
  // 阻塞插件激活，可用性未知时界面仍可使用。启动探测失败会在后台重试，
  // 也可随时通过 /opencode refresh 显式刷新。
  async function discoverModels({ retry = true, republish = false } = {}) {
    if (config.discoverModels === false) return false
    if (discoveryFlight) {
      if (!retry) {
        clearDiscoveryRetry()
        if (discoveryFlightOptions) discoveryFlightOptions.retry = false
      }
      if (republish && discoveryFlightOptions) discoveryFlightOptions.republish = true
      return discoveryFlight
    }
    if (!retry) clearDiscoveryRetry()
    const options = { retry, republish }
    const controller = new AbortController()
    discoveryFlightOptions = options
    discoveryController = controller
    const flight = (async () => {
      try {
        const result = await runUtility(ctx, { command, args: ['models'], timeoutMs: discoveryTimeoutMs, maxOutputBytes: 64000, signal: controller.signal })
        if (disposed) return false
        if (result.timedOut) throw new Error(`opencode models 超时（${discoveryTimeoutMs}ms）`)
        if (result.exitCode !== 0) throw new Error(`opencode models 退出码 ${result.exitCode}${result.output ? '：' + result.output.trim().slice(0, 400) : ''}`)
        const ids = parseModelList(result.output)
        if (ids.length === 0) throw new Error('opencode models 未返回任何可用模型')
        applyModelIds(ids)
        clearDiscoveryRetry()
        if (options.republish) {
          try {
            await republishCommandSurfaces()
          } catch (error) {
            discovery.error = `模型列表已更新，但刷新界面状态失败：${errorMessage(error)}`
          }
        }
        return true
      } catch (error) {
        if (disposed) return false
        discovery.state = 'failed'
        discovery.error = errorMessage(error)
        if (options.retry) scheduleDiscoveryRetry()
        return false
      } finally {
        if (discoveryFlight === flight) {
          discoveryFlight = null
          discoveryFlightOptions = null
        }
        if (discoveryController === controller) discoveryController = null
      }
    })()
    discoveryFlight = flight
    return flight
  }

  if (config.discoverModels !== false) {
    await discoverModels({ retry: true, republish: false })
  }

  /** 仅用于非默认状态：@type {Map<object, {state:{enabled:boolean,forceDelegate:boolean,model:string|undefined,visible:string[]}, restrictDispose?:Function, commandDispose?:Function, toolOverrideDispose?:Function, toolOverrideKey?:string}>} */
  const entries = new Map()
  const stateTails = new Map()
  const workers = new WorkerPool({ rotateAtTokens, rotateAtTokensByModel })

  function isAgentDisposed(agent) {
    return Boolean(agent && typeof agent === 'object' && disposedAgents.has(agent))
  }

  function assertActive(agent) {
    if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
    if (isAgentDisposed(agent)) throw new Error(AGENT_DISPOSED_MESSAGE)
  }

  // 每次工具/provider 调用都是一个受跟踪任务，包括在 worker FIFO 中等待的
  // 时间。取消任务会中止排队等待以及该任务当前持有的 OpenCode CLI 子进程。
  const activeTasks = new Map()
  /** 最近 32 个已结算委派任务的 token 组成，按 jobId 提供给 `/opencode` descriptor。 */
  const recentJobTokenUsage = new Map()

  function snapshotTokenUsage(source) {
    const numeric = (value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
    }
    const input = numeric(source?.input)
    const output = numeric(source?.output)
    const reasoning = numeric(source?.reasoning)
    const cacheRead = numeric(source?.cacheRead)
    const cacheWrite = numeric(source?.cacheWrite)
    return Object.freeze({
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total: input + output + reasoning + cacheRead + cacheWrite,
      steps: numeric(source?.steps),
    })
  }

  function recordTaskUsage(task, parsed) {
    const totals = parsed?.usageTotals
    if (!totals || !(totals.steps > 0)) return
    accumulateUsageTotals(task.tokenUsage, totals)
  }

  function recordJobTokenUsage(jobId, usage) {
    if (!jobId) return
    if (recentJobTokenUsage.has(jobId)) recentJobTokenUsage.delete(jobId)
    while (recentJobTokenUsage.size >= MAX_RECENT_JOB_TOKEN_ENTRIES) {
      const oldest = recentJobTokenUsage.keys().next().value
      if (oldest === undefined) break
      recentJobTokenUsage.delete(oldest)
    }
    recentJobTokenUsage.set(jobId, snapshotTokenUsage(usage))
  }

  function jobTokenPayload() {
    if (recentJobTokenUsage.size === 0) return undefined
    const payload = {}
    for (const [jobId, usage] of recentJobTokenUsage) {
      payload[jobId] = [usage.input, usage.output, usage.reasoning, usage.cacheRead, usage.cacheWrite, usage.total, usage.steps]
    }
    return payload
  }

  function linkSignals(signals) {
    const controller = new AbortController()
    const listeners = []
    const abortFrom = (source) => {
      if (!controller.signal.aborted) controller.abort(source.reason)
    }
    for (const source of signals) {
      if (!source) continue
      if (source.aborted) {
        abortFrom(source)
        break
      }
      const listener = () => abortFrom(source)
      source.addEventListener('abort', listener, { once: true })
      listeners.push([source, listener])
    }
    return {
      signal: controller.signal,
      dispose() {
        for (const [source, listener] of listeners) source.removeEventListener('abort', listener)
      },
    }
  }

  function startTask(agent, callerSignal, runner) {
    const controller = new AbortController()
    const linked = linkSignals([callerSignal, controller.signal])
    const task = {
      agent,
      controller,
      signal: linked.signal,
      startedAt: Date.now(),
      finishedAt: undefined,
      cancelReason: undefined,
      cliStarted: false,
      lastRun: undefined,
      lastParsed: undefined,
      tokenUsage: createUsageTotals(),
      terminal: undefined,
      settled: false,
      cancel(reason) {
        if (task.settled) return
        if (task.cancelReason === undefined) task.cancelReason = reason
        if (!controller.signal.aborted) controller.abort(new OpenCodeCancelledError(reason))
      },
    }
    let group = activeTasks.get(agent)
    if (!group) {
      group = new Set()
      activeTasks.set(agent, group)
    }
    group.add(task)
    const finish = () => {
      task.finishedAt = Date.now()
      task.settled = true
      linked.dispose()
      const current = activeTasks.get(agent)
      if (current) {
        current.delete(task)
        if (current.size === 0) activeTasks.delete(agent)
      }
    }
    task.done = (async () => {
      try {
        return await runner(task)
      } finally {
        finish()
      }
    })()
    return task
  }

  function cancelAgentTasks(agent, reason) {
    const group = activeTasks.get(agent)
    if (!group) return
    for (const task of [...group]) task.cancel(reason)
  }

  function allTasks() {
    return [...activeTasks.values()].flatMap(group => [...group])
  }

  async function runCliRaw(task, {
    prompt, cwd, model, timeoutMs, maxOutputBytes: limit, session, newSession, title, onStdout,
  }) {
    try {
      const value = await startCli(ctx, {
        command,
        prompt,
        cwd,
        model,
        timeoutMs,
        maxOutputBytes: limit,
        signal: task.signal,
        session,
        newSession,
        title,
        onStdout,
      }).result
      task.lastRun = value
      if (value.started) task.cliStarted = true
      return value
    } catch (error) {
      if (error && typeof error === 'object') {
        if (error.started === true) task.cliStarted = true
        task.lastRun = undefined
      }
      if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason, error)
      throw error
    }
  }

  function formatCliOutput(raw, parsed) {
    if (!parsed.sawJson) return raw.output || ''
    const parts = []
    if (parsed.text) parts.push(parsed.text)
    if (raw.exitCode !== 0) {
      for (const message of parsed.errors) if (!parts.includes(message)) parts.push(message)
      const stderr = raw.stderr?.trim()
      if (stderr && !parts.includes(stderr)) parts.push(stderr)
    }
    if (parts.length === 0 && parsed.errors.length > 0) parts.push(...parsed.errors)
    return parts.join('\n').trim()
  }

  function adoptWorkerSession(worker, parsed, handoffUsed) {
    if (!parsed?.sessionId) return
    worker.sessionId = parsed.sessionId
    if (handoffUsed) worker.handoff = null
  }

  async function rotateWorker(worker, task) {
    let summary = ''
    if (worker.sessionId) {
      try {
        const raw = await runCliRaw(task, {
          prompt: buildHandoffPrompt(worker.lane),
          cwd: worker.cwd,
          model: worker.model ?? undefined,
          timeoutMs: handoffTimeoutMs,
          maxOutputBytes: 64_000,
          session: worker.sessionId,
        })
        const parsed = parseOpenCodeEvents(raw.stdout)
        recordTaskUsage(task, parsed)
        if (!raw.timedOut && raw.exitCode === 0) {
          if (parsed.errors.length === 0 && parsed.text) summary = parsed.text.slice(0, MAX_HANDOFF_CHARS)
        }
      } catch (error) {
        const stdout = typeof error?.stdout === 'string'
          ? error.stdout
          : typeof error?.cause?.stdout === 'string' ? error.cause.stdout : ''
        if (stdout) recordTaskUsage(task, parseOpenCodeEvents(stdout))
        if (task.cancelReason) throw error instanceof OpenCodeCancelledError ? error : new OpenCodeCancelledError(task.cancelReason, error)
        if (task.signal.aborted) throw error
      // 非取消类失败：经过有界机械摘要后仍可继续轮换。
      }
    }
    if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason)
    if (task.signal.aborted) throw task.signal.reason ?? new Error('Aborted')
    if (!summary) summary = workers.fallbackHandoff(worker)
    workers.finishRotation(worker, summary)
  }

  async function runWorkerTask(task, {
    lane, prompt, cwd, model, timeoutMs, maxOutputBytes: limit, onProgress, onTokenUsage,
  }) {
    task.lane = normalizeLane(lane)
    task.cwd = cwd
    task.model = model ?? null
    task.timeoutMs = timeoutMs
    const worker = workers.workerFor(task.agent, { lane: task.lane, cwd, model })
    return workers.withTurn(worker, task.signal, async () => {
      if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
      if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason)
      assertQueuedModelAllowed(task.agent, task.model)

      let rotated = false
      if (workers.needsRotation(worker)) {
        try { onProgress?.(`正在生成上下文交接摘要 · ${worker.lane}`) } catch {}
        await rotateWorker(worker, task)
        rotated = true
        try { onProgress?.(`正在新 worker 会话中继续委派 · ${worker.lane}`) } catch {}
      } else {
        try { onProgress?.(`正在委派到 OpenCode CLI · ${worker.lane} · ${labelOf(model)}`) } catch {}
      }
      if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason)
      if (task.signal.aborted) throw task.signal.reason ?? new Error('Aborted')

      const handoffUsed = worker.handoff
      const startingNewSession = !worker.sessionId
      task.lastRun = undefined
      task.lastParsed = undefined
      let raw
      try {
        raw = await runCliRaw(task, {
          prompt: buildWorkerPrompt(prompt, handoffUsed),
          cwd: worker.cwd,
          model: worker.model ?? undefined,
          timeoutMs,
          maxOutputBytes: limit,
          session: worker.sessionId ?? undefined,
          newSession: startingNewSession,
          title: startingNewSession ? `DSH worker: ${worker.lane}` : undefined,
          onStdout: typeof onTokenUsage === 'function'
            ? (stdout) => {
                const partial = parseOpenCodeEvents(stdout)
                if (!(partial.usageTotals.steps > 0)) return
                const combined = { ...task.tokenUsage }
                accumulateUsageTotals(combined, partial.usageTotals)
                onTokenUsage(combined)
              }
            : undefined,
        })
      } catch (error) {
        const stdout = typeof error?.stdout === 'string'
          ? error.stdout
          : typeof error?.cause?.stdout === 'string' ? error.cause.stdout : ''
        if (stdout) {
          const parsed = parseOpenCodeEvents(stdout)
          recordTaskUsage(task, parsed)
          task.lastParsed = parsed
          adoptWorkerSession(worker, parsed, handoffUsed)
          if (parsed.usage) workers.observeUsage(worker, parsed.usage)
        }
        throw error
      }
      const parsed = parseOpenCodeEvents(raw.stdout)
      recordTaskUsage(task, parsed)
      task.lastParsed = parsed
      adoptWorkerSession(worker, parsed, handoffUsed)
      if (parsed.usage) workers.observeUsage(worker, parsed.usage)
      if (raw.truncated) workers.requestRotation(worker)
      const output = formatCliOutput(raw, parsed)
      if (!raw.timedOut && raw.exitCode === 0) {
        workers.noteTurn(worker, { prompt, output, usage: parsed.usage })
      }
      return {
        ...raw,
        output,
        partialText: parsed.text,
        activity: parsed.activity,
        parsedErrors: parsed.errors,
        lane: worker.lane,
        workerGeneration: worker.generation,
        contextTokens: worker.contextTokens,
        rotationPending: worker.rotationPending,
        handoffUsed: Boolean(handoffUsed),
        rotated,
      }
    })
  }

  const optionOf = (id) => models.find(model => model.id === id)
  const labelOf = (id) => id === undefined ? 'OpenCode CLI 默认' : (optionOf(id)?.label ?? labelFromId(id))
  const availabilityOf = (id) => optionOf(id)?.available ?? null
  const getState = (agent) => entries.get(agent)?.state ?? defaultState
  const toolsOf = (agent) => agent?.ctx?.get?.('tools') ?? agent?.tools
  const commandsOf = (agent) => agent?.ctx?.get?.('commands')
  const sameIds = (left, right) => left.length === right.length && left.every((id, index) => id === right[index])

  /** 当前会话真正允许主模型使用的模型集合：锁定时只有活动模型，多模型模式取用户确认的显示集合。 */
  function effectiveAllowedModels(state) {
    const source = state.multiModel === true ? state.visible : [state.model]
    const ids = []
    for (const id of Array.isArray(source) ? source : []) {
      if (typeof id !== 'string' || ids.includes(id)) continue
      if (!optionOf(id)) continue
      ids.push(id)
    }
    return ids
  }

  function modelScopeText(state) {
    const allowed = effectiveAllowedModels(state)
    if (state.multiModel === true) {
      const listed = allowed.map(id => `${labelOf(id)} (${id})`).join('；') || '（无）'
      return `多模型路由（允许 ${allowed.length} 个模型：${listed}）`
    }
    const current = state.model === undefined ? '未选择' : `${labelOf(state.model)} (${state.model})`
    return `仅使用当前模型 ${current}`
  }

  function assertModelAvailable(id) {
    const option = optionOf(id)
    if (!option) {
      throw new Error(`未知的 OpenCode 模型 "${id}"；当前模型目录：${models.map(model => model.id).join(', ') || '（无）'}`)
    }
    if (option.available === false) {
      throw new Error(`OpenCode 模型 "${id}" 当前不可用（本机 OpenCode 未提供），不能用于本次调用；请选择可见且可用的其它模型，或运行 /opencode refresh 后重试。`)
    }
    return option
  }

  function resolveModelForRun(state, requestedModel) {
    const allowed = effectiveAllowedModels(state)
    if (allowed.length === 0) {
      throw new Error('当前会话没有可用的 OpenCode 模型；请先在菜单或显示设置中选择一个可用模型，或修改插件配置的 model/models。')
    }
    let model
    if (requestedModel !== undefined) {
      const option = optionOf(requestedModel)
      if (!option) {
        throw new Error(`未知的 OpenCode 模型 "${requestedModel}"；当前允许的模型：${allowed.join(', ')}`)
      }
      if (!allowed.includes(requestedModel)) {
        if (state.multiModel === true) {
          throw new Error(`OpenCode 模型 "${requestedModel}" 不在当前会话允许的模型集合中；请从以下模型中选择：${allowed.join(', ')}`)
        }
        throw new Error(`当前会话锁定使用 OpenCode 模型 "${state.model}"，不允许使用 "${requestedModel}"；请先在菜单中改选模型，或显式开启多模型路由。`)
      }
      model = requestedModel
    } else {
      if (allowed.length >= 2) {
        throw new Error(`model is required when two or more models are allowed in this session；请从以下模型中选择：${allowed.join(', ')}`)
      }
      model = allowed[0]
    }
    assertModelAvailable(model)
    return model
  }

  function resolveProviderModel(state) {
    const allowed = effectiveAllowedModels(state)
    if (allowed.length === 0) {
      throw new Error('当前会话没有可用的 OpenCode 模型；请先选择一个可用模型。')
    }
    const model = state.model
    if (typeof model !== 'string' || !allowed.includes(model)) {
      throw new Error(state.multiModel === true
        ? `当前 OpenCode 模型 "${model ?? '（未选择）'}" 不在本会话允许的模型集合中；请先改选一个允许的模型。`
        : `当前 OpenCode 模型 "${model ?? '（未选择）'}" 不可用；请先在菜单中选择一个可用模型。`)
    }
    assertModelAvailable(model)
    return model
  }

  function assertQueuedModelAllowed(agent, model) {
    const state = getState(agent)
    if (!state.enabled) throw new Error(DISABLED_MESSAGE)
    const allowed = effectiveAllowedModels(state)
    if (allowed.length === 0) {
      throw new Error('当前会话没有可用的 OpenCode 模型；任务未启动。请先选择一个可用模型。')
    }
    if (typeof model !== 'string' || !allowed.includes(model)) {
      throw new Error(state.multiModel === true
        ? `OpenCode 模型 "${model ?? '（未指定）'}" 已不在当前会话允许的模型集合中；任务未启动。`
        : `当前会话锁定使用 OpenCode 模型 "${state.model}"，排队任务请求的模型 "${model ?? '（未指定）'}" 已不被允许；任务未启动。`)
    }
    assertModelAvailable(model)
    return model
  }

  /** 保持目录顺序，丢弃未知 id，且绝不隐藏当前调用模型。 */
  function orderedVisible(requested, activeModel) {
    const wanted = new Set(Array.isArray(requested) ? requested : [])
    if (activeModel !== undefined) wanted.add(activeModel)
    return models.filter(model => wanted.has(model.id)).map(model => model.id)
  }

  function activitySummary(parsed, finishedAt) {
    const activity = parsed?.activity
    const lastAt = typeof activity?.lastEventAt === 'number' ? activity.lastEventAt : undefined
    const lastActivity = lastAt === undefined
      ? '无可用事件时间'
      : lastAt >= 1_000_000_000_000
        ? `${new Date(lastAt).toISOString()}（结束前约 ${Math.max(0, finishedAt - lastAt)}ms）`
        : `事件时间戳 ${lastAt}（非 Unix 毫秒时间戳，未换算为墙钟时间）`
    const tools = Array.isArray(activity?.tools) && activity.tools.length > 0
      ? activity.tools.map(tool => {
          const extra = [tool.completed ? `completed=${tool.completed}` : '', tool.failed ? `failed=${tool.failed}` : ''].filter(Boolean).join(',')
          return `${tool.name}×${tool.count}${extra ? `(${extra})` : ''}`
        }).join('、')
      : '无'
    return [
      `- 已完成轮次（step_finish）：${activity?.stepsFinished ?? 0}；已开始轮次（step_start）：${activity?.stepsStarted ?? 0}`,
      `- 工具调用（按 callID 去重）：${activity?.toolCallCount ?? 0}；工具事件：${activity?.toolCallEvents ?? 0}；明细：${tools}`,
      `- assistant text 事件：${activity?.textEvents ?? 0}，字符：${activity?.textChars ?? 0}；reasoning 事件：${activity?.reasoningEvents ?? 0}（内容按设计不回传）`,
      `- 最后活动：${lastActivity}；最后事件类型：${activity?.lastEventType ?? '无'}`,
    ]
  }

  /**
   * 为任务推导唯一的终态事实。DSH job 投影与前台工具/provider 消费同一个
   * 对象。即使 cli.js 返回的是结构化原始值而不是抛错，未产生成功最终答案的
   * 进程退出在这里也视为失败。
   */
  function finalizeTask(task, { value, error } = {}) {
    if (task.terminal) return task.terminal
    const raw = value ?? task.lastRun ?? (error && typeof error === 'object' ? (error.raw ?? error) : undefined)
    const parsed = task.lastParsed ?? (raw && typeof raw.stdout === 'string'
      ? parseOpenCodeEvents(raw.stdout)
      : { text: '', errors: [], sessionId: undefined, activity: undefined })
    const finishedAt = task.finishedAt ?? Date.now()
    const elapsedMs = Math.max(0, finishedAt - (task.startedAt ?? finishedAt))
    const timedOut = Boolean(raw?.timedOut || error?.timedOut)
    let cancellation = task.cancelReason
    if (!cancellation && task.signal?.aborted && !timedOut) {
      const reason = task.signal.reason
      cancellation = reason instanceof OpenCodeCancelledError
        ? reason.message
        : reason instanceof Error && reason.name === 'AbortError'
          ? '调用方已取消'
          : typeof reason === 'string' && reason
            ? reason
            : '调用已取消'
    }
    if (!cancellation && error instanceof OpenCodeCancelledError) cancellation = error.message
    const started = raw
      ? raw.started === true
      : typeof error?.started === 'boolean' ? error.started : Boolean(task.cliStarted)
    const exitCode = typeof raw?.exitCode === 'number'
      ? raw.exitCode
      : typeof error?.exitCode === 'number' ? error.exitCode : undefined
    const signal = typeof raw?.signal === 'string' && raw.signal
      ? raw.signal
      : typeof error?.signal === 'string' && error.signal ? error.signal : undefined
    const partialText = typeof parsed.text === 'string' ? parsed.text : ''
    const parsedErrors = Array.isArray(parsed.errors) ? parsed.errors : []
    const tokenUsage = snapshotTokenUsage(task.tokenUsage ?? parsed.usageTotals)
    const timeoutMs = task.timeoutMs ?? null
    const jobId = task.jobId ?? null
    const lane = task.lane ?? 'general'
    const modelLabel = labelOf(task.model ?? undefined)
    const failureLabels = {
      timeout: '超时',
      cancel: '取消',
      nonzero: '非零退出',
      signal: '被信号终止',
      spawn: 'CLI 启动失败',
      'worker-error': 'worker 报告错误事件',
      error: '运行失败',
    }
    let status = 'completed'
    let failureKind = null
    let code = null
    let summary

    if (cancellation) {
      status = 'killed'
      failureKind = 'cancel'
      code = 'OPENCODE_CANCELLED'
      summary = `已停止（cancel）：${cancellation}`
    } else if (timedOut) {
      status = 'failed'
      failureKind = 'timeout'
      code = 'OPENCODE_TIMEOUT'
      summary = `委派超时（timeout）：OpenCode CLI 在限定时间内未完成（timeoutMs=${timeoutMs ?? '未知'}）`
    } else if (error) {
      status = 'failed'
      const detail = oneLine(errorMessage(error), 360)
      if (!started) {
        failureKind = 'spawn'
        code = 'OPENCODE_SPAWN_FAILED'
        summary = `委派失败（spawn）：${detail}`
      } else if (typeof exitCode === 'number' && exitCode !== 0) {
        failureKind = 'nonzero'
        code = 'OPENCODE_NONZERO_EXIT'
        summary = `委派失败（nonzero）：OpenCode CLI 运行异常，退出码 ${exitCode}${signal ? `，信号 ${signal}` : ''}：${detail}`
      } else if (signal) {
        failureKind = 'signal'
        code = 'OPENCODE_SIGNAL_TERMINATED'
        summary = `委派失败（signal）：OpenCode CLI 被信号 ${signal} 终止：${detail}`
      } else {
        failureKind = 'error'
        code = 'OPENCODE_RUN_FAILED'
        summary = `委派失败（error）：OpenCode CLI 运行异常：${detail}`
      }
    } else if (typeof raw?.exitCode === 'number' && raw.exitCode !== 0) {
      status = 'failed'
      failureKind = 'nonzero'
      code = 'OPENCODE_NONZERO_EXIT'
      summary = `委派失败（nonzero）：OpenCode CLI 退出码 ${raw.exitCode}${signal ? `，信号 ${signal}` : ''}`
    } else if (signal) {
      status = 'failed'
      failureKind = 'signal'
      code = 'OPENCODE_SIGNAL_TERMINATED'
      summary = `委派失败（signal）：OpenCode CLI 被信号 ${signal} 终止`
    } else if (raw?.exitCode !== 0) {
      status = 'failed'
      failureKind = 'nonzero'
      code = 'OPENCODE_NONZERO_EXIT'
      summary = '委派失败（nonzero）：OpenCode CLI 未正常退出，且没有退出码'
    } else if (parsedErrors.length > 0) {
      status = 'failed'
      failureKind = 'worker-error'
      code = 'OPENCODE_WORKER_ERROR'
      summary = `委派失败（worker-error）：${oneLine(parsedErrors.join('；'), 260)}`
    } else if (!partialText.trim()) {
      summary = `委派完成（empty）：worker 正常结束但最终输出为空（${lane} · ${modelLabel}）`
    } else {
      summary = `委派完成：${lane} · ${modelLabel}`
    }

    const empty = status === 'completed' && !partialText.trim()
    const detail = status === 'completed' && !empty
      ? summary
      : `${summary} · lane=${lane} · jobId=${jobId ?? '未知'} · timeoutMs=${timeoutMs ?? '未知'} · 已启动=${started ? '是' : '否'} · 已运行=${elapsedMs}ms`

    const common = [
      `lane：${lane}`,
      `jobId：${jobId ?? '未知'}`,
      `模型：${modelLabel}`,
      `timeoutMs：${timeoutMs ?? '未知'}${timedOut && timeoutMs !== null ? '（本次调用实际生效的有限超时）' : ''}`,
      `是否已启动 CLI：${started ? '是' : '否'}`,
      `已运行时长：${elapsedMs}ms`,
      `CLI 退出码：${exitCode ?? '无'}`,
      `终止信号：${signal ?? '无'}`,
      `OpenCode sessionId：${parsed.sessionId ?? '未收到'}`,
      `stdout/stderr 是否被保留上限截断：${raw?.truncated ? '是' : '否'}`,
    ]
    let diagnostic
    if (status === 'completed' && !empty) {
      diagnostic = partialText
    } else if (status === 'completed' && empty) {
      const lines = [
        'OpenCode worker 正常结束，但最终输出为空（empty）。',
        '这是成功退出但没有任何 assistant text，不是超时，也不是进程失败。',
        ...common,
        '',
        '活动摘要：',
        ...activitySummary(parsed, finishedAt),
      ]
      if (raw?.stderr?.trim()) lines.push('', 'stderr 尾部：', tailText(raw.stderr, 1200))
      else lines.push('', 'stderr 尾部：无')
      diagnostic = lines.join('\n')
    } else {
      const lines = [
        'OpenCode CLI 委派失败',
        `失败类型：${failureKind}（${failureLabels[failureKind] ?? failureKind}）`,
        `摘要：${summary}`,
        ...common,
      ]
      if (error && failureKind === 'spawn') {
        lines.push('', '启动错误：', errorMessage(error))
      }
      lines.push('', '活动摘要：', ...activitySummary(parsed, finishedAt))
      if (partialText) {
        lines.push('', `partial assistant text（已收到 ${partialText.length} 个字符；任务未成功完成，以下不是完整最终回答）：`, partialText)
      } else {
        lines.push('', 'partial assistant text：无（终止前没有收到 assistant text 事件）')
      }
      if (parsedErrors.length > 0) lines.push('', 'worker error 事件：', parsedErrors.join('\n'))
      if (raw?.stderr?.trim()) lines.push('', 'stderr 尾部：', tailText(raw.stderr, 1200))
      else lines.push('', 'stderr 尾部：无')
      if (raw && parsed.sawJson === false && raw.stdout?.trim()) {
        lines.push('', '未按 NDJSON 解析的 stdout 尾部（不是最终回答）：', tailText(raw.stdout, 1200))
      }
      diagnostic = lines.join('\n')
    }

    task.terminal = Object.freeze({
      status,
      failureKind,
      code,
      empty,
      summary,
      detail,
      diagnostic,
      outputText: status === 'completed' ? (empty ? diagnostic : partialText) : diagnostic,
      exitCode,
      signal,
      elapsedMs,
      timeoutMs,
      jobId,
      lane,
      model: task.model ?? null,
      started,
      partialText,
      stderrTail: raw?.stderr ? tailText(raw.stderr, 1200) : '',
      activity: parsed.activity,
      tokenUsage,
      sessionId: parsed.sessionId,
      cause: error instanceof Error ? error : undefined,
    })
    return task.terminal
  }

  function encodeState(state) {
    const payload = {
      v: 2,
      e: state.enabled ? 1 : 0,
      f: state.forceDelegate ? 1 : 0,
      r: state.multiModel ? 1 : 0,
      m: state.model ?? null,
      mv: state.visible,
      c: models.map(model => model.available === null
        ? [model.id, model.label]
        : [model.id, model.label, model.available ? 1 : 0]),
      ds: discovery.state,
      dn: discovery.count,
      di: config.includeDiscovered === true ? 1 : 0,
      de: discovery.error ?? null,
    }
    const ju = jobTokenPayload()
    if (ju !== undefined) payload.ju = ju
    return STATE_TAG + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  }

  function modelText(id) {
    const base = id === undefined ? '跟随 OpenCode CLI 默认配置' : `${labelOf(id)} (${id})`
    return availabilityOf(id) === false ? `${base}，本机 OpenCode 未提供该模型` : base
  }

  function stateText(agent) {
    const state = getState(agent)
    let visibility = ''
    try {
      const visible = new Set(ctx.tools.getAll(agent).map(tool => tool.name))
      visibility = `；opencode_run ${visible.has('opencode_run') ? '可用' : '已隐藏'}，delegate_to_opencode ${visible.has('delegate_to_opencode') ? '可用' : '已隐藏'}`
    } catch {
      // 工具可见性只是诊断细节；状态本身仍是权威来源。
    }
    let discoveryNote = ''
    if (discovery.state === 'failed') discoveryNote = `；模型发现失败（${discovery.error}），可运行 /opencode refresh 重试`
    else if (discovery.state === 'skipped') discoveryNote = '；模型发现已关闭（discoverModels:false）'
    const forceText = state.forceDelegate ? '强制委派已开启（用户提出 2 个及以上可同步步骤时必须立即开始委派）' : '强制委派未开启'
    return `${state.enabled ? 'OpenCode 已开启（仅当前会话）' : 'OpenCode 已关闭（仅当前会话）'}；${forceText}；CLI 调用模型：${modelText(state.model)}；模型范围：${modelScopeText(state)}；菜单显示 ${state.visible.length}/${models.length} 个模型${visibility}${discoveryNote}`
  }

  function stateCommandDefinition(state) {
    const unavailable = availabilityOf(state.model) === false
    return {
      definitionId: encodeState(state),
      name: COMMAND_NAME,
      description: `${state.enabled ? 'OpenCode 已开启' : 'OpenCode 已关闭'}${state.forceDelegate ? ' · 强制委派' : ''}${state.multiModel ? ' · 多模型路由' : ' · 仅使用当前模型'} · CLI 模型：${labelOf(state.model)}${unavailable ? '（本机不可用）' : ''}`,
      input: { hint: '[on|off|status|force [on|off|toggle|status]|route [on|off|toggle|status]|model <id>|show <id>|hide <id>|visible <all|default|ids…>|refresh|doctor]' },
      recordInput: false,
      handler: commandHandler,
    }
  }

  /**
   * 模型目录变化后替换命令描述符。Client 从有效的 `/opencode` 描述符读取
   * 模型目录，因此必须重新发布全局默认定义以及每个活跃非默认 Agent 的
   * 作用域定义；否则界面会继续显示刷新前的目录。
   */
  let republishTail = Promise.resolve()
  async function republishCommandSurfacesNow() {
    if (disposed) return
    const previousGlobal = commandDispose
    commandDispose = undefined
    const pendingGlobal = invokeDisposerSafely(previousGlobal)
    if (pendingGlobal && typeof pendingGlobal.then === 'function') {
      try { await pendingGlobal } catch {}
    }
    if (disposed) return
    commandDispose = toDisposer(ctx.commands.register(stateCommandDefinition(defaultState)))
    let firstError
    for (const agent of [...entries.keys()]) {
      if (disposed || isAgentDisposed(agent)) continue
      const previousTail = stateTails.get(agent) ?? Promise.resolve()
      const refresh = previousTail.catch(() => {}).then(async () => {
        if (disposed || isAgentDisposed(agent)) return
        const entry = entries.get(agent)
        if (!entry) return
        const previous = entry.commandDispose
        entry.commandDispose = undefined
        const pending = invokeDisposerSafely(previous)
        if (pending && typeof pending.then === 'function') {
          try { await pending } catch {}
        }
        if (disposed || isAgentDisposed(agent)) return
        const scope = commandsOf(agent)
        if (!scope || typeof scope.register !== 'function') return
        entry.commandDispose = toDisposer(scope.register(stateCommandDefinition(entry.state)))
      })
      stateTails.set(agent, refresh)
      try {
        await refresh
      } catch (error) {
        if (firstError === undefined) firstError = error
      } finally {
        if (stateTails.get(agent) === refresh) stateTails.delete(agent)
      }
    }
    if (firstError !== undefined) throw firstError
  }

  function republishCommandSurfaces() {
    const run = republishTail.catch(() => {}).then(republishCommandSurfacesNow)
    republishTail = run.catch(() => {})
    return run
  }

  /** 串行化状态转换，并基于最新已提交状态计算每次转换。 */
  function setState(agent, update) {
    if (!agent) return Promise.reject(new Error('agent is required'))
    if (disposed) return Promise.reject(new Error(PLUGIN_DISPOSED_MESSAGE))
    if (isAgentDisposed(agent)) return Promise.reject(new Error(AGENT_DISPOSED_MESSAGE))
    const previous = stateTails.get(agent) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => {
      assertActive(agent)
      const prev = getState(agent)
      const next = typeof update === 'function' ? update(prev) : update
      return commitState(agent, next)
    })
    stateTails.set(agent, current)
    return current.finally(() => {
      if (stateTails.get(agent) === current) stateTails.delete(agent)
    })
  }

  function toolOverrideKeyFor(state) {
    return JSON.stringify([effectiveAllowedModels(state), state.multiModel === true, state.forceDelegate === true])
  }

  async function disposeToolOverride(entry) {
    const dispose = entry.toolOverrideDispose
    entry.toolOverrideDispose = undefined
    entry.toolOverrideKey = undefined
    if (dispose !== undefined) await disposeSafely(dispose)
  }

  async function installToolOverride(entry, agent, state) {
    const key = toolOverrideKeyFor(state)
    if (entry.toolOverrideDispose !== undefined && entry.toolOverrideKey === key) return
    const scopedTools = toolsOf(agent)
    if (!scopedTools || typeof scopedTools.register !== 'function') {
      throw new Error('OpenCode 工具覆盖：当前 Agent 的 tools.register 不可用')
    }
    const previous = entry.toolOverrideDispose
    entry.toolOverrideDispose = undefined
    entry.toolOverrideKey = undefined
    await disposeSafely(previous)
    assertActive(agent)
    entry.toolOverrideDispose = toDisposer(scopedTools.register(buildOpenCodeRunTool({
      allowed: effectiveAllowedModels(state),
      locked: state.multiModel !== true,
      forced: state.forceDelegate === true,
    })))
    entry.toolOverrideKey = key
  }

  async function disposeEntryResources(entry) {
    const disposers = [
      entry.toolOverrideDispose,
      entry.commandDispose,
      entry.restrictDispose,
    ]
    entry.toolOverrideDispose = undefined
    entry.toolOverrideKey = undefined
    entry.commandDispose = undefined
    entry.restrictDispose = undefined
    for (const dispose of disposers) await disposeSafely(dispose)
  }

  /** 把一个 Agent 迁移到 `next`，保持 guard、可见性限制与命令描述符一致。 */
  async function commitState(agent, next) {
    if (!agent) throw new Error('agent is required')
    assertActive(agent)
    const existing = entries.get(agent)
    const prev = existing?.state ?? defaultState
    const model = next.model ?? defaultModel
    const enabled = next.enabled === true
    const normalized = Object.freeze({
      enabled,
      forceDelegate: enabled && next.forceDelegate === true,
      multiModel: enabled && next.multiModel === true,
      model,
      visible: Object.freeze(orderedVisible(next.visible ?? prev.visible, model)),
    })
    if (
      prev.enabled === normalized.enabled
      && prev.forceDelegate === normalized.forceDelegate
      && prev.multiModel === normalized.multiModel
      && prev.model === normalized.model
      && sameIds(prev.visible, normalized.visible)
    ) {
      if (!normalized.enabled) cancelAgentTasks(agent, DISABLED_RUN_MESSAGE)
      return
    }

    const isDefault = normalized.enabled
      && !normalized.forceDelegate
      && !normalized.multiModel
      && normalized.model === defaultModel
      && sameIds(normalized.visible, defaultVisible)
    const needsToolOverride = normalized.enabled && !isDefault
    const toolKey = toolOverrideKeyFor(normalized)
    const tools = !normalized.enabled && existing?.restrictDispose === undefined ? toolsOf(agent) : undefined
    if (!normalized.enabled && !existing?.restrictDispose && (!tools || typeof tools.restrict !== 'function')) {
      throw new Error('OpenCode 开关：当前 Agent 的 tools.restrict 不可用')
    }
    if (needsToolOverride && (existing?.toolOverrideDispose === undefined || existing?.toolOverrideKey !== toolKey)) {
      const overrideTools = toolsOf(agent)
      if (!overrideTools || typeof overrideTools.register !== 'function') {
        throw new Error('OpenCode 工具覆盖：当前 Agent 的 tools.register 不可用')
      }
    }
    const commandScope = isDefault ? undefined : commandsOf(agent)
    if (!isDefault && (!commandScope || typeof commandScope.register !== 'function')) {
      throw new Error('OpenCode 开关：当前 Agent 的 commands.register 不可用')
    }

    let entry = existing
    if (!entry) {
      entry = { state: prev }
      entries.set(agent, entry)
    }
    // 先翻转内存状态：单调 guard 会同步读取它。
    entry.state = normalized
    let commandPhaseStarted = false
    try {
      assertActive(agent)
      if (!needsToolOverride) await disposeToolOverride(entry)
      assertActive(agent)
      if (normalized.enabled && entry.restrictDispose !== undefined) {
        const dispose = entry.restrictDispose
        entry.restrictDispose = undefined
        await disposeSafely(dispose)
      } else if (!normalized.enabled && entry.restrictDispose === undefined) {
        assertActive(agent)
        entry.restrictDispose = toDisposer(tools.restrict({ deny: [...OPENCODE_TOOLS] }))
      }
      assertActive(agent)
      if (needsToolOverride) await installToolOverride(entry, agent, normalized)

      assertActive(agent)
      commandPhaseStarted = true
      const previousCommand = entry.commandDispose
      entry.commandDispose = undefined
      await disposeSafely(previousCommand)
      assertActive(agent)
      if (isDefault) {
        entries.delete(agent)
      } else {
        entry.commandDispose = toDisposer(commandScope.register(stateCommandDefinition(normalized)))
      }
      if (!normalized.enabled) {
        try { cancelAgentTasks(agent, DISABLED_RUN_MESSAGE) } catch {}
      }
    } catch (error) {
      // 尽力回滚到上一次已提交状态；若插件或 Agent 已销毁则只释放、不恢复。
      entry.state = prev
      if (disposed || isAgentDisposed(agent)) {
        if (entries.get(agent) === entry) entries.delete(agent)
        await disposeEntryResources(entry)
        throw error
      }
      if (!existing) {
        if (entries.get(agent) === entry) entries.delete(agent)
        await disposeEntryResources(entry)
      } else {
        try {
          const prevIsDefault = prev.enabled
            && !prev.forceDelegate
            && !prev.multiModel
            && prev.model === defaultModel
            && sameIds(prev.visible, defaultVisible)
          if (prev.enabled && !prevIsDefault) await installToolOverride(entry, agent, prev)
          else await disposeToolOverride(entry)
        } catch {
          // 保留原始错误；后续清理流程仍会尝试释放作用域工具。
        }
        try {
          if (prev.enabled && entry.restrictDispose !== undefined) {
            const dispose = entry.restrictDispose
            entry.restrictDispose = undefined
            await disposeSafely(dispose)
          } else if (!prev.enabled && entry.restrictDispose === undefined) {
            const previousTools = toolsOf(agent)
            if (previousTools && typeof previousTools.restrict === 'function') {
              entry.restrictDispose = toDisposer(previousTools.restrict({ deny: [...OPENCODE_TOOLS] }))
            }
          }
        } catch {
          // 保留原始错误；后续命令或卸载流程可以再次尝试清理。
        }
        try {
          const prevIsDefault = prev.enabled
            && !prev.forceDelegate
            && !prev.multiModel
            && prev.model === defaultModel
            && sameIds(prev.visible, defaultVisible)
          if (prevIsDefault) {
            if (entry.commandDispose !== undefined) {
              const dispose = entry.commandDispose
              entry.commandDispose = undefined
              await disposeSafely(dispose)
            }
          } else if (commandPhaseStarted || entry.commandDispose === undefined) {
            if (entry.commandDispose !== undefined) {
              const dispose = entry.commandDispose
              entry.commandDispose = undefined
              await disposeSafely(dispose)
            }
            const previousScope = commandsOf(agent)
            if (previousScope && typeof previousScope.register === 'function') {
              entry.commandDispose = toDisposer(previousScope.register(stateCommandDefinition(prev)))
            }
          }
        } catch {
          // 保留原始错误；后续命令或卸载流程可以再次尝试清理。
        }
      }
      throw error
    }
  }

  /**
   * 在 DSH 后台任务注册表中登记一次真实委派。内置 Background Jobs 界面订阅
   * 该注册表，因此运行中、已完成与失败的委派对用户可见，且不会在模型对话
   * 中重复结果文本。`launch` 只在注册表接受任务后执行；因此注册表已满或
   * 损坏时也不会留下不可见的 CLI。
   */
  function launchDelegatedJob(agent, { lane, model, background = false }, launch) {
    let task
    let jobOutcome
    const modelLabel = labelOf(model)
    const prefix = background ? 'OpenCode 后台委派' : 'OpenCode 委派'
    let jobId
    try {
      jobId = ctx.jobs.start({
        kind: 'opencode',
        label: `${prefix} · ${lane} · ${modelLabel}`,
        owner: agent.id,
        run(handle) {
          const report = (line) => {
            try { handle.updateProgress(oneLine(line, 200)) } catch {}
          }
          report(`正在委派 · ${lane} · ${modelLabel}`)
          const targetJobId = () => jobId ?? handle.id
          const liveSignatureOf = (usage) => [
            usage.input, usage.output, usage.reasoning, usage.cacheRead, usage.cacheWrite, usage.total, usage.steps,
          ].join(':')
          let liveClosed = false
          let liveTimer
          let lastLivePublishAt = 0
          let lastPublishedSignature = ''
          let pendingLiveUsage = null
          const clearLiveTimer = () => {
            if (liveTimer !== undefined) {
              clearTimeout(liveTimer)
              liveTimer = undefined
            }
          }
          const publishLiveUsage = () => {
            liveTimer = undefined
            const snapshot = pendingLiveUsage
            pendingLiveUsage = null
            if (liveClosed || !snapshot) return
            const signature = liveSignatureOf(snapshot)
            if (signature === lastPublishedSignature) return
            const id = targetJobId()
            if (!id) return
            lastPublishedSignature = signature
            lastLivePublishAt = Date.now()
            recordJobTokenUsage(id, snapshot)
            const announce = () => {
              if (liveClosed) return
              report(`已累计 Token ${snapshot.total}（${snapshot.steps} 步） · ${lane} · ${modelLabel}`)
            }
            try {
              const publishing = republishCommandSurfaces()
              if (publishing && typeof publishing.then === 'function') {
                publishing.then(announce, announce)
              } else {
                announce()
              }
            } catch {
              // 运行中描述符发布失败不打断 CLI；仍更新进度，结算时还会再次发布最终用量。
              announce()
            }
          }
          const publishLiveTokens = (usage) => {
            if (liveClosed) return
            const snapshot = snapshotTokenUsage(usage)
            if (!(snapshot.steps > 0) || snapshot.total <= 0) return
            if (liveSignatureOf(snapshot) === lastPublishedSignature) return
            pendingLiveUsage = snapshot
            if (liveTimer !== undefined) return
            const elapsed = lastLivePublishAt > 0 ? Date.now() - lastLivePublishAt : LIVE_TOKEN_PUBLISH_MS
            const wait = Math.max(0, LIVE_TOKEN_PUBLISH_MS - elapsed)
            if (wait === 0) publishLiveUsage()
            else {
              liveTimer = setTimeout(publishLiveUsage, wait)
              if (liveTimer && typeof liveTimer.unref === 'function') liveTimer.unref()
            }
          }
          task = launch(report, publishLiveTokens)
          const append = (text) => {
            if (typeof text === 'string' && text.trim()) {
              try { handle.append(text, { channel: 'stdout' }) } catch {}
            }
          }
          const settle = async (terminal) => {
            liveClosed = true
            clearLiveTimer()
            pendingLiveUsage = null
            recordJobTokenUsage(targetJobId(), terminal.tokenUsage)
            try {
              await republishCommandSurfaces()
            } catch {
              // 描述符发布失败不得改变后台任务终态。
            }
            return {
              status: terminal.status,
              detail: terminal.detail,
              ...(Number.isInteger(terminal.exitCode) ? { exitCode: terminal.exitCode } : {}),
            }
          }
          const done = task.done.then(async (value) => {
            const terminal = finalizeTask(task, { value })
            append(terminal.outputText)
            return settle(terminal)
          }, async (error) => {
            const terminal = finalizeTask(task, { error })
            append(terminal.diagnostic)
            return settle(terminal)
          })
          // 即使 Host 在 start 返回前丢弃 hooks，也不留下未处理的 rejection。
          done.catch(() => {})
          jobOutcome = done
          return {
            done,
            cancel(reason) {
              task?.cancel(reason || '用户停止了 OpenCode 委派任务')
            },
          }
        },
      })
    } catch (error) {
      if (task) task.cancel('OpenCode 委派状态登记失败')
      if (jobOutcome) jobOutcome.catch(() => {})
      throw new Error(`OpenCode 委派状态登记失败：${errorMessage(error)}`, { cause: error })
    }
    if (!task) {
      throw new Error('OpenCode 委派状态登记失败：Host jobs.start 未同步启动任务')
    }
    task.jobId = jobId
    // DSH 内置任务工具会为每个结算时无人等待的任务投递完成通知。这个前台
    // promise 就是我们的等待：保持已登记会把结算标记为已收集，避免重复的
    // 模型回合。它与 CLI 超时共享约 24.8 天的技术计时上限；正常完成、取消
    // 或所有者销毁都会让它结算。
    try {
      const collected = ctx.jobs.wait(jobId, MAX_JOB_WAIT_MS, agent.id)
      Promise.resolve(collected).catch(() => {})
    } catch {
      // 任务仍保留完整的生命周期与界面投影。等待者登记失败只会失去对可选
      // 完成通知的抑制。
    }
    return { jobId, task }
  }

  async function doctorText(agent, signal) {
    const lines = ['OpenCode 诊断：']
    try {
      const probe = await runUtility(ctx, { command, args: ['--version'], timeoutMs: 5000, maxOutputBytes: 4096, signal })
      if (probe.timedOut) lines.push(`- CLI：${command} ✗ 版本探测超时`)
      else if (probe.exitCode !== 0) lines.push(`- CLI：${command} ✗ 版本探测退出码 ${probe.exitCode}`)
      else lines.push(`- CLI：${command} ✓ ${stripAnsi(probe.output).trim().split(/\r?\n/u)[0] || '已找到'}`)
    } catch (error) {
      lines.push(`- CLI：${command} ✗ ${error instanceof Error ? error.message : String(error)}`)
    }
    const state = getState(agent)
    lines.push(`- 当前会话：${state.enabled ? '开启' : '关闭'}；强制委派：${state.forceDelegate ? '已开启（用户提出 2 个及以上可同步步骤时必须立即开始委派）' : '未开启'}；调用模型：${modelText(state.model)}；模型范围：${modelScopeText(state)}`)
    if (discovery.state === 'ok') {
      const unavailable = models.filter(model => model.available === false)
      lines.push(`- 模型发现：本机 OpenCode 提供 ${discovery.count} 个模型；模型目录 ${models.length} 项，当前菜单显示 ${state.visible.length} 项`)
      lines.push(unavailable.length === 0
        ? '- 模型可用性：菜单中的模型在本机均可用'
        : `- 本机不可用：${unavailable.map(model => model.id).join('、')}（请检查 OpenCode 登录/权限或修改配置 model/models）`)
      if (discovery.error) lines.push(`- 模型目录同步告警：${discovery.error}`)
    } else if (discovery.state === 'failed') {
      lines.push(`- 模型发现失败：${discovery.error}。当前模型目录 ${models.length} 项，可用性未知；可运行 /opencode refresh 重试，或在终端运行 opencode models 排查。`)
    } else {
      lines.push('- 模型发现：已关闭（discoverModels:false）')
    }
    lines.push(`- 超时：${configuredTimeout === 0 ? '不限时（timeoutMs=0，不创建定时器）' : `${configuredTimeout}ms（显式超时）`}；输出保留上限 ${maxOutputBytes} 字节`)
    const overrides = Object.keys(rotateAtTokensByModel).length
    lines.push(`- Worker：同一 Host 生命周期内按 Agent + lane + cwd + model 复用 OpenCode 会话；上下文预算 ${rotateAtTokens} tokens${overrides > 0 ? `（另有 ${overrides} 个按模型覆盖）` : ''}，达到后在下一任务前自动交接并新开 session（handoff 超时 ${handoffTimeoutMs}ms，摘要上限 ${MAX_HANDOFF_CHARS} 字符）`)
    const latestTokenEntry = [...recentJobTokenUsage.entries()].at(-1)
    lines.push(latestTokenEntry
      ? `- Token 遥测：最近缓存 ${recentJobTokenUsage.size}/${MAX_RECENT_JOB_TOKEN_ENTRIES} 个任务；最近 ${latestTokenEntry[0]} · 总 Token ${latestTokenEntry[1].total}（${latestTokenEntry[1].steps} 步）`
      : `- Token 遥测：最近缓存 0/${MAX_RECENT_JOB_TOKEN_ENTRIES} 个任务；尚无已记录任务`)
    lines.push('- 状态持久性：开关、模型、显示集合、多模型路由、强制委派、lane→session 映射、上下文计数与待交接摘要仅存于 live Host 内存；Host 重启、插件重载或 Agent 销毁后回到配置初值（锁定当前模型、多模型路由关闭），同一 lane 后续调用会新建 archived 会话，旧 archived 会话留在 OpenCode 中，插件不再引用也不会自动删除。')
    lines.push('- 手工清理：确认不再需要的 OpenCode 会话可用 opencode session delete <sessionID> 删除（会同时删除子会话）；OpenCode 2.6.7 的 opencode session list 帮助未说明能列出 archived 会话，插件也不提供孤儿会话发现或批量清理入口。')
    lines.push('- 认证、模型权限与计费由本机 OpenCode 配置管理；本插件不保存凭据。')
    return lines.join('\n')
  }

  async function commandHandler({ agent, rawInput, signal }) {
    const input = String(rawInput ?? '').trim()
    const [verb = '', ...rest] = input === '' ? [] : input.split(/\s+/u)
    try {
      assertActive(agent)
      if (verb === '' || verb === 'toggle') {
        await setState(agent, current => ({ ...current, enabled: !current.enabled }))
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'on' || verb === 'enable') {
        await setState(agent, current => ({ ...current, enabled: true }))
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'off' || verb === 'disable') {
        await setState(agent, current => ({ ...current, enabled: false }))
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'force' || verb === 'forced') {
        const action = (rest[0] ?? 'toggle').toLowerCase()
        if (rest.length > 1 || !['on', 'off', 'toggle', 'status'].includes(action)) {
          return { kind: 'error', text: '用法：/opencode force [on|off|toggle|status]' }
        }
        if (action === 'status') {
          const current = getState(agent)
          return { kind: 'success', text: current.forceDelegate ? '强制委派已开启（用户提出 2 个及以上可同步步骤时必须立即开始委派）。' : '强制委派未开启。' }
        }
        await setState(agent, current => {
          const desired = action === 'toggle' ? !current.forceDelegate : action === 'on'
          if (desired && !current.enabled) {
            throw new Error('强制委派只能在 OpenCode 已开启时设置；请先运行 /opencode on。')
          }
          return { ...current, forceDelegate: desired }
        })
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'route' || verb === 'routing' || verb === 'multi') {
        const action = (rest[0] ?? 'toggle').toLowerCase()
        if (rest.length > 1 || !['on', 'off', 'toggle', 'status'].includes(action)) {
          return { kind: 'error', text: '用法：/opencode route [on|off|toggle|status]' }
        }
        const current = getState(agent)
        if (action === 'status') {
          return { kind: 'success', text: `多模型路由：${current.multiModel ? '已开启' : '未开启'}；${modelScopeText(current)}` }
        }
        const desired = action === 'toggle' ? !current.multiModel : action === 'on'
        if (desired) {
          if (!current.enabled) {
            return { kind: 'error', text: '多模型路由只能在 OpenCode 已开启时设置；请先运行 /opencode on。' }
          }
          const allowed = orderedVisible(current.visible, current.model)
          if (allowed.length === 0) {
            return { kind: 'error', text: '当前没有可用的 OpenCode 模型，无法开启多模型路由；请先在显示设置中勾选可用模型。' }
          }
          const unavailable = allowed.filter(id => optionOf(id)?.available === false)
          if (unavailable.length > 0) {
            return { kind: 'error', text: `以下模型当前不可用，无法开启多模型路由：${unavailable.join('、')}。请先在显示设置中取消勾选或刷新模型发现。` }
          }
          await setState(agent, current => ({ ...current, multiModel: true }))
          return { kind: 'success', text: `已开启多模型路由，允许的模型：${allowed.join('、')}。${stateText(agent)}` }
        }
        await setState(agent, current => ({ ...current, multiModel: false }))
        return { kind: 'success', text: `已关闭多模型路由，仅使用当前模型。${stateText(agent)}` }
      }
      if (verb === 'status') return { kind: 'success', text: stateText(agent) }
      if (verb === 'doctor' || verb === 'check') return { kind: 'success', text: await doctorText(agent, signal) }
      if (verb === 'refresh') {
        if (config.discoverModels === false) {
          return { kind: 'error', text: '模型发现已关闭（discoverModels:false）；请启用 discoverModels 后重启插件，再运行 /opencode refresh。' }
        }
        await discoverModels({ retry: false, republish: true })
        if (discovery.state !== 'ok') {
          return { kind: 'error', text: `模型发现失败：${discovery.error ?? '未知错误'}。当前模型目录 ${models.length} 项；请检查 OpenCode CLI 与登录状态后重试 /opencode refresh。` }
        }
        const current = getState(agent)
        const warning = discovery.error ? `；界面状态刷新告警：${discovery.error}` : ''
        return { kind: 'success', text: `模型发现已刷新：本机 OpenCode 提供 ${discovery.count} 个模型；模型目录 ${models.length} 项，当前菜单显示 ${current.visible.length} 项${warning}。` }
      }
      if (verb === 'model' || verb === 'models') {
        const requested = rest.join(' ').trim()
        const current = getState(agent)
        if (!requested) {
          const shown = current.visible.map(id => optionOf(id)).filter(Boolean)
          const options = shown.length === 0
            ? '（插件配置未提供可选模型）'
            : shown.map(model => `${model.label} <${model.id}>${model.available === false ? '（本机不可用）' : ''}`).join('；')
          return { kind: 'success', text: `当前 CLI 调用模型：${current.model ?? '跟随 OpenCode CLI 默认配置'}。当前菜单显示 ${shown.length}/${models.length} 个模型：${options}` }
        }
        const option = optionOf(requested)
        if (!option) {
          return { kind: 'error', text: `未知或未启用的 OpenCode 模型 "${requested}"。可选：${models.map(model => model.id).join(', ') || '（无）'}` }
        }
        if (option.available === false) {
          return { kind: 'error', text: `OpenCode 模型 "${requested}" 不在本机 \`opencode models\` 列表中，当前不可用。请检查 OpenCode 登录/权限或修改插件配置。` }
        }
        await setState(agent, current => {
          if (!current.visible.includes(option.id)) {
            throw new Error(`OpenCode 模型 "${requested}" 未在菜单显示；请先在显示设置中勾选它，再选择调用。`)
          }
          return { ...current, model: option.id }
        })
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'show' || verb === 'hide') {
        const requested = rest.join(' ').trim()
        const option = optionOf(requested)
        if (!requested || !option) {
          return { kind: 'error', text: `${verb} 需要模型目录中的 id；可用 /opencode visible all 或 /opencode shown 查看。` }
        }
        if (verb === 'show') {
          if (option.available === false) {
            return { kind: 'error', text: `OpenCode 模型 "${requested}" 当前不可用，无法加入菜单。` }
          }
          await setState(agent, current => ({ ...current, visible: [...current.visible, option.id] }))
        } else {
          await setState(agent, current => {
            if (current.model === option.id) {
              throw new Error(`OpenCode 模型 "${requested}" 是当前调用模型，不能从${current.multiModel ? '多模型路由的允许集合' : '显示菜单'}隐藏；请先切换到其它模型。`)
            }
            return { ...current, visible: current.visible.filter(id => id !== option.id) }
          })
        }
        return { kind: 'success', text: stateText(agent) }
      }
      if (verb === 'visible' || verb === 'shown') {
        const args = rest.flatMap(part => part.split(',')).map(part => part.trim()).filter(Boolean)
        if (args.length === 0) {
          const current = getState(agent)
          const all = current.visible.map(id => {
            const option = optionOf(id)
            return `${option?.label ?? id} <${id}>${id === current.model ? '（当前调用）' : ''}`
          }).join('；')
          return { kind: 'success', text: `当前菜单显示 ${current.visible.length}/${models.length} 个模型：${all || '（无）'}。使用 /opencode show <id>、hide <id>、visible all 或 visible default 调整。` }
        }
        let requested
        if (args.length === 1 && (args[0] === 'all' || args[0] === 'default' || args[0] === 'reset')) {
          requested = args[0] === 'all'
            ? models.filter(model => model.available !== false).map(model => model.id)
            : defaultVisible
        } else {
          const unknown = args.find(id => !optionOf(id))
          if (unknown) return { kind: 'error', text: `未知的 OpenCode 模型 "${unknown}"。` }
          const unavailable = args.find(id => optionOf(id).available === false)
          if (unavailable) return { kind: 'error', text: `OpenCode 模型 "${unavailable}" 当前不可用，不能加入菜单。` }
          requested = args
        }
        const current = getState(agent)
        const explicit = !(args.length === 1 && ['all', 'default', 'reset'].includes(args[0]))
        if (current.multiModel === true && explicit && !requested.includes(current.model)) {
          return { kind: 'error', text: `当前调用模型 "${current.model}" 必须保留在多模型路由的允许集合中；请先切换到其它模型，再隐藏当前模型。` }
        }
        await setState(agent, current => ({ ...current, visible: orderedVisible(requested, current.model) }))
        return { kind: 'success', text: stateText(agent) }
      }
      return { kind: 'error', text: '用法：/opencode [on|off|status|toggle|force <on|off|toggle|status>|route <on|off|toggle|status>|model <id>|show <id>|hide <id>|visible <all|default|ids…>|refresh|doctor]' }
    } catch (error) {
      return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
  }

  // 1. 单调的会话本地拒绝：旧的工具声明与程序调用都会在执行前策略之后经过这里。
  const guardDispose = toDisposer(ctx.tools.guard((exec) => {
    if (!exec || !DENIED_TOOL_SET.has(exec.name) || !exec.agent) return undefined
    if (getState(exec.agent).enabled) return undefined
    return DISABLED_MESSAGE
  }))

  // 2. 全局命令承载默认状态。非默认 Agent 用同名注册覆盖它，definitionId
  // 携带各自的当前状态。
  let commandDispose = toDisposer(ctx.commands.register(stateCommandDefinition(defaultState)))

  // 3. 主模型工具。model 参数只允许当前会话菜单中显示的模型；运行期再次校验，
  // 且绝不修改用户的当前调用模型。超时仍只由调用参数/配置决定。
  function visibleModelList(visible) {
    return (Array.isArray(visible) ? visible : [])
      .map(id => `${optionOf(id)?.label ?? labelFromId(id)} (${id})`)
      .join('; ')
  }

  function modelRoutingGuidance(allowed) {
    const listed = visibleModelList(allowed) || '（无）'
    const requirement = allowed.length >= 2
      ? 'This session allows two or more models, so the model argument is required on every opencode_run call.'
      : allowed.length === 1
        ? 'When only one model is allowed, the model argument is optional and the call uses that sole allowed model; if supplied it must be that model.'
        : 'No valid CLI model is allowed for this session; opencode_run fails until the user selects an available model.'
    return [
      `MODEL ROUTING — Choose the OpenCode CLI model deliberately for every opencode_run call from the models currently allowed in this session: ${listed}.`,
      requirement,
      'Match each task to a suitable model based on task difficulty, required capability, and cost/latency. Do not route the simplest, mechanical, or trivial work to the strongest, smartest, most capable, or most expensive model just because it is active or the strongest; use lighter/cheaper capable models for straightforward work and reserve stronger models for tasks that genuinely need them.',
      'Complex implementation or research should go to a capable model rather than automatically the cheapest allowed model.',
      'If every delegated task is complex and only one allowed model can handle it, route all of those tasks to that one capable model. Still emit a separate opencode_run call per task/workstream with its own distinct lowercase lane so each runs in its own CLI subprocess rather than one worker doing everything serially.',
      'The model argument changes only the OpenCode CLI model for that delegation; it never changes the DSH main model.',
    ].join('\n')
  }

  function lockedModelGuidance(allowed) {
    const listed = visibleModelList(allowed) || '（无）'
    return [
      `MODEL LOCK — This session is locked to the user-selected OpenCode CLI model: ${listed}.`,
      'Omit the model argument or pass that exact model; do not choose or route tasks to any other model. The Host rejects any other model before creating a job or starting the CLI.',
      'The model argument changes only the OpenCode CLI model for that delegation; it never changes the DSH main model.',
    ].join('\n')
  }

  function noModelGuidance() {
    return [
      'MODEL LOCK — No valid OpenCode CLI model is available for this session.',
      'opencode_run fails until the user selects an available model or fixes the model configuration; do not silently use another model.',
    ].join('\n')
  }

  function buildOpenCodeRunParameters(allowed) {
    const ids = Array.isArray(allowed) ? [...allowed] : []
    const required = ['lane', 'prompt']
    if (ids.length >= 2) required.push('model')
    const listed = visibleModelList(ids) || '（无）'
    const properties = {
      lane: { type: 'string', minLength: 1, maxLength: 64, description: 'Stable lowercase workstream slug chosen by you, for example research-auth, test-suite, or log-triage. Same-lane calls reuse the same OpenCode session and run in order. Different lanes are independent workers that DSH can run in parallel: use distinct lanes only for genuinely independent workstreams; a single lane is fine.' },
      prompt: { type: 'string', minLength: 1, description: 'Complete, self-contained instructions for this task. The worker does not see this conversation, but it keeps its own lane history across calls; later tasks can refer to earlier work in the same lane. Include the deliverable and acceptance checks needed to verify the result.' },
      cwd: { type: 'string', description: 'Optional working directory; empty uses the current Agent Session directory.' },
      timeoutMs: { type: 'integer', minimum: 0, description: 'Optional explicit timeout in milliseconds. Omit or use 0 for no timeout; the call then runs until the CLI exits or the user cancels. Budget by task size: 60000–180000 for short checks, 600000–1200000 for focused implementation, or omit/use 0 for genuinely long work; never apply one short timeout to broad exploration.' },
      maxOutputBytes: { type: 'integer', minimum: 1024, maximum: 64000, description: 'Maximum bytes retained per output stream.' },
    }
    if (ids.length > 0) {
      properties.model = {
        type: 'string',
        enum: ids,
        description: `OpenCode CLI model for this call; must be one of the models currently allowed in this session: ${listed}. ${ids.length >= 2 ? 'Required because two or more models are allowed in this session.' : 'Optional when only one model is allowed; omit to use that model.'} Changes only the OpenCode CLI model, not the DSH main model.`,
      }
    }
    return {
      type: 'object',
      additionalProperties: false,
      properties,
      required,
    }
  }

  function buildOpenCodeRunTool({ allowed = effectiveAllowedModels(defaultState), locked = true, forced = false } = {}) {
    const allowedIds = Array.isArray(allowed) ? [...allowed] : []
    const routingDescription = allowedIds.length === 0
      ? NO_MODEL_DESCRIPTION
      : locked ? LOCKED_MODEL_DESCRIPTION : MODEL_ROUTING_DESCRIPTION
    const description = `${forced ? FORCE_OPENCODE_RUN_DESCRIPTION : OPENCODE_RUN_DESCRIPTION} ${routingDescription}`
    const routingGuidance = allowedIds.length === 0
      ? noModelGuidance()
      : locked ? lockedModelGuidance(allowedIds) : modelRoutingGuidance(allowedIds)
    const guidanceText = `${forced ? FORCE_OFFLOAD_GUIDANCE : OFFLOAD_GUIDANCE}\n${routingGuidance}\n${DELEGATION_RECOVERY_GUIDANCE}`
    const guidance = forced
      ? {
          section: FORCE_GUIDANCE_SECTION,
          order: 'TOOL_SUBAGENT',
          text: guidanceText,
          retirement: 'The forced OpenCode delegation policy no longer applies because its tools are not available in this session.',
        }
      : {
          order: 'TOOL_SUBAGENT',
          text: guidanceText,
          retirement: 'The OpenCode delegation policy no longer applies because its tools are not available in this session.',
        }
    return {
      name: 'opencode_run',
      description,
      guidance,
      // 在 DSH 层调用彼此独立；worker 池串行化共享 lane 的调用，并并发运行
      // 不同 lane。
      isConcurrencySafe: () => true,
      parameters: buildOpenCodeRunParameters(allowedIds),
      output: {
      schema: {
        type: 'object',
        properties: {
          output: { type: 'string' },
          exitCode: { type: 'integer' },
          timedOut: { type: 'boolean' },
          truncated: { type: 'boolean' },
          cwd: { type: 'string' },
          lane: { type: 'string' },
          workerGeneration: { type: 'integer' },
          contextTokens: { type: 'integer' },
          rotationPending: { type: 'boolean' },
          rotated: { type: 'boolean' },
        },
        required: ['output', 'timedOut', 'truncated', 'cwd'],
      },
      render: (_args, value) => [{ type: 'text', text: value.output || 'OpenCode worker 正常结束但最终输出为空（empty）。' }],
    },
    async execute(raw, exec) {
      const args = raw && typeof raw === 'object' ? raw : {}
      assertActive(exec.agent)
      const state = getState(exec.agent)
      if (!state.enabled) throw new Error(DISABLED_MESSAGE)
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('prompt must be a non-empty string')
      const lane = normalizeLane(args.lane)
      const requestedModel = readText(args.model)
      const model = resolveModelForRun(state, requestedModel)
      const requestedCwd = readText(args.cwd) ?? readText(config.cwd)
      const sessionCwd = exec.agent?.session ? ctx.workingDirectory.get(exec.agent.session) : undefined
      const baseCwd = sessionCwd ? resolve(sessionCwd) : process.cwd()
      const cwd = requestedCwd ? resolve(baseCwd, requestedCwd) : baseCwd
      const limit = Math.min(maxOutputBytes, clamp(Number(args.maxOutputBytes) || maxOutputBytes, 1024, 64000))
      const deadline = normalizeTimeoutMs(args.timeoutMs, configuredTimeout)
      const launched = launchDelegatedJob(exec.agent, { lane, model }, (onProgress, onTokenUsage) => startTask(exec.agent, exec.signal, current => runWorkerTask(current, {
        lane,
        prompt: args.prompt.trim(),
        cwd,
        model,
        timeoutMs: deadline,
        maxOutputBytes: limit,
        onProgress,
        onTokenUsage,
      })))
      const task = launched.task
      try {
        const value = await task.done
        const terminal = finalizeTask(task, { value })
        if (terminal.status !== 'completed') throw new OpenCodeDelegationError(terminal)
        if (terminal.empty) return { ...value, output: terminal.outputText }
        return value
      } catch (error) {
        if (error instanceof OpenCodeDelegationError) throw error
        const terminal = finalizeTask(task, { error })
        throw new OpenCodeDelegationError(terminal)
      }
    },
    }
  }

  const baseOpenCodeRunTool = buildOpenCodeRunTool({ allowed: effectiveAllowedModels(defaultState), locked: true, forced: false })
  const toolDispose = toDisposer(ctx.tools.register(baseOpenCodeRunTool))

  // 4. 外部子代理 provider 读取同一份各父 Agent 的模型选择。
  const providerDispose = toDisposer(ctx.subagents.registerProvider({
    name: providerName,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: false },
    inheritsParentContext: false,
    async start(request) {
      assertActive(request.parent)
      if (!getState(request.parent).enabled) throw new Error(DISABLED_MESSAGE)
      const prompt = request.prompt.map(part => part.type === 'text' ? part.text : '').filter(Boolean).join('\n\n')
      if (!prompt.trim()) throw new Error('OpenCode 委派缺少文本 prompt。')
      // DSH 外部 provider 把模型撰写的 description 作为 `label` 传入。这里
      // 把它当作持久复用的稳定工作流名称；无关的后台任务应使用不同描述。
      const lane = normalizeLane(request.label ?? 'background')
      const model = resolveProviderModel(getState(request.parent))
      const parentCwd = request.parent?.session ? ctx.workingDirectory.get(request.parent.session) : undefined
      const baseCwd = parentCwd ? resolve(parentCwd) : process.cwd()
      const cwd = resolve(baseCwd, request.cwd ?? '.')
      const launched = launchDelegatedJob(request.parent, { lane, model, background: true }, (onProgress, onTokenUsage) => startTask(request.parent, request.signal, current => runWorkerTask(current, {
        lane,
        prompt: prompt.trim(),
        cwd,
        model,
        timeoutMs: configuredTimeout,
        maxOutputBytes,
        onProgress,
        onTokenUsage,
      })))
      const task = launched.task
      const present = (terminal, value) => ({
        output: [{ type: 'text', text: terminal.status === 'completed' ? terminal.outputText : terminal.diagnostic }],
        stopReason: terminal.status === 'completed' ? 'completed' : terminal.status === 'killed' ? 'aborted' : 'error',
        diagnostic: terminal.status === 'completed'
          ? terminal.empty
            ? terminal.summary
            : value?.truncated ? 'Output truncated by bundle limit.' : undefined
          : terminal.diagnostic,
      })
      return {
        id: `opencode-${randomUUID()}`,
        result: task.done.then(
          value => present(finalizeTask(task, { value }), value),
          error => {
            const terminal = finalizeTask(task, { error })
            return present(terminal)
          },
        ),
        dispose: async () => {
          task.cancel(RUN_DISPOSED_MESSAGE)
          await task.done.catch(() => {})
        },
      }
    },
  }))

  const offDispose = ctx.on('agent/disposed', (event) => {
    const agent = event?.agent ?? event
    if (!agent) return
    if (typeof agent === 'object') disposedAgents.add(agent)
    workers.retireAgent(agent)
    cancelAgentTasks(agent, AGENT_DISPOSED_MESSAGE)
    const previous = stateTails.get(agent) ?? Promise.resolve()
    const cleanup = previous.catch(() => {}).then(async () => {
      const entry = entries.get(agent)
      if (!entry) return
      entries.delete(agent)
      await disposeEntryResources(entry)
    })
    stateTails.set(agent, cleanup)
    void cleanup.then(() => {
      if (stateTails.get(agent) === cleanup) stateTails.delete(agent)
    }, () => {
      if (stateTails.get(agent) === cleanup) stateTails.delete(agent)
    })
  })

  return () => {
    if (cleanupPromise) return cleanupPromise
    disposed = true
    cleanupPromise = (async () => {
      await Promise.resolve()
      clearDiscoveryRetry()
      if (discoveryController) discoveryController.abort(new Error(PLUGIN_UNLOADED_RUN_MESSAGE))
      if (typeof offDispose === 'function') offDispose()
      workers.dispose()
      const pending = allTasks()
      for (const task of pending) task.cancel(PLUGIN_UNLOADED_RUN_MESSAGE)
      await republishTail.catch(() => {})
      const pendingStates = [...stateTails.values()]
      await Promise.allSettled(pendingStates)
      stateTails.clear()
      await disposeSafely(providerDispose)
      await disposeSafely(toolDispose)
      await disposeSafely(commandDispose)
      await disposeSafely(guardDispose)
      const live = [...entries.values()].reverse()
      entries.clear()
      for (const entry of live) await disposeEntryResources(entry)
      await Promise.allSettled(pending.map(task => task.done))
      if (discoveryFlight) await discoveryFlight.catch(() => {})
    })()
    return cleanupPromise
  }
}
