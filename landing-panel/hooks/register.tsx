import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Entry, Gate, Landing, PreQueue, Refusal, Snapshot } from '../types'

// A live panel of the landing train of the repository this session works in. All it knows comes from
// bin/snapshot.py, which reads what land.sh wrote down; nothing here infers anything.
//
// The pane opens by itself when a session starts in a repository that has a landing train, and stays
// closed in one that has none. /landing-train opens it by hand.

const PANE = 'landing-train'
const POLL_MS = 3000
const IDLE_POLL_MS = 30000      // a repository with no landing train is asked rarely

const snap = atom({ plugin: 'land-train-panel', key: 'snap' } as const, null, { shape: 'snap-1' })
const frame = atom({ plugin: 'land-train-panel', key: 'frame' } as const, 0)

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

const short = (b: string, n = 14) => (b.length > n ? b.slice(0, n - 1) + '…' : b)
const mmss = (s: number) => {
  const v = Math.max(0, Math.round(s))
  const hrs = Math.floor(v / 3600)
  const m = Math.floor((v % 3600) / 60)
  const ss = String(v % 60).padStart(2, '0')
  return hrs > 0 ? `${hrs}h${String(m).padStart(2, '0')}` : `${m}:${ss}`
}

// The module's own variables start over on a reload; the atoms above stay.
let timersStarted = false
let polling = false
let lastAskedAt = 0
let lastPollAt = 0
let lastKey = ''
let lastStatus: string | undefined
let lastPids: Map<number, string> = new Map()
let lastHalving = -1
let knownRefusals: Set<string> | null = null
let opened = false

function startTimers($: EngineInterface) {
  if (timersStarted) return
  timersStarted = true
  void poll($, true)
  $.clock.every(POLL_MS, () => { void poll($, false) })
  $.clock.every(1000, () => { if (opened) void update($, frame, f => (f + 1) % 100000) })
}

async function poll($: EngineInterface, force: boolean) {
  if (polling) return
  polling = true
  try {
    await pollOnce($, force)
  } catch {
    // A panel never fails a session: a poll that could not finish is tried again on the next tick.
  } finally {
    polling = false
  }
}

// Linux and macOS have `python3`. Windows usually has `python` or the `py` launcher, and its `python3`
// can be a shortcut that only prints "Python was not found". So each is asked to run one line first.
//
// On Windows `pythonw` is asked first. It is the same Python without a console: `python` is a console
// program, so every poll (one every 3 seconds) would flash a window on the person's screen. Its output
// still reaches the panel through the pipe. The line it runs also checks that this is Windows, so on
// macOS, whose `pythonw` is for GUI programs, it is passed over for `python3`.
const CANDIDATES: readonly (readonly [readonly string[], string])[] = [
  [['pythonw'], "import os, sys; sys.exit(0 if os.name == 'nt' and sys.version_info >= (3, 9) else 1)"],
  [['python3'], 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'],
  [['python'], 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'],
  [['py', '-3'], 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'],
]
let python: readonly string[] | null = null
async function findPython($: EngineInterface): Promise<readonly string[]> {
  if (python) return python
  for (const [candidate, check] of CANDIDATES) {
    try {
      const r = await $.process.run([...candidate, '-c', check], { timeoutMs: 15000 })
      if (r.exitCode === 0) {
        python = candidate
        return candidate
      }
    } catch {
      // not on this machine: try the next name
    }
  }
  throw new Error('no Python 3.9 or newer found (tried pythonw, python3, python, py -3)')
}

async function pollOnce($: EngineInterface, force: boolean) {
  const nowMs = await $.clock.now()
  const current = await read($, snap)
  if (!force && current && !current.installed && nowMs - lastAskedAt < IDLE_POLL_MS) return
  lastAskedAt = nowMs

  let next: Snapshot
  try {
    const cwd = await $.session.cwd()
    const py = await findPython($)
    const r = await $.process.run([...py, '-I', `${$.plugin.root}/bin/snapshot.py`, '--repo', cwd], { timeoutMs: 25000 })
    if (r.exitCode !== 0) throw new Error(r.stderr.slice(0, 200))
    next = JSON.parse(r.stdout) as Snapshot
  } catch (err) {
    await update($, snap, s => (s ? { ...s, error: String(err) } : { now: nowMs / 1000, installed: false, error: String(err) }))
    return
  }
  lastPollAt = next.now

  if (next.installed) {
    const entries = next.entries ?? []
    const train = next.train
    // Toasts on what changed since the last look.
    const pids = new Map(entries.map(e => [e.pid, e.branch] as const))
    for (const [pid, branch] of lastPids) {
      if (!pids.has(pid)) $.ui.toast(`🚉 left the landing queue (landed or refused): ${branch}`)
    }
    const halving = next.halving ?? 0
    if (lastHalving >= 0 && halving > lastHalving && halving > 0) {
      $.ui.toast(`🔴 a train of ${halving} went red; the next one carries ${next.limit ?? '?'}`)
    }
    lastPids = pids
    lastHalving = halving
    const refusedNow = new Set((next.needsFixing ?? []).map(r => `${r.branch}@${r.at}`))
    if (knownRefusals) {
      for (const r of next.needsFixing ?? []) {
        if (!knownRefusals.has(`${r.branch}@${r.at}`)) {
          $.ui.toast(`🔧 needs fixing: ${r.branch} (${r.outcome === 'red' ? `red in ${r.gates.join(', ') || 'the gates'}` : r.outcome})`)
        }
      }
    }
    knownRefusals = refusedNow

    const waiting = entries.filter(e => e.alive && !e.result).length
    const runningGates = train?.running ? train.gates.filter(g => g.state === 'run').map(g => g.name) : []
    const statusText = train?.running
      ? `🚂 train #${train.attempt} · ${runningGates.join(', ') || '…'} · ${waiting} waiting`
      : waiting > 0 ? `🚉 ${waiting} waiting to land` : undefined
    if (statusText !== lastStatus) {
      lastStatus = statusText
      $.ui.status(statusText)
    }
    // A repository with a landing train: show the panel as soon as the session starts, once. After that
    // it is the person's to close or reopen. (In a repository with none, there is nothing to show.)
    if (!opened) {
      opened = true
      void $.ui.open({ id: PANE, title: `Landing train · ${next.repo ?? ''}` })
    }
  }

  // Redraw only when something on screen changed: `now` moves on every poll.
  const key = JSON.stringify({ ...next, now: 0, host: undefined })
  if (key === lastKey) return
  lastKey = key
  await update($, snap, () => next)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'landing-train', description: "Show this repository's landing train" })
    startTimers($)
    return next(e)
  })

  on('command.run', { command: 'landing-train' }, async $ => {
    startTimers($)
    await poll($, true)
    const s = await read($, snap)
    if (s && !s.installed) {
      return { text: `No landing train here: ${s.error ?? s.why ?? 'unknown'}. It needs scripts/landing/land.sh (the spa-dev-kit installer copies it).` }
    }
    opened = true
    await $.ui.open({ id: PANE, title: `Landing train · ${s?.repo ?? ''}` })
    return { text: 'Landing train panel opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    startTimers($)
    opened = true
    const s = await read($, snap)
    const f = await read($, frame)
    const cols = Math.max(30, (e.props.bodyColumns ?? e.viewport?.columns ?? 60) - 1)

    if (!s) return <Text dimColor>Reading the landing queue…</Text>
    if (!s.installed) {
      return (
        <Box flexDirection="column">
          <Text bold>No landing train in this repository.</Text>
          <Text dimColor wrap="wrap">{s.error ?? s.why ?? ''}</Text>
        </Box>
      )
    }

    const t = s.train ?? null
    const entries: Entry[] = s.entries ?? []
    const halving = s.halving ?? 0
    const live = entries.filter(x => x.alive && !x.result)
    const riders = entries.filter(x => x.inTrain)
    const now = s.now + (f % (POLL_MS / 1000))    // the clock runs on between polls
    const age = Math.round(Date.now() / 1000 - (lastPollAt || s.now))
    const blank = (key: string) => <Text key={key}> </Text>

    // ---- the host ---------------------------------------------------------
    const host = s.host
    const barW = Math.max(10, Math.min(30, cols - 34))
    const bar = (ratio: number) => {
      const n = Math.round(Math.min(1, Math.max(0, ratio)) * barW)
      const color = ratio > 0.9 ? 'error' : ratio > 0.6 ? 'warning' : 'success'
      return (
        <Text>
          <Text color={color}>{'█'.repeat(n)}</Text>
          <Text dimColor>{'░'.repeat(barW - n)}</Text>
        </Text>
      )
    }
    // The machine, in four lines: always these four, always in this order, each with "not available" in
    // place of a figure the machine does not report. Linux reports all of it. Windows reports all that
    // Windows has, which is everything but the load average.
    const cpuShare = host && typeof host.cpu === 'number' ? host.cpu : null
    const load1 = host?.load ? (host.load[0] ?? 0) : null
    const memKnown = !!host && host.memTotalMb > 0
    const memUsed = host && memKnown ? 1 - host.memAvailMb / host.memTotalMb : 0
    const disk = host?.disk ?? null                      // space: the repository's disk; speed: every disk
    const diskUsed = disk && disk.totalGb > 0 ? 1 - disk.freeGb / disk.totalGb : 0
    const diskSpeed = disk && disk.readMbps !== null && disk.writeMbps !== null
    const net = host?.net ?? null                        // the busiest interface
    const netKnown = !!net && net.downMbps !== null && net.upMbps !== null
    const rate = (v: number) => (v < 10 ? v.toFixed(1) : v.toFixed(0))
    const emptyBar = <Text dimColor>{'░'.repeat(barW)}</Text>
    // Who is using the machine: the containers by group (a compose project, or the groups the project
    // names in its settings), and HOST for what no container accounts for. The CPU and RAM bars are cut
    // into the groups' colours; under each of the four lines a key gives every group's figure.
    const groups = host?.groups ?? null
    const PALETTE = ['#4caf50', '#ff9800', '#42a5f5', '#ab47bc', '#26a69a']
    const HOST_COLOR = '#9e9e9e'
    const colorOf = (name: string, i: number) => (name === 'HOST' ? HOST_COLOR : PALETTE[i % PALETTE.length] ?? HOST_COLOR)
    const figure = (v: number) => (v < 10 ? v.toFixed(1) : v.toFixed(0))
    // A bar `filled` cells long (the machine's own figure), cut by each group's share of the groups' sum.
    const segmented = (values: Record<string, number>, filledRatio: number) => {
      if (!groups) return bar(filledRatio)
      const filled = Math.round(Math.min(1, Math.max(0, filledRatio)) * barW)
      const sum = groups.order.reduce((a2, g) => a2 + (values[g] ?? 0), 0)
      let used = 0
      const cells = groups.order.map(g => {
        const n = sum > 0 ? Math.max(0, Math.min(filled - used, Math.round(((values[g] ?? 0) / sum) * filled))) : 0
        used += n
        return n
      })
      return (
        <Text>
          {groups.order.map((g, i) => <Text key={`seg${g}`} color={colorOf(g, i)}>{'█'.repeat(cells[i] ?? 0)}</Text>)}
          <Text dimColor>{'░'.repeat(Math.max(0, barW - used))}</Text>
        </Text>
      )
    }
    const key = (values: Record<string, number> | undefined, unit: string) => (groups && values ? (
      <Text wrap="truncate-end">
        <Text>{'     '}</Text>
        {groups.order.map((g, i) => <Text key={`key${g}`} color={colorOf(g, i)}>{`■${g} ${figure(values[g] ?? 0)}  `}</Text>)}
        <Text dimColor>{unit}</Text>
      </Text>
    ) : null)
    const hostView = host ? (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          <Text dimColor>{'CPU  '}</Text>
          {cpuShare !== null ? (groups ? segmented(groups.cpu, cpuShare) : bar(cpuShare)) : emptyBar}
          <Text>{cpuShare !== null ? ` ${Math.round(cpuShare * 100)}% of ${host.cores} cores` : ` not available · ${host.cores} cores`}</Text>
          {load1 !== null ? <Text dimColor>{`  ·  load ${load1.toFixed(1)}`}</Text> : null}
        </Text>
        {key(groups?.cpu, 'cores')}
        <Text wrap="truncate-end">
          <Text dimColor>{'RAM  '}</Text>
          {memKnown ? (groups ? segmented(groups.mem, memUsed) : bar(memUsed)) : emptyBar}
          <Text>{memKnown ? ` ${((host.memTotalMb - host.memAvailMb) / 1024).toFixed(0)} of ${(host.memTotalMb / 1024).toFixed(0)} GB` : ' not available'}</Text>
        </Text>
        {key(groups?.mem, 'GB')}
        <Text wrap="truncate-end">
          <Text dimColor>{'DISK '}</Text>
          {disk ? bar(diskUsed) : emptyBar}
          <Text>{disk ? ` ${(disk.totalGb - disk.freeGb).toFixed(0)} of ${disk.totalGb.toFixed(0)} GB` : ' not available'}</Text>
          <Text dimColor>{disk ? (diskSpeed ? `  ·  read ${rate(disk.readMbps ?? 0)}  write ${rate(disk.writeMbps ?? 0)} MB/s` : '  ·  speed not available') : ''}</Text>
        </Text>
        {key(groups?.disk, 'MB/s')}
        <Text wrap="truncate-end">
          <Text dimColor>{'NET  '}</Text>
          <Text>{netKnown && net ? `↓ ${rate(net.downMbps ?? 0)}  ↑ ${rate(net.upMbps ?? 0)} MB/s` : 'not available'}</Text>
        </Text>
        {key(groups?.net, 'MB/s')}
      </Box>
    ) : null

    // ---- main's hosted CI ---------------------------------------------------
    const ci = s.mainCi
    const ciSha = ci?.sha ? ci.sha.slice(0, 7) : '?'
    const ciView = ci === null || ci === undefined ? (
      <Text dimColor wrap="truncate-end">main CI: not asked (this repository lands without hosted CI)</Text>
    ) : ci.state === 'fail' ? (
      <Text color="error" bold wrap="truncate-end">⛔ main CI is RED ({ciSha}): only a revert lands until it is green</Text>
    ) : ci.state === 'running' ? (
      <Text dimColor wrap="truncate-end">main CI {ciSha}: running</Text>
    ) : ci.state === 'pass' ? (
      <Text bold wrap="truncate-end">main CI {ciSha}: green</Text>
    ) : (
      <Text dimColor wrap="truncate-end">main CI: {ci.state === 'unknown' ? 'could not be read' : 'no run yet'}</Text>
    )

    // ---- keep-warm ----------------------------------------------------------------
    // Shown when the keep-warm plugin is in use: how many sessions are open, how many of them needed a
    // ping (a session pings only after fifty minutes without a request), the pings of the last hour and
    // when the next is due. Three rows, always, so the pane does not jump as the figures change.
    const kw = s.keepWarm ?? null
    const clockOf = (epochSecs: number) => {
      const d = new Date(epochSecs * 1000)
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
    const kwLeft = kw?.nextAt == null ? null : Math.max(0, Math.round(kw.nextAt - Date.now() / 1000))
    const kwFailed = kw ? kw.sent - kw.replied : 0
    const kwRow = (label: string, value: string, color?: string) => (
      <Text wrap="truncate-end">
        <Text dimColor>{`  ${label.padEnd(11)}`}</Text>
        <Text color={color}>{value}</Text>
      </Text>
    )
    const keepWarmView = kw ? (
      <Box flexDirection="column" marginTop={1}>
        <Text wrap="truncate-end">
          <Text bold>Keep-warm</Text>
          <Text dimColor>{`  ${kw.sessions} open session${kw.sessions === 1 ? '' : 's'} · ${kw.sessions - kw.pinged} warm from use, ${kw.pinged} needed a ping`}</Text>
        </Text>
        {kwRow('pings, 1 h', kw.lastAt == null
          ? 'none: every session was in use'
          : `${kw.sent} (${kw.replied} ok${kwFailed > 0 ? `, ${kwFailed} FAILED` : ''}) · last at ${clockOf(kw.lastAt)}`,
        kwFailed > 0 ? 'warning' : undefined)}
        {kwRow('next ping', kwLeft === null || kw.nextAt == null
          ? 'none due: no open session is waiting for one'
          : `${clockOf(kw.nextAt)} (in ${String(Math.floor(kwLeft / 60)).padStart(2, '0')}:${String(kwLeft % 60).padStart(2, '0')}) if the idlest session stays idle`)}
      </Box>
    ) : null

    // ---- the animated train ---------------------------------------------------
    // A train longer than about two thirds of the pane shows its first cars and a [+N] car.
    const maxCars = Math.max(1, Math.floor((cols * 2) / 3 / 11))
    const shownRiders = riders.length > maxCars ? riders.slice(0, maxCars - 1) : riders
    const cars = shownRiders.map(r => `[${short(r.branch, 9)}]`).join('') +
      (riders.length > shownRiders.length ? `[+${riders.length - shownRiders.length}]` : '')
    const body = t?.running ? `${cars}🚂` : '(no train running)'
    const trackW = Math.max(10, cols - 2)
    const bodyCells = Array.from(body)
    const loop: string[] = Array.from({ length: trackW }, () => '─')
    if (t?.running) {
      // A loop the width of the pane: the engine leaving on the right comes back in on the left.
      const head = f % trackW
      const n = bodyCells.length
      bodyCells.forEach((ch, i) => { loop[(((head - (n - 1 - i)) % trackW) + trackW) % trackW] = ch })
    } else {
      bodyCells.slice(0, trackW).forEach((ch, i) => { loop[i] = ch })
    }

    // ---- the gates ------------------------------------------------------------
    const gates: Gate[] = t?.running ? t.gates : []
    const COL_NAME = 14
    const COL_TIME = 6
    const COL_TYP = 10
    const COL_PCT = 5
    const gBarW = Math.max(8, cols - COL_NAME - COL_TIME - COL_TYP - COL_PCT - 1)
    const elapsedOf = (g: Gate) => (g.startedAt ? Math.max(0, now - g.startedAt) : 0)
    const typOf = (g: Gate) => g.typical ?? 0
    const gateGlyph = (g: Gate) =>
      g.state === 'pass' ? '✓' : g.state === 'fail' ? '✗' : g.state === 'run' ? SPIN[f % SPIN.length] : '·'
    const gateColor = (g: Gate) =>
      g.state === 'pass' ? 'success' : g.state === 'fail' ? 'error' : g.state === 'run' ? 'warning' : 'inactive'
    const gateRow = (g: Gate) => {
      const typ = typOf(g)
      const took = g.secs ?? (g.state === 'run' ? elapsedOf(g) : null)
      const over = g.state === 'run' && typ > 0 && took !== null && took > typ
      const frac = g.state === 'wait' ? 0 : g.state === 'run' ? (typ > 0 && took !== null ? Math.min(1, took / typ) : 0.5) : 1
      const fill = g.state === 'run' ? Math.min(gBarW - 1, Math.round(frac * gBarW)) : Math.round(frac * gBarW)
      return (
        <Box key={`g${g.name}`} flexDirection="row">
          <Box width={COL_NAME}><Text color={gateColor(g)} wrap="truncate-end">{gateGlyph(g)} {short(g.name, COL_NAME - 3)}</Text></Box>
          <Box width={COL_TIME} justifyContent="flex-end"><Text color={over ? 'error' : undefined} dimColor={g.state === 'wait'}>{took !== null ? mmss(took) : ''}</Text></Box>
          <Box width={COL_TYP}><Text dimColor>{typ ? ` / ~${mmss(typ)}` : ''}</Text></Box>
          <Text>
            <Text color={over ? 'error' : gateColor(g)}>{'█'.repeat(fill)}</Text>
            <Text dimColor>{'░'.repeat(gBarW - fill)}</Text>
          </Text>
          <Box width={COL_PCT} justifyContent="flex-end">
            <Text color={over ? 'error' : undefined} dimColor={!over && g.state !== 'run'}>
              {g.state === 'wait' ? '' : g.state === 'run' ? (typ > 0 && took !== null ? `${Math.min(99, Math.round((took / typ) * 100))}%` : '') : '100%'}
            </Text>
          </Box>
        </Box>
      )
    }
    const trainElapsed = t?.running ? Math.max(0, now - t.startedAt) : 0
    const usual = gates.reduce((a, g) => a + typOf(g), 0)
    const left = gates.reduce((a, g) => a + (g.state === 'run' ? Math.max(0, typOf(g) - elapsedOf(g)) : g.state === 'wait' ? typOf(g) : 0), 0)
    const knowsUsual = gates.length > 0 && gates.every(g => g.typical !== null)

    // ---- the queue ------------------------------------------------------------
    const queueRow = (x: Entry, i: number) => {
      const tag = x.inTrain
        ? { t: '▶ riding', c: 'warning' }
        : x.suspect
          ? { t: '⏸ suspect', c: 'error' }
          : x.alone
            ? { t: 'alone', c: 'subtle' }
            : { t: 'queued', c: 'inactive' }
      return (
        <Box key={`e${x.pid}`} flexDirection="row">
          <Text dimColor>{String(i + 1).padStart(2)} </Text>
          <Text color={tag.c}>{(x.inTrain ? '🚃' : '  ') + ' '}</Text>
          <Box flexGrow={1} flexShrink={1}><Text bold={!!x.inTrain} wrap="truncate-end">{x.branch}</Text></Box>
          <Text color={tag.c}> {tag.t.padEnd(9)}</Text>
          <Text dimColor>{mmss(s.now - x.since).padStart(6)}</Text>
        </Box>
      )
    }

    const pq: PreQueue[] = s.prequeue ?? []
    const prequeueView = pq.length === 0 ? null : (
      <Box flexDirection="column" marginTop={1}>
        <Text bold wrap="truncate-end">Checking before the queue ({pq.length})</Text>
        {pq.map(x => (
          <Box key={`pq${x.pid}`} flexDirection="row">
            <Text color="warning">{SPIN[f % SPIN.length]} </Text>
            <Box flexGrow={1} flexShrink={1}><Text wrap="truncate-end">{x.branch}</Text></Box>
            <Text dimColor> {x.stage} · {mmss(s.now - x.since)}</Text>
          </Box>
        ))}
      </Box>
    )

    const needs: Refusal[] = s.needsFixing ?? []
    const needsView = needs.length === 0 ? null : (
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="error">Needs fixing ({needs.length})</Text>
        {needs.map(r => (
          <Box key={`nf${r.branch}${r.at}`} flexDirection="column">
            <Text wrap="truncate-end">
              <Text color={r.outcome === 'red' ? 'error' : 'warning'}>{r.outcome === 'red' ? '✗' : '⚡'} </Text>
              <Text bold>{short(r.branch, Math.max(14, cols - 34))}</Text>
              <Text dimColor>
                {' '}{r.outcome === 'red' ? `red in ${r.gates.join(', ') || 'the gates'}` : r.outcome === 'conflict' ? 'conflicts with main' : r.outcome} · {mmss(s.now - r.at)} ago
              </Text>
              <Text color={r.status === 'not re-queued' ? 'error' : 'warning'}>{` · ${r.status}`}</Text>
            </Text>
            {r.tests.map(name => (
              <Text key={`nft${r.branch}${name}`} dimColor wrap="truncate-end">{'    '}{name}</Text>
            ))}
            {r.moreTests > 0 && <Text dimColor wrap="truncate-end">{'    '}+{r.moreTests} more</Text>}
            {r.next ? <Text dimColor wrap="truncate-end">{'    '}next: {r.next}</Text> : null}
            {r.log ? <Text dimColor wrap="truncate-end">{'    '}log: {r.log}</Text> : null}
          </Box>
        ))}
      </Box>
    )

    const landings: Landing[] = [...(s.landings ?? [])].reverse()
    const landRow = (l: Landing) => {
      const look =
        l.outcome === 'landed' ? { g: '✓', c: 'success' }
        : l.outcome === 'red' ? { g: '✗', c: 'error' }
        : l.outcome === 'conflict' ? { g: '⚡', c: 'warning' }
        : l.outcome === 'main-red' ? { g: '⛔', c: 'warning' }
        : { g: '·', c: 'inactive' }
      return (
        <Text key={`l${l.sha}${l.endedAt}${l.branch}`} wrap="truncate-end">
          <Text color={look.c}>{look.g} </Text>
          <Text dimColor>{(l.endedAt ? mmss(s.now - l.endedAt) : '?').padStart(6)} ago  </Text>
          <Text color={l.outcome === 'landed' ? 'success' : undefined}>{l.label}</Text>
          <Text dimColor>{(l.trains ?? 0) > 1 ? ` · ${l.trains} trains` : ''}{l.tries > 1 ? ` · try ${l.tries}` : ''}</Text>
        </Text>
      )
    }

    return (
      <Box flexDirection="column">
        {hostView}
        {ciView}
        {keepWarmView}
        <Box marginTop={1}><Text color="claude">{loop.join('')}</Text></Box>
        <Text wrap="truncate-end">
          <Text bold>{t?.running ? `Train attempt ${t.attempt} (${t.kind ?? '?'}) · running ${mmss(trainElapsed)}` : 'Idle'}</Text>
          <Text dimColor>{t?.running ? `  ${riders.length} riding · ${live.length} queued` : `  ${live.length} queued`}</Text>
          <Text color={age > 20 ? 'error' : 'inactive'}>{age > 20 ? `  ⚠ stale ${mmss(age)}` : ''}</Text>
        </Text>
        {t?.running && t.blameRun ? (
          <Text color="warning" wrap="truncate-end">blame run: {t.blameRun} alone{t.blameWhy ? ` (${t.blameWhy})` : ''}</Text>
        ) : null}
        {halving > 0 ? (
          <Text color="error" wrap="truncate-end">
            ✂ Splitting a red train: {halving} under suspicion, the next train carries {s.limit ?? '?'}
          </Text>
        ) : null}
        {t?.running && t.attempts.length > 1 ? t.attempts.map(a => (
          <Text key={`att${a.attempt}`} dimColor wrap="truncate-end">
            {`  #${a.attempt} ${a.kind ?? ''}: ${a.riders.length === 1 ? a.riders[0] : `${a.riders.length} riding`} → ${a.outcome ?? 'running'}`}
            {a.landed.length ? ` · landed ${a.landed.join(', ')}` : ''}{a.refused.length ? ` · refused ${a.refused.join(', ')}` : ''}
          </Text>
        )) : null}

        {t?.running ? (
          <Box flexDirection="column" marginTop={1}>
            {gates.length === 0 ? <Text dimColor>  the gates have not started yet</Text> : gates.map(gateRow)}
            {gates.length > 0 ? (
              <Text dimColor wrap="truncate-end">
                {'  '}{gates.filter(g => g.state === 'run').length} running
                {knowsUsual ? ` · about ${mmss(left)} left · a usual train takes ~${mmss(usual)}` : ' · no usual time yet for every gate on this host'}
              </Text>
            ) : blank('gfoot')}
          </Box>
        ) : null}

        <Box flexDirection="column" marginTop={1}>
          <Text bold>Queue ({live.length})</Text>
          {live.length === 0 && <Text dimColor>Nobody waiting.</Text>}
          {live.map(queueRow)}
        </Box>
        {prequeueView}
        {needsView}
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Last landings</Text>
          {landings.length === 0 && <Text dimColor>None recorded yet.</Text>}
          {landings.map(landRow)}
        </Box>
        {s.error && <Text color="error" wrap="truncate-end">snapshot error: {s.error.slice(0, 120)}</Text>}
      </Box>
    )
  })
}
