import type { EngineInterface, Register, Timer } from 'claude-code'

const pane = 'agent-bridge-debate'
const names = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
const colors = { claude: '#df926a', codex: '#68bba3', antigravity: '#91a6f5' }
const accent = '#61b5c1'
const warning = '#e38a66'
const phases = ['Independent', 'Critique', 'Rebuttal']
const inherit = '@bridge-default'
type Runtime = keyof typeof names
type Model = {
  value: string; displayName: string; resolvedModel?: string | null; defaultEffort?: string | null
  supportsEffort?: boolean | null; supportedEffortLevels?: string[] | null
}
type Choice = { model?: string; effort?: string; display?: string }
type Editor = Choice & { runtime: Runtime; models: Model[]; loading: boolean; error?: string }
type Summary = { debateId: string; topic: string; status: string; totalRuns: number; completedRuns: number }
type Turn = {
  round: number; role: string; runtime: Runtime; model: string; effort: string; status: string
  runId: string; answer: string | null; activity: string | null; errorCode: string | null
  steeringOpen?: boolean; lastSteering?: string
}
type Detail = Summary & { rounds: number; turns: Turn[]; errorCode: string | null }
const live = (status: string) => ['running', 'needs_input', 'stopping'].includes(status)
const clean = (value: string) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
const line = (s: string) => clean(s).replace(/\s+/g, ' ').trim()
const short = (s: string, width: number) => s.length > width ? s.slice(0, width - 1) + '…' : s
const statusName = (s: string) => s === 'succeeded' ? 'Complete' : s === 'needs_input' ? 'Waiting for input' :
  s.charAt(0).toUpperCase() + s.slice(1)
const effortLevels = (m?: Model) => m?.supportsEffort === false ? [] :
  [...new Set(m?.supportedEffortLevels ?? [])].filter(v => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v))

async function call<T>($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<T> {
  const reply = await $.mcp.call('agent-bridge', tool, args)
  const last = reply.content.at(-1)
  const data = reply.structuredContent ?? JSON.parse(last?.type === 'text' ? last.text ?? 'null' : 'null')
  if (reply.isError || !data) throw new Error(data?.message ?? 'Check the agent-bridge connection and version in /mcp.')
  return (data.result ?? data) as T
}

type View = {
  cwd: string; topic: string; key: string; error: string; busy: boolean; generation: number; selected: number
  seats: Runtime[]; rounds: number; recent: Summary[]; current?: Detail; timer?: Timer; submitted: boolean
  sending?: string; steeringError?: string
  choices: Partial<Record<Runtime, Choice>>; editor?: Editor
}

// Load only the runtime being edited. A late response cannot change another
// editor or the saved choices used for a retry.
async function edit($: EngineInterface, state: View, runtime: Runtime, draft = state.choices[runtime]) {
  if (state.submitted || !state.seats.includes(runtime)) return
  const editor: Editor = { runtime, model: draft?.model, effort: draft?.effort, models: [], loading: true }
  state.editor = editor
  $.ui.invalidate('ui.render')
  try {
    const data = await call<{ models: Model[] }>($, 'list_models', { runtime })
    const seen = new Set<string>()
    for (const m of data.models) {
      if (!m.value || m.value === inherit || m.value.length > 150 || seen.has(m.value)) continue
      seen.add(m.value)
      editor.models.push(m)
    }
    if (!editor.models.length) editor.error = 'No models returned. Check the CLI sign-in and refresh.'
  } catch (err) {
    editor.error = line(String(err)).slice(0, 220)
  } finally {
    editor.loading = false
    if (state.editor === editor) $.ui.invalidate('ui.render')
  }
}
function reset(state: View) {
  state.generation++
  state.editor = undefined
  state.timer?.cancel()
  state.busy = false
  state.error = ''
}

async function show($: EngineInterface, state: View, action: 'list' | 'get' | 'start' | 'cancel', id?: string) {
  const { cwd, topic, key, rounds, seats } = state
  reset(state)
  const token = state.generation
  state.busy = action !== 'get' || !state.current
  $.ui.invalidate('ui.render')
  try {
    if (action === 'list') {
      const rows = await call<Summary[]>($, 'list_debates', { cwd, limit: 8 })
      if (token === state.generation) state.recent = rows
    } else {
      const result = action === 'start'
        ? await call<Detail>($, 'start_debate', { cwd, topic, requestKey: key, rounds,
            participants: seats.map(runtime => {
              const { model, effort } = state.choices[runtime] ?? {}
              return { runtime, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
            }) })
        : await call<Detail>($, action === 'cancel' ? 'cancel_debate' : 'get_debate', { debateId: id })
      if (token !== state.generation) return
      state.current = result
      if (live(result.status)) state.timer = $.clock.after(2000, () => {
        if (token === state.generation) void show($, state, 'get', result.debateId)
      })
    }
  } catch (err) {
    if (token === state.generation) state.error = clean(String(err)).slice(0, 240)
  } finally {
    if (token === state.generation) { state.busy = false; $.ui.invalidate('ui.render') }
  }
}

export const register: Register = on => {
  const state: View = { cwd: '', topic: '', key: '', error: '', busy: false, generation: 0, selected: 0,
    seats: ['claude', 'codex'], rounds: 2, recent: [], submitted: false, choices: {} }

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'debate', description: 'Open AgentBridge debates for this project, or preview a new debate.', argumentHint: '[question]', immediate: true })
    return next(e)
  })
  on('ui.close', { id: pane }, (_$, e, next) => {
    reset(state)
    return next(e)
  })
  on('command.run', { command: 'debate' }, async ($, e) => {
    const question = e.args.trim()
    if (question.length > 4000) return { text: 'Use a question of at most 4,000 characters.' }
    reset(state)
    state.current = undefined
    state.selected = 0
    state.recent = []
    state.topic = question
    state.seats = ['claude', 'codex']
    state.choices = {}
    state.rounds = 2
    state.submitted = false
    state.steeringError = undefined
    state.key = crypto.randomUUID()
    state.cwd = await $.session.cwd()
    // Claude Code docks beside the transcript from 110 columns. The small
    // inline block can otherwise hide the reviewer controls below the fold.
    const expand = e.presentation.isFullscreen && e.presentation.columns < 110
    const opened = await $.ui.open({ id: pane, title: 'AgentBridge · Debate', rows: 25,
      ...(expand ? { placement: 'full' as const } : {}) })
    if (!question) await show($, state, 'list')
    $.ui.invalidate('ui.render')
    if (!opened.isPlaced) return { text: 'Debate pane waiting for a display. ' + opened.reason }
    return { text: question ? 'Review the participants and run count in the debate pane before starting.' : 'Opened project debates.' }
  })

  on('ui.render', { component: 'Pane', requestId: pane }, ($, e) => {
    const { cwd, topic, seats, rounds, current, selected, recent, busy, error, submitted } = state
    const { Box, Button, Text, Input, Select } = $.ui.resolve(e)
    const width = Math.max(20, e.props.bodyColumns - 4)
    const narrow = width < 42
    const draw = () => $.ui.invalidate('ui.render')
    const back = () => {
      state.current = undefined
      state.steeringError = undefined
      state.topic = ''
      state.selected = 0
      state.recent = []
      return show($, state, 'list')
    }
    const notice = error ? <Text color={warning}>{error}</Text> : null
    const d = current
    const editor = state.editor
    if (editor) {
      const { runtime, models, model, effort, loading } = editor
      const active = models.find(m => m.value === model)
      const levels = effortLevels(active)
      const missing = !!model && !active
      const staleEffort = !!effort && !levels.includes(effort)
      const defaultLabel = runtime === 'claude' ? 'Bridge default · high' : active?.defaultEffort ? 'Default · ' + line(active.defaultEffort) : 'Runtime default'
      const close = () => { if (state.editor === editor) { state.editor = undefined; draw() } }
      return (
        <Box flexDirection="column" paddingX={1} gap={1}>
          <Box flexDirection="column">
            <Text color={colors[runtime]} bold>{names[runtime]}  /  Model &amp; effort</Text>
            <Text dimColor>{short(line(topic), width)}</Text>
          </Box>
          {loading && <Text>Reading {names[runtime]} models…</Text>}
          {editor.error && <Text color={warning}>{editor.error}</Text>}
          {!loading && !editor.error && <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text bold>Model</Text>
              <Select key="model" value={model ?? inherit}
                options={[{ value: inherit, label: 'Bridge default' },
                  ...(missing ? [{ value: model!, label: 'Unavailable · ' + line(model!) }] : []),
                  ...models.map(m => ({ value: m.value, label: short(line(m.displayName || m.value), width - 6) }))]}
                onSelect={value => {
                  if (editor.model !== value) {
                    editor.model = value === inherit ? undefined : value
                    editor.effort = undefined
                    draw()
                  }
                }} />
              {active && <Text dimColor>{line(active.resolvedModel || active.value)}</Text>}
              {missing && <Text color={warning}>This model is no longer listed. Pick another or use the default.</Text>}
            </Box>
            <Box flexDirection="column">
              <Text bold>Reasoning effort</Text>
              {levels.length > 0 ?
                <Select key={'effort-' + model} value={effort ?? inherit}
                  options={[{ value: inherit, label: defaultLabel },
                    ...(staleEffort ? [{ value: effort!, label: 'Unavailable · ' + line(effort!) }] : []),
                    ...levels.map(value => ({ value, label: value }))]}
                  onSelect={value => {
                    editor.effort = value === inherit ? undefined : value
                    draw()
                  }} /> :
                <Text dimColor>{!active ? 'Select a model to see its effort levels.' :
                  active.supportsEffort === false ? 'This model has no effort control.' : 'No effort levels reported. Using the default.'}</Text>}
              {staleEffort && <Text color={warning}>This effort is no longer listed. Pick another or reset.</Text>}
              {effort === 'persistent' && <Text dimColor>Debates still use the five-minute limit per run.</Text>}
            </Box>
            {seats[0] === runtime && <Text dimColor>These settings also apply to the final recommendation.</Text>}
          </Box>}
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {!loading && !editor.error && !missing && !staleEffort &&
              <Button key="save" variant="primary" label="Save" onPress={() => {
                if (state.editor !== editor || state.submitted) return
                state.choices[runtime] = { model, effort, display: active?.displayName }
                close()
              }} />}
            <Button key="cancel-edit" label="Cancel" onPress={close} />
            {!loading && <Button key="refresh-models" plain label="Refresh" onPress={() => edit($, state, runtime, editor)} />}
            {(model || effort) && <Button key="reset-model" plain label="Reset" onPress={() => {
              editor.model = undefined
              editor.effort = undefined
              draw()
            }} />}
          </Box>
          <Text dimColor>Only settings reported by {names[runtime]} are listed. Changing the model resets effort.</Text>
        </Box>
      )
    }
    if (!d && !topic) return (
      <Box flexDirection="column" paddingX={1} gap={1}>
        <Text bold color={accent}>AgentBridge  /  Project debates</Text>
        <Text dimColor>{clean(cwd)}</Text>
        {notice}
        {recent.map(row => <Button key={row.debateId} onPress={() => show($, state, 'get', row.debateId)}
          label={short(statusName(row.status) + ' · ' + line(row.topic), width - 4)} />)}
        <Text dimColor>{busy ? 'Loading…' : 'Start with /debate followed by a question.'}</Text>
        {!busy && <Button key="refresh" label="Refresh" onPress={back} />}
      </Box>
    )
    if (!d) return (
      <Box flexDirection="column" paddingX={1} gap={1}>
        <Box flexDirection="column">
          <Text bold color={accent}>AgentBridge  /  New debate</Text>
          <Text bold>{clean(topic)}</Text>
          <Text dimColor>{clean(cwd)}</Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>Reviewers  <Text dimColor>Choose two or three</Text></Text>
          {(['claude', 'codex', 'antigravity'] as const).map(runtime => {
            const enabled = seats.includes(runtime)
            const choice = state.choices[runtime]
            const space = narrow ? width - 3 : width - 22
            const effort = choice?.effort ?? 'default effort'
            const summary = choice?.model ?
              short(line(choice.display || choice.model), Math.max(5, space - effort.length - 3)) + ' · ' + effort : 'Model & effort'
            return (
              <Box key={'row-' + runtime} flexDirection={narrow ? 'column' : 'row'} columnGap={2} marginTop={1}>
                <Box width={17}>
                  <Button key={runtime} plain label={(enabled ? '✓ ' : '+ ') + names[runtime]} onPress={() => {
                    if (state.submitted) return
                    state.seats = enabled ? seats.filter(s => s !== runtime) : [...seats, runtime]
                    draw()
                  }}><Text color={enabled ? colors[runtime] : undefined} bold={enabled} dimColor={!enabled}>
                    {(enabled ? '✓  ' : '+  ') + names[runtime]}</Text></Button>
                </Box>
                {enabled && <Button key={'edit-' + runtime} plain
                  label={summary + ' ›'}
                  onPress={() => edit($, state, runtime)} />}
              </Box>
            )
          })}
        </Box>
        <Box flexDirection="column">
          <Text bold>Rounds</Text>
          <Box flexDirection="row" columnGap={1} flexWrap="wrap">
            {phases.map((label, i) =>
              <Button key={'round-' + i} variant={rounds === i + 1 ? 'primary' : 'secondary'}
                label={(rounds === i + 1 ? '● ' : '') + (i + 1) + ' ' + label} onPress={() => {
                  if (!state.submitted) { state.rounds = i + 1; draw() }
                }} />)}
          </Box>
          <Text dimColor>{['Independent reviews only', 'Independent reviews, then critique', 'Independent reviews, critique and rebuttal'][rounds - 1]}</Text>
        </Box>
        <Box flexDirection="column" gap={1}>
          {seats.length >= 2 ?
            <Text><Text color={accent} bold>{seats.length * rounds + 1} runs</Text>  ·  {seats.length} reviewers × {rounds} {rounds === 1 ? 'round' : 'rounds'} + {names[seats[0]!]} synthesis</Text> :
            <Text color={warning}>Select at least two reviewers.</Text>}
          <Text dimColor>Reviewers can read project files. Answers are shared across selected providers. Each run uses your allowance.</Text>
          {notice}
          {busy && <Text>Starting…</Text>}
          {!busy && <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {seats.length >= 2 && <Button key="start" variant="primary" label={submitted ? 'Retry same request' : 'Start ' + (seats.length * rounds + 1) + ' runs'} onPress={async () => {
              if (state.busy || state.current || state.editor) return
              state.submitted = true
              await show($, state, 'start')
            }} />}
            <Button key="recent" plain label="Project debates" onPress={back} />
          </Box>}
        </Box>
      </Box>
    )
    const latest = d.turns.at(-1)?.round ?? 1
    const round = selected || latest
    const stages = [...phases.slice(0, d.rounds), 'Decision'].slice(0, latest)
    const waiting = d.turns.find(t => t.status === 'needs_input')
    return (
      <Box flexDirection="column" paddingX={1} gap={1}>
        <Box flexDirection="column">
          <Text color={accent} bold>AgentBridge  /  {statusName(d.status)}  ·  {d.completedRuns} of {d.totalRuns} runs</Text>
          <Text bold>{clean(d.topic)}</Text>
        </Box>
        <Box flexDirection="row" columnGap={2} flexWrap="wrap">
          {stages.map((stage, i) => {
            const n = i + 1
            const label = (n === round ? '● ' : '') + stage
            return <Button key={'stage-' + n} plain label={label} onPress={() => {
              state.selected = n === latest ? 0 : n
              draw()
            }}><Text color={n === round ? accent : undefined} bold={n === round}>{label}</Text></Button>
          })}
        </Box>
        <Box flexDirection="row" columnGap={2} flexWrap="wrap">
          {!busy && live(d.status) && d.status !== 'stopping' && <Button key="stop" label="Stop debate" onPress={() => show($, state, 'cancel', d.debateId)} />}
          {!busy && <Button key="refresh" plain label="Refresh" onPress={() => show($, state, 'get', d.debateId)} />}
          <Button key="recent" plain label="Project debates" onPress={back} />
        </Box>
        {notice}
        {state.steeringError && <Text color={warning}>{state.steeringError}</Text>}
        {d.errorCode && <Text color={warning}>{clean(d.errorCode)}</Text>}
        {waiting && <Text>Inspect pending input with get_run for {waiting.runId}.</Text>}
        {d.turns.length === 0 && live(d.status) && <Text dimColor>Preparing reviewers…</Text>}
        {d.turns.filter(t => t.round === round).map(t =>
          <Box key={t.runId} flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text bold color={colors[t.runtime]}>{(t.role === 'synthesis' ? '' : t.role + '  ·  ') + names[t.runtime] + '  ·  ' + statusName(t.status)}</Text>
              <Text dimColor>{clean(t.model + ' · ' + t.effort + (t.activity ? ' · ' + t.activity : ''))}</Text>
            </Box>
            {t.errorCode && <Text color={warning}>{clean(t.errorCode)}</Text>}
            {t.answer && <Text>{clean(t.answer)}</Text>}
            {t.lastSteering && <Text dimColor>Guidance · {t.lastSteering}</Text>}
            {t.steeringOpen && t.status === 'running' && d.status !== 'stopping' &&
              <Input key={'steer-' + t.runId} placeholder={'Guide ' + names[t.runtime]} submitLabel="Send" onSubmit={async value => {
                if (!value.trim() || state.current?.debateId !== d.debateId) return
                if (state.sending) { state.steeringError = 'Still sending the previous message. This message was not sent.'; draw(); return }
                state.sending = t.runId
                state.steeringError = undefined
                draw()
                try {
                  await call($, 'steer_run', { runId: t.runId, requestKey: crypto.randomUUID(), prompt: value.trim() })
                  if (state.current?.debateId === d.debateId && !state.busy) await show($, state, 'get', d.debateId)
                } catch {
                  if (state.current?.debateId === d.debateId) state.steeringError = 'Delivery unconfirmed. Check get_run before resending.'
                } finally { state.sending = undefined; draw() }
              }} />}
            {state.sending === t.runId && <Text dimColor>Sending guidance…</Text>}
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              {t.answer && t.role === 'synthesis' && <Button key="copy-answer" variant="primary" label="Copy recommendation" onPress={async press => {
                const copied = await $.ui.copy({ text: clean(t.answer!), surface: press.surface })
                if (!copied.isCopied) { state.error = 'Clipboard unavailable.'; draw() }
              }} />}
              <Button key={'copy-' + t.runId} plain dimColor label="Copy run ID" onPress={async press => {
                const copied = await $.ui.copy({ text: t.runId, surface: press.surface })
                if (!copied.isCopied) { state.error = 'Run ID ' + t.runId; draw() }
              }} />
            </Box>
          </Box>)}
        <Button key="copy-debate" plain dimColor label="Copy debate ID" onPress={async press => {
          const copied = await $.ui.copy({ text: d.debateId, surface: press.surface })
          if (!copied.isCopied) { state.error = 'Debate ID ' + d.debateId; draw() }
        }} />
      </Box>
    )
  })
}
