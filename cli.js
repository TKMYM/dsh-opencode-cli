/**
 * Run OpenCode CLI processes for the plugin.
 *
 * Timeout policy for model calls:
 *   - timeoutMs <= 0 (the default) installs NO timer. The CLI keeps running
 *     until it exits or the caller aborts exec.signal.
 *   - a positive timeoutMs is an explicit caller/config choice. Node timers
 *     cannot represent more than MAX_TIMER_MS, so larger positive values are
 *     clamped to that technical limit (about 24.8 days), never to 600 s.
 */

export const MAX_TIMER_MS = 2_147_483_647

/** Normalize a caller/config timeout. Zero means unlimited. */
export function normalizeTimeoutMs(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  if (numeric <= 0) return 0
  return Math.min(Math.floor(numeric), MAX_TIMER_MS)
}

/**
 * Build the CLI argument vector without a shell, so prompts are data.
 * Worker calls always request NDJSON so the plugin can read the real OpenCode
 * session id and token usage without exposing raw events to the main model.
 */
export function buildCliArgv(executable, prompt, model, { session, newSession = false, title } = {}) {
  const argv = [executable, 'run', '--format', 'json']
  if (model) argv.push('--model', model)
  if (session) argv.push('--session', session)
  if (newSession) {
    if (title) argv.push('--title', title)
    argv.push('--archived')
  }
  argv.push(prompt)
  return argv
}

function cliErrorMessage(command, error) {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `无法启动 OpenCode CLI（command=${JSON.stringify(command)}）：${detail}。`
    + '请确认已安装 OpenCode、`opencode` 位于 DSH Host 的 PATH 中（或把插件配置 command 设为绝对路径），并在该机器上完成 OpenCode 的模型登录/配置。',
    { cause: error },
  )
}

/** Shared captured-process primitive for model runs and short utility probes. */
function startCaptured(ctx, { command, buildArgs, cwd, timeoutMs, maxOutputBytes, signal = new AbortController().signal }) {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })

  const startedAt = Date.now()
  let timedOut = false
  let timer
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`OpenCode CLI timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  }

  let child
  let started = false
  let childStartedAt
  const readCollected = () => {
    const read = (stream) => {
      try { return child?.collected?.[stream]?.readFrom(0) } catch { return undefined }
    }
    const stdout = read('stdout')
    const stderr = read('stderr')
    const stdoutText = stdout?.text ?? ''
    const stderrText = stderr?.text ?? ''
    return {
      stdout: stdoutText,
      stderr: stderrText,
      output: [stdoutText, stderrText].filter(Boolean).join('\n[stderr]\n'),
      truncated: Boolean(stdout?.lossy || stderr?.lossy),
    }
  }
  const result = (async () => {
    let finishedAt
    try {
      let executable
      try {
        executable = await ctx.subprocess.resolveExecutable(command, undefined, controller.signal)
      } catch (error) {
        if (signal.aborted || timedOut) throw error
        throw cliErrorMessage(command, error)
      }
      let argv
      try {
        argv = buildArgs(executable)
        child = ctx.subprocess.spawn({
          argv,
          ...(cwd === undefined ? {} : { cwd }),
          stdio: { stdin: 'ignore', stdout: { maxBytes: maxOutputBytes }, stderr: { maxBytes: maxOutputBytes } },
          graceMs: 1000,
          signal: controller.signal,
        })
        started = true
        childStartedAt = Date.now()
      } catch (error) {
        throw cliErrorMessage(command, error)
      }
      const outcome = await child.done
      const collected = readCollected()
      finishedAt = Date.now()
      return {
        ...collected,
        exitCode: outcome.exitCode ?? null,
        signal: outcome.signal ?? null,
        timedOut,
        started: true,
        startedAt,
        childStartedAt,
        finishedAt,
        elapsedMs: finishedAt - startedAt,
        cliElapsedMs: finishedAt - childStartedAt,
      }
    } catch (error) {
      // Preserve structured run facts even when resolution, spawning or
      // waiting rejects (including a timer firing before the child exists).
      finishedAt = Date.now()
      const wrapped = error instanceof Error ? error : new Error(String(error))
      const detail = error && typeof error === 'object' ? error : {}
      Object.assign(wrapped, {
        ...readCollected(),
        ...(typeof detail.exitCode === 'number' ? { exitCode: detail.exitCode } : {}),
        ...(typeof detail.signal === 'string' && detail.signal ? { signal: detail.signal } : {}),
        ...(detail.timedOut === true ? { timedOut: true } : {}),
        started,
        startedAt,
        ...(childStartedAt === undefined ? {} : { childStartedAt }),
        finishedAt,
        elapsedMs: finishedAt - startedAt,
        ...(childStartedAt === undefined ? {} : { cliElapsedMs: finishedAt - childStartedAt }),
        timedOut,
      })
      throw wrapped
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  })()

  return {
    result,
    async dispose() {
      if (!controller.signal.aborted) controller.abort(new Error('OpenCode run disposed'))
      if (child) await child.done.catch(() => {})
      await result.catch(() => {})
    },
  }
}

/** Start one `opencode run` client process; `session` continues an existing worker. */
export function startCli(ctx, {
  command, prompt, cwd, model, timeoutMs, maxOutputBytes, signal,
  session, newSession = false, title,
}) {
  const workingDirectory = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd()
  const captured = startCaptured(ctx, {
    command,
    buildArgs: executable => buildCliArgv(executable, prompt, model, { session, newSession, title }),
    cwd: workingDirectory,
    timeoutMs,
    maxOutputBytes,
    signal,
  })
  return {
    result: captured.result.then(value => ({ ...value, cwd: workingDirectory })),
    dispose: captured.dispose,
  }
}

/**
 * Run a short bounded utility command such as `--version` or `models` for
 * diagnostics/discovery. This is never used for model prompts.
 */
export async function runUtility(ctx, { command, args, timeoutMs = 8000, maxOutputBytes = 32000, signal }) {
  const captured = startCaptured(ctx, {
    command,
    buildArgs: executable => [executable, ...args],
    // DSH's subprocess spec requires a concrete working directory even for
    // short read-only utility probes.
    cwd: process.cwd(),
    timeoutMs: normalizeTimeoutMs(timeoutMs, 8000),
    maxOutputBytes,
    signal,
  })
  try {
    return await captured.result
  } finally {
    await captured.dispose()
  }
}
