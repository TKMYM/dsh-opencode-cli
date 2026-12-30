/**
 * 运行本插件使用的 OpenCode CLI 进程。
 *
 * 模型调用的超时策略：
 *   - timeoutMs <= 0（默认）时不安装任何计时器。CLI 会一直运行，
 *     直到自然退出或调用方中止 exec.signal。
 *   - 正数 timeoutMs 是调用方或配置的显式选择。Node 定时器无法表示
 *     超过 MAX_TIMER_MS 的时长，因此更大的正数会按该技术上限截断
 *     （约 24.8 天），绝不会截成 600 秒。
 */

export const MAX_TIMER_MS = 2_147_483_647
export const PROGRESS_POLL_MS = 100

/** 归一化调用方或配置传入的超时。0 表示不限时。 */
export function normalizeTimeoutMs(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  if (numeric <= 0) return 0
  return Math.min(Math.floor(numeric), MAX_TIMER_MS)
}

/**
 * 不经过 shell 构建 CLI 参数向量，因此 prompt 只作为数据传递。
 * worker 调用始终请求 NDJSON，使插件能读取真实的 OpenCode 会话 ID 与
 * token 用量，而不向主模型暴露原始事件。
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

/** 模型调用与短时工具探测共用的捕获式子进程原语。 */
function startCaptured(ctx, { command, buildArgs, cwd, timeoutMs, maxOutputBytes, signal = new AbortController().signal, onStdout }) {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })

  const startedAt = Date.now()
  let timedOut = false
  let timer
  let progressTimer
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
      if (typeof onStdout === 'function' && child && child.collected && child.collected.stdout
        && typeof child.collected.stdout.readFrom === 'function') {
        let lastText = ''
        let reading = false
        progressTimer = setInterval(() => {
          if (reading) return
          reading = true
          try {
            const snapshot = child.collected.stdout.readFrom(0)
            const text = typeof snapshot?.text === 'string' ? snapshot.text : ''
            if (text && text !== lastText) {
              lastText = text
              try { onStdout(text, { lossy: Boolean(snapshot?.lossy) }) } catch (_) { /* progress callback failures must not break the CLI */ }
            }
          } catch (_) {
            // 流式读取在进程退出瞬间可能失败；最终结果仍会在 done 后读取。
          } finally {
            reading = false
          }
        }, PROGRESS_POLL_MS)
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
      // 即使解析可执行文件、启动进程或等待结果时抛错（包括子进程尚未创建
      // 计时器就触发），也要保留结构化的运行事实。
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
      if (progressTimer !== undefined) clearInterval(progressTimer)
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

/** 启动一个 `opencode run` 客户端进程；`session` 用于续接已有 worker。 */
export function startCli(ctx, {
  command, prompt, cwd, model, timeoutMs, maxOutputBytes, signal,
  session, newSession = false, title, onStdout,
}) {
  const workingDirectory = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd()
  const captured = startCaptured(ctx, {
    command,
    buildArgs: executable => buildCliArgv(executable, prompt, model, { session, newSession, title }),
    cwd: workingDirectory,
    timeoutMs,
    maxOutputBytes,
    signal,
    onStdout,
  })
  return {
    result: captured.result.then(value => ({ ...value, cwd: workingDirectory })),
    dispose: captured.dispose,
  }
}

/**
 * 运行 `--version` 或 `models` 等短时有界工具命令，用于诊断或模型发现。
 * 该函数从不用于发送模型 prompt。
 */
export async function runUtility(ctx, { command, args, timeoutMs = 8000, maxOutputBytes = 32000, signal }) {
  const captured = startCaptured(ctx, {
    command,
    buildArgs: executable => [executable, ...args],
    // DSH 的子进程规格即使执行只读短探测也要求提供具体工作目录。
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
