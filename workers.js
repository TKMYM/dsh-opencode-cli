/**
 * Persistent OpenCode worker lanes for one Agent.
 *
 * A "worker" is a logical OpenCode session held by OpenCode's background
 * service, keyed by lane + cwd + model. Each `opencode run --session ...`
 * client process is still short-lived; conversation state lives in the
 * OpenCode session and is reused by the next call on the same lane.
 *
 * Calls on one worker are serialized. Different workers run independently and
 * can be scheduled in parallel by DSH. When a worker's reported context reaches
 * rotateAtTokens, the next dispatch first asks that worker for a compact
 * handoff, then opens a fresh session seeded with that handoff.
 */

// The bundled opencode-go models expose 1M+ token context windows. 400k uses
// about 40% of the smallest window and leaves ample room for a long tool loop;
// deployments using smaller-context models should lower rotateAtTokens.
export const DEFAULT_ROTATE_AT_TOKENS = 400_000
export const MAX_HANDOFF_CHARS = 12_000
const MAX_RECENT_TURNS = 4
const MAX_RECENT_PROMPT_CHARS = 900
const MAX_RECENT_OUTPUT_CHARS = 1_400

const count = (value) => {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0
}

/** Normalize the per-worker context budget. Zero/invalid values use the default. */
export function normalizeRotateAtTokens(value, fallback = DEFAULT_ROTATE_AT_TOKENS) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback
  return Math.max(1, Math.floor(numeric))
}

/** Normalize optional per-model budgets. Invalid entries fall back to the global budget. */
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

/** Stable, compact lane name supplied by the main model. */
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
 * Convert OpenCode's step-finish usage into an approximate context size.
 * `input` is uncached input; cache.read/write and this step's generated
 * output/reasoning are added so the budget is conservative.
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

/**
 * Parse the NDJSON emitted by `opencode run --format json`.
 * Only assistant text is surfaced to the main model; reasoning/tool events and
 * raw JSON never enter the main conversation. A partially truncated trailing
 * line is ignored, so earlier text/session/usage events remain usable.
 */
export function parseOpenCodeEvents(stdout) {
  const texts = []
  const errors = []
  const toolStates = new Map()
  let sessionId
  let usage = null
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
      if (measured) usage = measured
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

/** Prompt sent to the retiring worker to write its own compact successor memo. */
export function buildHandoffPrompt(lane) {
  return [
    '[DSH automatic worker rotation]',
    `Your context budget for workstream "${lane}" has been reached. Write a compact handoff memo for your successor, who will continue this same workstream. The successor will see only this memo and the next task; it will not inherit your full transcript.`,
    'Return only the memo in plain text. Include: user goals and preferences; confirmed facts and important findings; files read or changed and why; commands/tests run with their key results; unresolved issues, risks, and next steps; identifiers, paths, or reusable fragments needed to continue. Preserve critical details, omit greetings, filler, and tool logs, and do not invent anything.',
    'Your reply is used only as internal worker context and will not be shown to the user.',
  ].join('\n')
}

/** Seed a fresh OpenCode session with its predecessor's compact memo. */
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

async function waitForTurn(previous, signal) {
  if (!signal) return previous
  if (signal.aborted) throw signal.reason ?? new Error('Aborted')
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? new Error('Aborted'))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    previous.then(() => {
      cleanup()
      resolve()
    }, error => {
      cleanup()
      reject(error)
    })
  })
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

  /** Deterministic fallback when the retiring model cannot author a memo. */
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

  /** FIFO per worker. Aborted waiters release their turn slot and never start fn. */
  async withTurn(worker, signal, fn) {
    if (worker.retired) throw retiredError()
    const previous = worker.tail
    let release
    const gate = new Promise((resolve) => { release = resolve })
    worker.tail = previous.then(() => gate)
    try {
      await waitForTurn(previous, signal)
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
    for (const worker of group.values()) worker.retired = true
    this.agents.delete(agent)
  }

  dispose() {
    for (const group of this.agents.values()) {
      for (const worker of group.values()) worker.retired = true
    }
    this.agents.clear()
  }
}
