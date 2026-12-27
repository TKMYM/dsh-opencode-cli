// Deterministic local CLI fixture for timeout/exit tests. It never uses the network.
const mode = process.argv[2]
const sessionID = 'ses_fake_process'
const emit = (type, part) => {
  process.stdout.write(`${JSON.stringify({ type, timestamp: Date.now(), sessionID, part })}\n`)
}
const hang = () => {
  setInterval(() => {}, 1000)
}

emit('step_start', { type: 'step-start' })
if (mode === 'hang') {
  hang()
} else if (mode === 'partial-hang') {
  emit('reasoning', { type: 'reasoning', text: 'PRIVATE_REASONING_MUST_STAY_HIDDEN' })
  emit('tool_use', { type: 'tool', tool: 'websearch', callID: 'ws-1', state: { status: 'completed' } })
  emit('tool_use', { type: 'tool', tool: 'webfetch', callID: 'wf-1', state: { status: 'completed' } })
  emit('tool_use', { type: 'tool', tool: 'webfetch', callID: 'wf-2', state: { status: 'running' } })
  emit('step_finish', { type: 'finish', tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 40, write: 0 } } })
  emit('text', { type: 'text', text: 'PARTIAL_REAL_PROCESS_TEXT' })
  process.stderr.write('fake stderr warning\nfake stderr tail before timeout\n')
  hang()
} else if (mode === 'empty') {
  emit('step_finish', { type: 'finish', tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })
} else if (mode === 'exit7') {
  emit('text', { type: 'text', text: 'UNFINISHED_TEXT_BEFORE_EXIT' })
  process.stderr.write('fake stderr fatal tail\n')
  process.exitCode = 7
} else if (mode === 'signal') {
  process.stderr.write('fake stderr before signal\n')
  process.kill(process.pid, 'SIGKILL')
} else if (mode === 'success') {
  emit('text', { type: 'text', text: 'FAKE_PROCESS_SUCCESS' })
  emit('step_finish', { type: 'finish', tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } })
} else {
  process.stderr.write(`unknown fake CLI mode: ${String(mode)}\n`)
  process.exitCode = 2
}
