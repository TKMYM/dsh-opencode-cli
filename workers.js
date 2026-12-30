/**
 * 某个 Agent 的持久 OpenCode worker 通道（lane）。
 *
 * “worker”是保存在 OpenCode 后台服务中的逻辑会话，按 lane + cwd + model
 * 区分。每个 `opencode run --session ...` 客户端进程仍然是短生命周期的；
 * 对话状态保存在 OpenCode 会话中，由同一 lane 的下一次调用继续复用。
 *
 * 同一 worker 上的调用按 FIFO 串行；不同 worker 相互独立，可由 DSH
 * 并行调度。当 worker 上报的上下文达到 rotateAtTokens 时，下一次派发先让
 * 该 worker 生成紧凑的交接摘要，再开启一个带该摘要的新会话。
 */

// 随包示例的 opencode-go 模型提供 100 万以上 token 的上下文窗口。400k 约为
// 最小窗口的 40%，给较长的工具循环留出充足空间；使用更小上下文模型的部署
// 应下调 rotateAtTokens。
export const DEFAULT_ROTATE_AT_TOKENS = 400_000
export const MAX_HANDOFF_CHARS = 12_000
const MAX_RECENT_TURNS = 4
const MAX_RECENT_PROMPT_CHARS = 900
const MAX_RECENT_OUTPUT_CHARS = 1_400

const count = (value) => {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0
}

/** 归一化每个 worker 的上下文预算。零值或非法值使用默认值。 */
export function normalizeRotateAtTokens(value, fallback = DEFAULT_ROTATE_AT_TOKENS) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback
  return Math.max(1, Math.floor(numeric))
}

/** 归一化可选的按模型预算。非法条目回退到全局预算。 */
export function normalizeRotateAtTokensByModel(value) {
  const normalized = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized
  for (const [id, raw] of Object.entries(value)) {
    if (!id.trim()) continue
    const numeric = Number(raw)
    if (Number.isFinite(numeric) && numeric > 0) normalized[id] = Math.max(1, Math.floor(numeric))
  }
  return normalized
}

/** 主模型提供的稳定、紧凑的 lane 名称。 */
export function normalizeLane(value) {
  if (typeof value !== 'string') return 'general'
  const cleaned = value.trim().toLowerCase()
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64)
  return cleaned || 'general'
}

function errorText(error) {
  if (!error) return 'OpenCode CLI error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message) return error.message
  try { return JSON.stringify(error) } catch { return String(error) }
}

/**
 * 将 OpenCode 的 step-finish 用量换算为近似上下文大小。
 * `input` 是非缓存输入；再加上 cache.read/write 以及本步生成的
 * output/reasoning，使预算估算偏保守。
 */
export function contextUsageFromTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null
  const input = count(tokens.input)
  const output = count(tokens.output)
  const reasoning = count(tokens.reasoning)
  const cacheRead = count(tokens.cache?.read)
  const cacheWrite = count(tokens.cache?.write)
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    contextTokens: input + cacheRead + cacheWrite + output + reasoning,
  }
}

/** 所有已计量 step_finish 事件的累计 token 组成，默认全零。 */
export function createUsageTotals() {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    steps: 0,
  }
}

/**
 * 将一次或一组用量累加到目标累计值中。五个类别互不重叠（input 不含缓存），
 * total 始终由五类之和重新计算。缺少 steps 的单步用量按 1 步计。
 */
export function accumulateUsageTotals(target, usage) {
  if (!target || !usage || typeof usage !== 'object') return target
  target.input += count(usage.input)
  target.output += count(usage.output)
  target.reasoning += count(usage.reasoning)
  target.cacheRead += count(usage.cacheRead)
  target.cacheWrite += count(usage.cacheWrite)
  const numericSteps = Number(usage.steps)
  target.steps += Number.isFinite(numericSteps) && numericSteps > 0
    ? Math.floor(numericSteps)
    : 1
  target.total = target.input + target.output + target.reasoning + target.cacheRead + target.cacheWrite
  return target
}

/**
 * 解析 `opencode run --format json` 输出的 NDJSON。
 * 只有 assistant 文本会交给主模型；reasoning、工具事件与原始 JSON 永不进入
 * 主对话。末尾被截断的不完整行会被忽略，使前面的文本、会话与用量事件
 * 仍然可用。
 */
export function parseOpenCodeEvents(stdout) {
  const texts = []
  const errors = []
  const toolStates = new Map()
  let sessionId
  let usage = null
  const usageTotals = createUsageTotals()
  let sawJson = false
  let stepsStarted = 0
  let stepsFinished = 0
  let textEvents = 0
  let textChars = 0
  let reasoningEvents = 0
  let toolCallEvents = 0
  let lastEventAt = null
  let lastEventType = null
  let eventIndex = 0
  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') continue
    sawJson = true
    eventIndex += 1
    lastEventType = event.type
    const timestamp = Number(event.timestamp)
    if (Number.isFinite(timestamp) && timestamp > 0) lastEventAt = Math.max(lastEventAt ?? 0, timestamp)
    const eventSession = typeof event.sessionID === 'string' && event.sessionID
      ? event.sessionID
      : (typeof event.part?.sessionID === 'string' && event.part.sessionID ? event.part.sessionID : undefined)
    if (eventSession) sessionId = eventSession
    if (event.type === 'text' && typeof event.part?.text === 'string') {
      textEvents += 1
      textChars += event.part.text.length
      texts.push(event.part.text)
    } else if (event.type === 'reasoning') {
      reasoningEvents += 1
    } else if (event.type === 'step_start') {
      stepsStarted += 1
    } else if (event.type === 'step_finish') {
      stepsFinished += 1
      const measured = contextUsageFromTokens(event.part?.tokens)
      if (measured) {
        usage = measured
        accumulateUsageTotals(usageTotals, measured)
      }
    } else if (event.type === 'tool_use' || event.type === 'tool') {
      toolCallEvents += 1
      const part = event.part && typeof event.part === 'object' ? event.part : {}
      const state = part.state && typeof part.state === 'object' ? part.state : {}
      const callId = part.callID ?? part.callId ?? part.id ?? `event:${eventIndex}`
      const key = String(callId)
      const current = toolStates.get(key) ?? { name: 'unknown', status: undefined }
      const toolName = part.tool ?? part.name ?? part.toolName
      if (typeof toolName === 'string' && toolName) current.name = toolName
      const status = state.status ?? part.status
      if (typeof status === 'string' && status) current.status = status
      toolStates.set(key, current)
    } else if (event.type === 'error') {
      errors.push(errorText(event.error))
    }
  }
  const byTool = new Map()
  for (const call of toolStates.values()) {
    const stats = byTool.get(call.name) ?? { name: call.name, count: 0, completed: 0, failed: 0 }
    stats.count += 1
    if (call.status === 'completed' || call.status === 'success') stats.completed += 1
    else if (call.status === 'error' || call.status === 'failed') stats.failed += 1
    byTool.set(call.name, stats)
  }
  return {
    sawJson,
    sessionId,
    usage,
    usageTotals,
    errors,
    text: texts.join('\n').trim(),
    activity: {
      stepsStarted,
      stepsFinished,
      textEvents,
      textChars,
      reasoningEvents,
      toolCallEvents,
      toolCallCount: toolStates.size,
      tools: [...byTool.values()],
      lastEventAt,
      lastEventType,
    },
  }
}

/** 发送给即将退休的 worker 的提示词，让它自行撰写精简的继任备忘录。 */
export function buildHandoffPrompt(lane) {
  return [
    '[DSH automatic worker rotation]',
    `Your context budget for workstream "${lane}" has been reached. Write a compact handoff memo for your successor, who will continue this same workstream. The successor will see only this memo and the next task; it will not inherit your full transcript.`,
    'Return only the memo in plain text. Include: user goals and preferences; confirmed facts and important findings; files read or changed and why; commands/tests run with their key results; unresolved issues, risks, and next steps; identifiers, paths, or reusable fragments needed to continue. Preserve critical details, omit greetings, filler, and tool logs, and do not invent anything.',
    'Your reply is used only as internal worker context and will not be shown to the user.',
  ].join('\n')
}

/** 用前任的精简备忘录为新 OpenCode 会话写入初始上下文。 */
export function buildWorkerPrompt(prompt, handoff) {
  const summary = typeof handoff === 'string' ? handoff.trim() : ''
  if (!summary) return prompt
  return [
    '[Handoff from your predecessor in this workstream]',
    summary,
    '[End of handoff. You are the successor worker born from an earlier session that reached its context budget. Treat the memo as your working memory, verify anything uncertain against the workspace, and continue the workstream with the current task below.]',
    '',
    'Current task:',
    prompt,
  ].join('\n')
}

const excerpt = (value, maxChars) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, maxChars)

function retiredError() {
  const error = new Error('OpenCode worker is no longer active.')
  error.code = 'OPENCODE_WORKER_RETIRED'
  return error
}

async function waitForTurn(previous, signal, retireSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
  if (retireSignal?.aborted) throw retireSignal.reason ?? retiredError()
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? new Error('Aborted'))
    }
    const onRetire = () => {
      cleanup()
      reject(retireSignal.reason ?? retiredError())
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      retireSignal?.removeEventListener('abort', onRetire)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    retireSignal?.addEventListener('abort', onRetire, { once: true })
    previous.then(() => {
      cleanup()
      if (retireSignal?.aborted) {
        reject(retireSignal.reason ?? retiredError())
        return
      }
      resolve()
    }, error => {
      cleanup()
      reject(error)
    })
  })
}

function retireWorker(worker) {
  if (!worker || worker.retired) return
  worker.retired = true
  const controller = worker.retireController
  if (controller && !controller.signal.aborted) controller.abort(retiredError())
}

export class WorkerPool {
  constructor({ rotateAtTokens = DEFAULT_ROTATE_AT_TOKENS, rotateAtTokensByModel = {} } = {}) {
    this.rotateAtTokens = normalizeRotateAtTokens(rotateAtTokens)
    this.rotateAtTokensByModel = normalizeRotateAtTokensByModel(rotateAtTokensByModel)
    this.agents = new Map()
  }

  thresholdFor(model) {
    return this.rotateAtTokensByModel[model] ?? this.rotateAtTokens
  }

  workerFor(agent, { lane, cwd, model }) {
    let group = this.agents.get(agent)
    if (!group) {
      group = new Map()
      this.agents.set(agent, group)
    }
    const key = JSON.stringify([lane, cwd, model ?? null])
    let worker = group.get(key)
    if (!worker) {
      worker = {
        agent,
        key,
        lane,
        cwd,
        model: model ?? null,
        rotateAtTokens: this.thresholdFor(model),
        generation: 1,
        sessionId: null,
        contextTokens: 0,
        turns: 0,
        rotationPending: false,
        handoff: null,
        recent: [],
        retired: false,
        retireController: new AbortController(),
        tail: Promise.resolve(),
      }
      group.set(key, worker)
    }
    return worker
  }

  observeUsage(worker, usage) {
    if (!usage || !Number.isFinite(usage.contextTokens)) return
    worker.contextTokens = Math.max(0, usage.contextTokens)
    if (worker.contextTokens >= worker.rotateAtTokens) worker.rotationPending = true
  }

  noteTurn(worker, { prompt, output, usage }) {
    this.observeUsage(worker, usage)
    worker.turns += 1
    worker.recent.push({
      prompt: excerpt(prompt, MAX_RECENT_PROMPT_CHARS),
      output: excerpt(output, MAX_RECENT_OUTPUT_CHARS),
    })
    if (worker.recent.length > MAX_RECENT_TURNS) worker.recent.splice(0, worker.recent.length - MAX_RECENT_TURNS)
  }

  requestRotation(worker) {
    if (worker.sessionId) worker.rotationPending = true
  }

  needsRotation(worker) {
    return Boolean(worker.sessionId && (worker.rotationPending || worker.contextTokens >= worker.rotateAtTokens))
  }

/** 当即将退休的模型无法撰写备忘录时使用的确定性机械兜底。 */
  fallbackHandoff(worker) {
    const lines = [
      '[Mechanical handoff fallback]',
      `Workstream "${worker.lane}" reached its context budget after ${worker.turns} recorded turn(s). The model-written handoff was unavailable; continue as its successor using this bounded record.`,
    ]
    if (worker.recent.length === 0) {
      lines.push('No recent turn excerpts were retained. Inspect the workspace and re-establish needed facts before continuing.')
    } else {
      lines.push('Recent tasks and results (abridged; verify facts in the workspace before relying on them):')
      for (const turn of worker.recent) {
        lines.push(`- Earlier task: ${turn.prompt}`)
        lines.push(`  Earlier result: ${turn.output || '(no final text recorded)'}`)
      }
    }
    lines.push('Do not repeat completed work without verification; re-read files as needed.')
    return lines.join('\n').slice(0, MAX_HANDOFF_CHARS)
  }

  finishRotation(worker, summary) {
    worker.generation += 1
    worker.sessionId = null
    worker.contextTokens = 0
    worker.turns = 0
    worker.rotationPending = false
    worker.handoff = String(summary ?? '').trim().slice(0, MAX_HANDOFF_CHARS)
    worker.recent = []
  }

  /** 每个 worker 内部 FIFO。被取消的排队者释放轮次后不会启动 fn。 */
  async withTurn(worker, signal, fn) {
    if (worker.retired) throw retiredError()
    const previous = worker.tail
    let release
    const gate = new Promise((resolve) => { release = resolve })
    // 前一轮若意外 rejected，也不能毒化后续 FIFO。
    worker.tail = previous.catch(() => {}).then(() => gate)
    try {
      await waitForTurn(previous, signal, worker.retireController?.signal)
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
      if (worker.retired) throw retiredError()
      return await fn()
    } finally {
      release()
    }
  }

  retireAgent(agent) {
    const group = this.agents.get(agent)
    if (!group) return
    for (const worker of group.values()) retireWorker(worker)
    this.agents.delete(agent)
  }

  dispose() {
    for (const group of this.agents.values()) {
      for (const worker of group.values()) retireWorker(worker)
    }
    this.agents.clear()
  }
}
