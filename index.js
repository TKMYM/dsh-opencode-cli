/**
 * OpenCode bridge + per-session user controls.
 *
 * One Host plugin owns live session state so tools, the external subagent
 * provider and human commands can never disagree about the CLI model:
 *   - `opencode_run` and `delegate_to_opencode` read the receiving Agent's
 *     selected model at call time (the user's menu selection is authoritative).
 *   - `/opencode on|off|status|toggle|model <id>|doctor` is the session-authorized
 *     control/diagnostic channel used by the input-bar button and submenu.
 *   - Non-default Agents get a scoped `/opencode` registration whose versioned
 *     `definitionId` carries {enabled, model, catalog}. The Web Client recovers
 *     it from the pure `commands.list(agent)` read without writing session logs.
 *
 * No private Remote namespace, generated codecs, or external npm imports.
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

/** Capability probe used before activation; names are diagnostics, never version checks. */
export function missingHostCapabilities(ctx) {
  return HOST_CONTRACT
    .filter(([service, method]) => typeof ctx?.[service]?.[method] !== 'function')
    .map(([service, method]) => `${service}.${method}`)
}

// Model-facing delegation policy. It is attached to opencode_run as tool
// guidance, so DSH renders it only while the OpenCode tools are visible for the
// current Agent; switching OpenCode off hides the tools and this policy together.
const OFFLOAD_GUIDANCE = [
  'OpenCode delegation policy (active for this session — the plugin switch is ON). The switch grants permission to delegate directly without asking the user, but only when BOTH conditions hold: (a) the task is substantial enough that briefing a worker, waiting for it, and reviewing its result is worth the overhead; and (b) its deliverable and acceptance criteria are independently verifiable. If either condition fails, handle the task directly in the main model — in particular short questions, quick edits or lookups, and tasks requiring your own judgment, design, or security assessment. If the user explicitly asks for your own judgment or says not to delegate, handle it directly; that overrides this permission.',
  'STEP 1 — Decide honestly whether to delegate. Use OpenCode only for qualifying work. Do not hand off short questions, conversational answers, judgment calls, or tasks whose success you could not check from the returned deliverable. Do not force delegation just because the switch is on: handling a non-qualifying task directly is the expected route.',
  'STEP 2 — Parallelize only genuinely independent qualifying work. When two or more qualifying workstreams have separate deliverables and do not depend on each other, emit one opencode_run call per workstream in the SAME assistant message, each with a distinct lowercase lane and a self-contained prompt. One qualifying lane is fine: a single worker call is the right choice for one qualifying task, and there is no quota or benefit in splitting artificially for maximum fan-out. Dependent stages stay ordered. If more independent workstreams exist than available concurrent slots, dispatch what fits now and the rest as slots free.',
  'STEP 3 — Brief, reuse lanes, and verify. Keep requirements, acceptance criteria, worker briefs, final integration, and the user-facing reply in the main model. Each worker prompt must include paths/URLs, constraints, acceptance checks, and the exact concise deliverable wanted. Reuse the same lowercase lane for follow-ups in one workstream; use a new lane for each genuinely independent workstream. Same-lane calls are serialized; different lanes run concurrently. Give concurrent writers disjoint files/directories or isolated worktrees. Use delegate_to_opencode only for background/asynchronous work when listed, with distinct descriptions for independent jobs. Workers remember only their own lane, not this conversation. Before reporting, verify key claims, edits, and tests yourself rather than trusting worker output.',
  'STEP 4 — Recover proportionally. After a timeout, failure, cancellation, empty result, or incomplete output, read the terminal diagnostic (type, lane, jobId, activity, partial text). Retry or continue the same lane — or adjust scope or lane — only when a retry is reasonably likely to address the diagnosed cause. Otherwise fall back directly: handle the task yourself in the main model or use another suitable approach. Retries are optional, not mandatory, and you do not need to prove worker incapacity before falling back.',
].join('\n')

class OpenCodeCancelledError extends Error {
  constructor(reason, cause) {
    super(reason, cause === undefined ? undefined : { cause })
    this.name = 'OpenCodeCancelledError'
    this.code = 'OPENCODE_CANCELLED'
  }
}

/** Structured terminal failure surfaced to DSH as a real tool error. */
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
    // Teardown is idempotent; one half must not strand the other.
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
  const discoveryTimeoutMs = clamp(Number(config.discoveryTimeoutMs) || 8000, 500, 20000)
  const rotateAtTokens = normalizeRotateAtTokens(config.rotateAtTokens)
  const rotateAtTokensByModel = normalizeRotateAtTokensByModel(config.rotateAtTokensByModel)
  const handoffTimeoutMs = normalizeTimeoutMs(config.handoffTimeoutMs, DEFAULT_HANDOFF_TIMEOUT_MS) || DEFAULT_HANDOFF_TIMEOUT_MS
  const { defaultModel, models, defaultVisible } = buildCatalog(config)
  const defaultState = Object.freeze({
    enabled: true,
    model: defaultModel,
    visible: Object.freeze([...defaultVisible]),
  })
  let disposed = false
  const discovery = {
    state: config.discoverModels === false ? 'skipped' : 'idle',
    error: null,
    count: 0,
    updatedAt: 0,
  }
  const DISCOVERY_RETRY_DELAYS_MS = [2000, 5000]
  let discoveryFlight = null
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
    // Do not keep a CLI/test process alive only for a pending background retry.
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

  // Optional capability discovery. Only model ids are read; no prompt or user
  // data is sent. Failure never blocks plugin activation, and the UI still
  // works while availability is unknown. A failed startup probe is retried in
  // the background and can always be refreshed explicitly with /opencode refresh.
  async function discoverModels({ retry = true, republish = false } = {}) {
    if (config.discoverModels === false) return false
    if (discoveryFlight) return discoveryFlight
    if (!retry) clearDiscoveryRetry()
    const controller = new AbortController()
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
        if (republish) {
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
        if (retry) scheduleDiscoveryRetry()
        return false
      } finally {
        if (discoveryFlight === flight) discoveryFlight = null
        if (discoveryController === controller) discoveryController = null
      }
    })()
    discoveryFlight = flight
    return flight
  }

  if (config.discoverModels !== false) {
    await discoverModels({ retry: true, republish: false })
  }

  /** Non-default state only: @type {Map<object, {state:{enabled:boolean,model:string|undefined}, restrictDispose?:Function, commandDispose?:Function}>} */
  const entries = new Map()
  const stateTails = new Map()
  const workers = new WorkerPool({ rotateAtTokens, rotateAtTokensByModel })

  // Every tool/provider invocation is one tracked task, including time spent
  // waiting in a worker's FIFO. Cancelling a task aborts its queue wait and any
  // OpenCode CLI child it currently owns.
  const activeTasks = new Map()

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
    prompt, cwd, model, timeoutMs, maxOutputBytes: limit, session, newSession, title,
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
        if (!raw.timedOut && raw.exitCode === 0) {
          const parsed = parseOpenCodeEvents(raw.stdout)
          if (parsed.errors.length === 0 && parsed.text) summary = parsed.text.slice(0, MAX_HANDOFF_CHARS)
        }
      } catch (error) {
        if (task.cancelReason) throw error instanceof OpenCodeCancelledError ? error : new OpenCodeCancelledError(task.cancelReason, error)
        if (task.signal.aborted) throw error
        // Non-cancellation failure: a bounded mechanical handoff still rotates.
      }
    }
    if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason)
    if (task.signal.aborted) throw task.signal.reason ?? new Error('Aborted')
    if (!summary) summary = workers.fallbackHandoff(worker)
    workers.finishRotation(worker, summary)
  }

  async function runWorkerTask(task, {
    lane, prompt, cwd, model, timeoutMs, maxOutputBytes: limit, onProgress,
  }) {
    task.lane = normalizeLane(lane)
    task.cwd = cwd
    task.model = model ?? null
    task.timeoutMs = timeoutMs
    const worker = workers.workerFor(task.agent, { lane: task.lane, cwd, model })
    return workers.withTurn(worker, task.signal, async () => {
      if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
      if (task.cancelReason) throw new OpenCodeCancelledError(task.cancelReason)
      if (!getState(task.agent).enabled) throw new Error(DISABLED_MESSAGE)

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
      const raw = await runCliRaw(task, {
        prompt: buildWorkerPrompt(prompt, handoffUsed),
        cwd: worker.cwd,
        model: worker.model ?? undefined,
        timeoutMs,
        maxOutputBytes: limit,
        session: worker.sessionId ?? undefined,
        newSession: startingNewSession,
        title: startingNewSession ? `DSH worker: ${worker.lane}` : undefined,
      })
      const parsed = parseOpenCodeEvents(raw.stdout)
      task.lastParsed = parsed
      if (parsed.sessionId) {
        worker.sessionId = parsed.sessionId
        if (handoffUsed) worker.handoff = null
      }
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

  /** Keep catalog order, drop unknown ids, and never hide the active model. */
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
   * Derive the single terminal truth for a task. Both the DSH job projection
   * and the foreground tool/provider consume this same object. Process exits
   * that did not produce a successful final answer are failures here even when
   * cli.js returned a structured raw value instead of throwing.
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
      sessionId: parsed.sessionId,
      cause: error instanceof Error ? error : undefined,
    })
    return task.terminal
  }

  function encodeState(state) {
    const payload = {
      v: 2,
      e: state.enabled ? 1 : 0,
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
      // Visibility is diagnostic detail; the state itself remains authoritative.
    }
    let discoveryNote = ''
    if (discovery.state === 'failed') discoveryNote = `；模型发现失败（${discovery.error}），可运行 /opencode refresh 重试`
    else if (discovery.state === 'skipped') discoveryNote = '；模型发现已关闭（discoverModels:false）'
    return `${state.enabled ? 'OpenCode 已开启（仅当前会话）' : 'OpenCode 已关闭（仅当前会话）'}；CLI 调用模型：${modelText(state.model)}；菜单显示 ${state.visible.length}/${models.length} 个模型${visibility}${discoveryNote}`
  }

  function stateCommandDefinition(state) {
    const unavailable = availabilityOf(state.model) === false
    return {
      definitionId: encodeState(state),
      name: COMMAND_NAME,
      description: `${state.enabled ? 'OpenCode 已开启' : 'OpenCode 已关闭'} · CLI 模型：${labelOf(state.model)}${unavailable ? '（本机不可用）' : ''}`,
      input: { hint: '[on|off|status|model <id>|show <id>|hide <id>|visible <all|default|ids…>|refresh|doctor]' },
      recordInput: false,
      handler: commandHandler,
    }
  }

  /**
   * Replace the command descriptors after the model catalog changes. The
   * client reads models from the effective `/opencode` descriptor, so the
   * global default definition and every live non-default Agent shadow must be
   * republished; otherwise the UI would keep showing the pre-refresh catalog.
   */
  async function republishCommandSurfaces() {
    if (disposed) return
    const previousGlobal = commandDispose
    await disposeSafely(previousGlobal)
    if (disposed) return
    commandDispose = toDisposer(ctx.commands.register(stateCommandDefinition(defaultState)))
    for (const agent of [...entries.keys()]) {
      const previousTail = stateTails.get(agent) ?? Promise.resolve()
      const refresh = previousTail.catch(() => {}).then(async () => {
        if (disposed) return
        const entry = entries.get(agent)
        if (!entry) return
        const previous = entry.commandDispose
        entry.commandDispose = undefined
        await disposeSafely(previous)
        if (disposed) return
        const scope = commandsOf(agent)
        if (!scope || typeof scope.register !== 'function') return
        entry.commandDispose = toDisposer(scope.register(stateCommandDefinition(entry.state)))
      })
      stateTails.set(agent, refresh)
      try {
        await refresh
      } finally {
        if (stateTails.get(agent) === refresh) stateTails.delete(agent)
      }
    }
  }

  /** Serialize state transitions and compute each transition from the latest committed state. */
  function setState(agent, update) {
    if (!agent) return Promise.reject(new Error('agent is required'))
    const previous = stateTails.get(agent) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => {
      if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
      const prev = getState(agent)
      const next = typeof update === 'function' ? update(prev) : update
      return commitState(agent, next)
    })
    stateTails.set(agent, current)
    return current.finally(() => {
      if (stateTails.get(agent) === current) stateTails.delete(agent)
    })
  }

  /** Move one Agent to `next`, keeping guard, visible restriction and descriptor consistent. */
  async function commitState(agent, next) {
    if (!agent) throw new Error('agent is required')
    const existing = entries.get(agent)
    const prev = existing?.state ?? defaultState
    const model = next.model ?? defaultModel
    const normalized = Object.freeze({
      enabled: next.enabled === true,
      model,
      visible: Object.freeze(orderedVisible(next.visible ?? prev.visible, model)),
    })
    if (prev.enabled === normalized.enabled && prev.model === normalized.model && sameIds(prev.visible, normalized.visible)) {
      if (!normalized.enabled) cancelAgentTasks(agent, DISABLED_RUN_MESSAGE)
      return
    }

    const isDefault = normalized.enabled && normalized.model === defaultModel && sameIds(normalized.visible, defaultVisible)
    const tools = !normalized.enabled && existing?.restrictDispose === undefined ? toolsOf(agent) : undefined
    if (!normalized.enabled && !existing?.restrictDispose && (!tools || typeof tools.restrict !== 'function')) {
      throw new Error('OpenCode 开关：当前 Agent 的 tools.restrict 不可用')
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
    // Flip the in-memory state first: the monotonic guard reads it synchronously.
    entry.state = normalized
    try {
      if (normalized.enabled && entry.restrictDispose !== undefined) {
        const dispose = entry.restrictDispose
        entry.restrictDispose = undefined
        await disposeSafely(dispose)
      } else if (!normalized.enabled && entry.restrictDispose === undefined) {
        entry.restrictDispose = toDisposer(tools.restrict({ deny: [...OPENCODE_TOOLS] }))
      }

      const previousCommand = entry.commandDispose
      entry.commandDispose = undefined
      await disposeSafely(previousCommand)
      if (isDefault) {
        entries.delete(agent)
      } else {
        entry.commandDispose = toDisposer(commandScope.register(stateCommandDefinition(normalized)))
      }
      if (!normalized.enabled) cancelAgentTasks(agent, DISABLED_RUN_MESSAGE)
    } catch (error) {
      // Best-effort rollback to the last committed state.
      entry.state = prev
      if (!existing) {
        const dispose = entry.restrictDispose
        entry.restrictDispose = undefined
        entries.delete(agent)
        await disposeSafely(dispose)
      } else {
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
          if (entry.commandDispose === undefined) {
            const previousScope = commandsOf(agent)
            if (previousScope && typeof previousScope.register === 'function') {
              entry.commandDispose = toDisposer(previousScope.register(stateCommandDefinition(prev)))
            }
          }
        } catch {
          // Preserve the original failure; a later command or teardown can retry cleanup.
        }
      }
      throw error
    }
  }

  /**
   * Register one real delegation in DSH's background-job registry. The built-in
   * Background Jobs UI subscribes to this registry, so running, completed and
   * failed delegations are visible to the user without duplicating result text
   * in the model conversation. `launch` runs only after the registry accepts
   * the job; a full/corrupt registry therefore cannot leave an invisible CLI.
   */
  function launchDelegatedJob(agent, { lane, model, background = false }, launch) {
    let task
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
          task = launch(report)
          const append = (text) => {
            if (typeof text === 'string' && text.trim()) {
              try { handle.append(text, { channel: 'stdout' }) } catch {}
            }
          }
          const done = task.done.then((value) => {
            const terminal = finalizeTask(task, { value })
            append(terminal.outputText)
            return {
              status: terminal.status,
              detail: terminal.detail,
              ...(Number.isInteger(terminal.exitCode) ? { exitCode: terminal.exitCode } : {}),
            }
          }, (error) => {
            const terminal = finalizeTask(task, { error })
            append(terminal.diagnostic)
            return {
              status: terminal.status,
              detail: terminal.detail,
              ...(Number.isInteger(terminal.exitCode) ? { exitCode: terminal.exitCode } : {}),
            }
          })
          return {
            done,
            cancel(reason) {
              task?.cancel(reason || '用户停止了 OpenCode 委派任务')
            },
          }
        },
      })
    } catch (error) {
      throw new Error(`OpenCode 委派状态登记失败：${errorMessage(error)}`, { cause: error })
    }
    if (task) task.jobId = jobId
    // DSH's built-in job tools deliver a completion notice for every settled
    // job nobody waited on. This foreground promise is our wait: keeping it
    // registered marks the settlement as already collected and prevents a
    // duplicate model turn. It has the same ~24.8-day technical timer ceiling
    // as a CLI timeout; normal completion, cancellation or owner disposal settles it.
    try {
      const collected = ctx.jobs.wait(jobId, MAX_JOB_WAIT_MS, agent.id)
      Promise.resolve(collected).catch(() => {})
    } catch {
      // The job still has its durable lifecycle and UI projection. A failed
      // waiter registration only loses suppression of the optional notice.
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
    lines.push(`- 当前会话：${state.enabled ? '开启' : '关闭'}；调用模型：${modelText(state.model)}`)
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
    lines.push('- 状态持久性：开关、模型、显示集合、lane→session 映射、上下文计数与待交接摘要仅存于 live Host 内存；Host 重启、插件重载或 Agent 销毁后回到配置初值，同一 lane 后续调用会新建 archived 会话，旧 archived 会话留在 OpenCode 中，插件不再引用也不会自动删除。')
    lines.push('- 手工清理：确认不再需要的 OpenCode 会话可用 opencode session delete <sessionID> 删除（会同时删除子会话）；OpenCode 2.6.7 的 opencode session list 帮助未说明能列出 archived 会话，插件也不提供孤儿会话发现或批量清理入口。')
    lines.push('- 认证、模型权限与计费由本机 OpenCode 配置管理；本插件不保存凭据。')
    return lines.join('\n')
  }

  async function commandHandler({ agent, rawInput, signal }) {
    const input = String(rawInput ?? '').trim()
    const [verb = '', ...rest] = input === '' ? [] : input.split(/\s+/u)
    try {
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
              throw new Error(`OpenCode 模型 "${requested}" 是当前调用模型，不能从显示菜单隐藏；请先切换到其它模型。`)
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
        await setState(agent, current => ({ ...current, visible: orderedVisible(requested, current.model) }))
        return { kind: 'success', text: stateText(agent) }
      }
      return { kind: 'error', text: '用法：/opencode [on|off|status|toggle|model <id>|show <id>|hide <id>|visible <all|default|ids…>|refresh|doctor]' }
    } catch (error) {
      return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
  }

  // 1. Monotonic session-local denial: old tool declarations and program calls
  // both pass through here after pre-execute policy.
  const guardDispose = toDisposer(ctx.tools.guard((exec) => {
    if (!exec || !DENIED_TOOL_SET.has(exec.name) || !exec.agent) return undefined
    if (getState(exec.agent).enabled) return undefined
    return DISABLED_MESSAGE
  }))

  // 2. The global command carries the default state. Non-default Agents shadow
  // it with the same name and a definitionId carrying their current state.
  let commandDispose = toDisposer(ctx.commands.register(stateCommandDefinition(defaultState)))

  // 3. Main-model tools. Model selection belongs to the user's input-bar menu;
  // the model selects only a workstream lane, never the CLI model or timeout.
  const toolDispose = toDisposer(ctx.tools.register({
    name: 'opencode_run',
    description: 'Run one OpenCode execution worker on a separate model/account as a subprocess of this DSH main model. With the plugin switch ON, you have permission to delegate directly without asking only for substantive tasks that are worth the briefing, waiting, and review cost and whose deliverable and acceptance criteria are independently verifiable. Otherwise handle the task directly in the main model, especially short questions and judgment calls; an explicit user request for your own judgment or no delegation overrides this permission. Parallelize only genuinely independent qualifying workstreams: one qualifying lane is fine, and there is no requirement to maximize fan-out. The main model verifies key claims, edits, and tests before reporting. On failure or timeout, retry only when a retry is likely to help; otherwise fall back directly to handling the task. Apply the delegation policy in guidance. The same lane reuses one persistent OpenCode worker session with automatic context rotation and handoff. Returns bounded text output on success or a structured terminal failure diagnostic.',
    guidance: {
      order: 'TOOL_SUBAGENT',
      text: OFFLOAD_GUIDANCE,
      retirement: 'The OpenCode delegation policy no longer applies because its tools are not available in this session.',
    },
    // Calls are independent at the DSH layer; the worker pool serializes calls
    // sharing a lane and runs different lanes concurrently.
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lane: { type: 'string', minLength: 1, maxLength: 64, description: 'Stable lowercase workstream slug chosen by you, for example research-auth, test-suite, or log-triage. Same-lane calls reuse the same OpenCode session and run in order. Different lanes are independent workers that DSH can run in parallel: use distinct lanes only for genuinely independent workstreams; a single lane is fine.' },
        prompt: { type: 'string', minLength: 1, description: 'Complete, self-contained instructions for this task. The worker does not see this conversation, but it keeps its own lane history across calls; later tasks can refer to earlier work in the same lane. Include the deliverable and acceptance checks needed to verify the result.' },
        cwd: { type: 'string', description: 'Optional working directory; empty uses the current Agent Session directory.' },
        timeoutMs: { type: 'integer', minimum: 0, description: 'Optional explicit timeout in milliseconds. Omit or use 0 for no timeout; the call then runs until the CLI exits or the user cancels.' },
        maxOutputBytes: { type: 'integer', minimum: 1024, maximum: 64000, description: 'Maximum bytes retained per output stream.' },
      },
      required: ['lane', 'prompt'],
    },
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
      if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
      if (!getState(exec.agent).enabled) throw new Error(DISABLED_MESSAGE)
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('prompt must be a non-empty string')
      const lane = normalizeLane(args.lane)
      const model = getState(exec.agent).model
      const requestedCwd = readText(args.cwd) ?? readText(config.cwd)
      const sessionCwd = exec.agent?.session ? ctx.workingDirectory.get(exec.agent.session) : undefined
      const baseCwd = sessionCwd ? resolve(sessionCwd) : process.cwd()
      const cwd = requestedCwd ? resolve(baseCwd, requestedCwd) : baseCwd
      const limit = Math.min(maxOutputBytes, clamp(Number(args.maxOutputBytes) || maxOutputBytes, 1024, 64000))
      const deadline = normalizeTimeoutMs(args.timeoutMs, configuredTimeout)
      const launched = launchDelegatedJob(exec.agent, { lane, model }, onProgress => startTask(exec.agent, exec.signal, current => runWorkerTask(current, {
        lane,
        prompt: args.prompt.trim(),
        cwd,
        model,
        timeoutMs: deadline,
        maxOutputBytes: limit,
        onProgress,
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
  }))

  // 4. External subagent provider reads the same per-parent selection.
  const providerDispose = toDisposer(ctx.subagents.registerProvider({
    name: providerName,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: false },
    inheritsParentContext: false,
    async start(request) {
      if (disposed) throw new Error(PLUGIN_DISPOSED_MESSAGE)
      if (!getState(request.parent).enabled) throw new Error(DISABLED_MESSAGE)
      const prompt = request.prompt.map(part => part.type === 'text' ? part.text : '').filter(Boolean).join('\n\n')
      if (!prompt.trim()) throw new Error('OpenCode 委派缺少文本 prompt。')
      // DSH's external provider receives the model-authored description as
      // `label`. It is the stable workstream name for persistent reuse here;
      // unrelated background jobs should use distinct descriptions.
      const lane = normalizeLane(request.label ?? 'background')
      const model = getState(request.parent).model
      const parentCwd = request.parent?.session ? ctx.workingDirectory.get(request.parent.session) : undefined
      const baseCwd = parentCwd ? resolve(parentCwd) : process.cwd()
      const cwd = resolve(baseCwd, request.cwd ?? '.')
      const launched = launchDelegatedJob(request.parent, { lane, model, background: true }, onProgress => startTask(request.parent, request.signal, current => runWorkerTask(current, {
        lane,
        prompt: prompt.trim(),
        cwd,
        model,
        timeoutMs: configuredTimeout,
        maxOutputBytes,
        onProgress,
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
    if (agent) {
      workers.retireAgent(agent)
      cancelAgentTasks(agent, AGENT_DISPOSED_MESSAGE)
      entries.delete(agent)
    }
  })

  return async () => {
    disposed = true
    clearDiscoveryRetry()
    if (discoveryController) discoveryController.abort(new Error(PLUGIN_UNLOADED_RUN_MESSAGE))
    stateTails.clear()
    if (typeof offDispose === 'function') offDispose()
    workers.dispose()
    const pending = allTasks()
    for (const task of pending) task.cancel(PLUGIN_UNLOADED_RUN_MESSAGE)
    await disposeSafely(providerDispose)
    await disposeSafely(toolDispose)
    await disposeSafely(commandDispose)
    await disposeSafely(guardDispose)
    const live = [...entries.values()].reverse()
    entries.clear()
    for (const entry of live) {
      await disposeSafely(entry.commandDispose)
      await disposeSafely(entry.restrictDispose)
    }
    await Promise.allSettled(pending.map(task => task.done))
    if (discoveryFlight) await discoveryFlight.catch(() => {})
  }
}
