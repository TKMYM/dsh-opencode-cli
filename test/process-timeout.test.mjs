import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startCli } from '../cli.js'
import { parseOpenCodeEvents } from '../workers.js'

const fakeCli = fileURLToPath(new URL('./fixtures/fake-opencode.mjs', import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function createRealSubprocess() {
  const children = new Map()
  const pids = []
  return {
    children,
    pids,
    async resolveExecutable(command) {
      if (command === 'missing-cli') {
        const error = new Error('ENOENT: fake executable does not exist')
        error.code = 'ENOENT'
        throw error
      }
      return command
    },
    spawn(spec) {
      const mode = spec.argv[0]
      const child = spawn(process.execPath, [fakeCli, mode, ...spec.argv.slice(1)], {
        cwd: spec.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const stdoutLimit = spec.stdio.stdout.maxBytes
      const stderrLimit = spec.stdio.stderr.maxBytes
      let stdout = ''
      let stderr = ''
      let stdoutLossy = false
      let stderrLossy = false
      let settled = false
      let resolveDone
      const done = new Promise(resolve => { resolveDone = resolve })
      const collect = (current, chunk, limit) => {
        let next = current + chunk.toString('utf8')
        let lossy = false
        if (Buffer.byteLength(next) > limit) {
          next = next.slice(-limit)
          lossy = true
        }
        return [next, lossy]
      }
      child.stdout.on('data', chunk => {
        const [next, lossy] = collect(stdout, chunk, stdoutLimit)
        stdout = next
        stdoutLossy ||= lossy
      })
      child.stderr.on('data', chunk => {
        const [next, lossy] = collect(stderr, chunk, stderrLimit)
        stderr = next
        stderrLossy ||= lossy
      })
      const onAbort = () => {
        if (!settled) child.kill()
      }
      if (spec.signal?.aborted) onAbort()
      else spec.signal?.addEventListener('abort', onAbort, { once: true })
      child.once('close', (exitCode, signal) => {
        settled = true
        spec.signal?.removeEventListener('abort', onAbort)
        children.delete(child.pid)
        resolveDone({ exitCode, signal })
      })
      children.set(child.pid, child)
      pids.push(child.pid)
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: stdoutLossy }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: stderrLossy }) },
        },
      }
    },
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitDead(pid, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await delay(15)
  }
  return !isAlive(pid)
}

async function start(subprocess, command, options = {}) {
  const controller = new AbortController()
  const handle = startCli({ subprocess }, {
    command,
    prompt: 'fixture task',
    cwd: process.cwd(),
    maxOutputBytes: 16000,
    signal: controller.signal,
    ...options,
  })
  return { handle, controller }
}

// 1. A real child that never emits text is killed at the finite deadline and leaves no process behind.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'hang', { timeoutMs: 120 })
  const raw = await handle.result
  assert.equal(raw.timedOut, true)
  assert.equal(raw.started, true)
  assert.ok(raw.elapsedMs >= 100)
  assert.ok(raw.cliElapsedMs >= 90)
  assert.ok(raw.stdout.includes('"step_start"'))
  assert.equal(subprocess.children.size, 0, 'child is reaped before the timeout result settles')
  assert.equal(await waitDead(subprocess.pids[0]), true, 'timed-out child pid is gone')
}

// 2. Real stdout/stderr accumulated before termination stay available for the host diagnostic.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'partial-hang', { timeoutMs: 140 })
  const raw = await handle.result
  assert.equal(raw.timedOut, true)
  assert.equal(raw.started, true)
  const parsed = parseOpenCodeEvents(raw.stdout)
  assert.equal(parsed.text, 'PARTIAL_REAL_PROCESS_TEXT')
  assert.equal(parsed.activity.stepsStarted, 1)
  assert.equal(parsed.activity.stepsFinished, 1)
  assert.equal(parsed.activity.textEvents, 1)
  assert.equal(parsed.activity.reasoningEvents, 1)
  assert.equal(parsed.activity.toolCallCount, 3)
  assert.equal(parsed.activity.tools.find(tool => tool.name === 'websearch').completed, 1)
  assert.equal(parsed.activity.tools.find(tool => tool.name === 'webfetch').completed, 1)
  assert.ok(raw.stderr.includes('fake stderr tail before timeout'))
  assert.equal(parsed.text.includes('PRIVATE_REASONING_MUST_STAY_HIDDEN'), false, 'parser only surfaces assistant text')
  assert.equal(await waitDead(subprocess.pids[0]), true)
}

// 3. Normal exit 0 without text is reported as such, not as a timeout.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'empty', { timeoutMs: 1000 })
  const raw = await handle.result
  assert.equal(raw.timedOut, false)
  assert.equal(raw.started, true)
  assert.equal(raw.exitCode, 0)
  assert.equal(raw.signal, null)
  assert.equal(parseOpenCodeEvents(raw.stdout).text, '')
}

// 4. Real nonzero exit and signal death preserve exit/signal and stderr facts.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'exit7', { timeoutMs: 1000 })
  const raw = await handle.result
  assert.equal(raw.timedOut, false)
  assert.equal(raw.exitCode, 7)
  assert.equal(raw.signal, null)
  assert.ok(raw.stderr.includes('fake stderr fatal tail'))
  assert.equal(parseOpenCodeEvents(raw.stdout).text, 'UNFINISHED_TEXT_BEFORE_EXIT')
}
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'signal', { timeoutMs: 1000 })
  const raw = await handle.result
  assert.equal(raw.timedOut, false)
  assert.ok(raw.started)
  // Windows reports a generic nonzero exit code (or null) after hard
  // self-termination; POSIX reports signal=SIGKILL. Either way it is not success.
  assert.ok(raw.exitCode === null || raw.exitCode !== 0)
  assert.ok(raw.signal === null || typeof raw.signal === 'string')
  assert.notEqual(raw.exitCode, 0)
  assert.ok(raw.stderr.includes('fake stderr before signal'))
  assert.equal(await waitDead(subprocess.pids[0]), true)
}

// 5. Normal success keeps the complete assistant text and exit facts.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'success', { timeoutMs: 1000 })
  const raw = await handle.result
  assert.equal(raw.timedOut, false)
  assert.equal(raw.exitCode, 0)
  assert.equal(raw.signal, null)
  assert.equal(parseOpenCodeEvents(raw.stdout).text, 'FAKE_PROCESS_SUCCESS')
}

// 6. Omitted/zero timeout installs no plugin timer; caller cancellation still terminates promptly.
for (const timeoutMs of [undefined, 0]) {
  const subprocess = createRealSubprocess()
  const { handle, controller } = await start(subprocess, 'hang', timeoutMs === undefined ? {} : { timeoutMs })
  let settled = false
  handle.result.then(() => { settled = true }, () => { settled = true })
  await delay(90)
  assert.equal(settled, false, `timeoutMs=${String(timeoutMs)} must not time out by itself`)
  assert.equal(subprocess.children.size, 1)
  controller.abort(new Error('test caller cancelled'))
  const raw = await handle.result
  assert.equal(raw.timedOut, false)
  assert.equal(raw.started, true)
  assert.ok(raw.elapsedMs >= 70)
  assert.notEqual(raw.exitCode, 0, 'the fake CLI was terminated by caller abort, not a plugin timeout')
  assert.ok(raw.elapsedMs < 900, 'caller abort terminates promptly without waiting for any implicit timer')
  assert.equal(await waitDead(subprocess.pids[0]), true)
}

// 7. Missing executable rejects with structured pre-spawn metadata and no child.
{
  const subprocess = createRealSubprocess()
  const { handle } = await start(subprocess, 'missing-cli', { timeoutMs: 200 })
  await assert.rejects(handle.result, error => {
    assert.match(error.message, /无法启动 OpenCode CLI/)
    assert.match(error.message, /missing-cli/)
    assert.equal(error.started, false)
    assert.equal(error.timedOut, false)
    assert.equal(typeof error.elapsedMs, 'number')
    return true
  })
  assert.equal(subprocess.pids.length, 0)
}

console.log('process tests passed: real child timeout/partial/empty/exit/signal/success/unlimited/cancel/missing-executable cleanup')
