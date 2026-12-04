import { expect, mock, test } from 'claude-code/testing'

import type { On } from 'claude-code'

import type { Snapshot } from '../types'

const NOW = 1_800_000_000

const IDLE: Snapshot = {
  now: NOW, installed: true, repo: 'shop', queue: '/tmp/land-queue-1', halving: 0, limit: 6,
  entries: [], train: null, prequeue: [], needsFixing: [], landings: [], mainCi: null,
  host: { cpu: 0.25, load: [1.5, 1, 1], cores: 8, memTotalMb: 16384, memAvailMb: 8192,
    disk: { totalGb: 931.5, freeGb: 412.2, readMbps: 0.4, writeMbps: 22.26 }, net: { downMbps: 1.65, upMbps: 0.03 } },
}

const entry = (pid: number, branch: string, inTrain: boolean | null) => ({
  pid, branch, sha: 'abcdef12', fullSha: 'abcdef1234', alone: false, alive: true, since: NOW - 300,
  result: null, resultDetail: null, inTrain, suspect: false,
})

const RUNNING: Snapshot = {
  ...IDLE,
  entries: [entry(11, 'feat/invoices', true), entry(12, 'fix/login', true), entry(13, 'docs/readme', false)],
  train: {
    lead: 11, attempt: 2, running: true, kind: 'full', startedAt: NOW - 90, endedAt: null, outcome: null,
    blameRun: null, blameWhy: null, revertsOk: true,
    gates: [
      { name: 'format', state: 'pass', secs: 12, typical: 10, startedAt: NOW - 88 },
      { name: 'backend', state: 'run', secs: null, typical: 120, startedAt: NOW - 60 },
      { name: 'frontend', state: 'wait', secs: null, typical: 40, startedAt: null },
    ],
    attempts: [],
  },
  mainCi: { state: 'pass', sha: '1234567890', commits: [] },
}

const PANE = {
  plugin: 'land-train-panel', component: 'Pane', requestId: 'landing-train',
  props: { title: 'Landing train', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

// Stands for the engine: the snapshot script answers `snapshot`, and every pane the mod opens is counted.
function engine(on: On, snapshot: Snapshot, opens: string[] = []) {
  on('command.register', () => ({ value: { command: 'landing-train' } }))
  on('ui.open', (_, e) => { opens.push(e.id); return { value: { isPlaced: true } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/work/shop' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(snapshot), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  // The mod's timers are held: only its first poll runs, and `settle` lets that poll finish.
  const clock = mock.clock(on, { now: NOW * 1000 })
  return { opens, clock }
}

test('a session in a repository with a landing train opens the pane at once, even when nobody is landing', async ($, on) => {
  const { opens, clock } = engine(on, IDLE)
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(opens).toEqual(['landing-train'])          // opened once, by the first look at the queue
  for (const surface of ['terminal', 'vscode', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Queue/ }))?.text ?? 'NOTHING').toContain('Queue (0)')
    expect((await ui.find({ type: 'Text', text: /Nobody waiting/ }))?.text ?? 'NOTHING').toContain('Nobody waiting')
    expect((await ui.find({ type: 'Text', text: /Last landings/ }))?.text ?? 'NOTHING').toContain('Last landings')
    expect((await ui.find({ type: 'Text', text: /main CI/ }))?.text ?? 'NOTHING').toContain('lands without hosted CI')
    await ui.unmount()
  }
})

test('a running train shows its riders, its gates and who waits, and the pane is opened only once', async ($, on) => {
  const { opens, clock } = engine(on, RUNNING)
  await $.session.start({ cwd: '/work/shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  expect(opens).toEqual(['landing-train'])
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Train attempt/ }))?.text ?? 'NOTHING').toContain('Train attempt 2 (full)')
  expect((await ui.find({ type: 'Text', text: /riding ·/ }))?.text ?? 'NOTHING').toContain('2 riding · 3 queued')
  expect((await ui.find({ type: 'Text', text: /backend/ }))?.text ?? 'NOTHING').toContain('backend')
  expect((await ui.find({ type: 'Text', text: /docs\/readme/ }))?.text ?? 'NOTHING').toContain('docs/readme')
  expect((await ui.find({ type: 'Text', text: /main CI/ }))?.text ?? 'NOTHING').toContain('main CI 1234567: green')
  await ui.unmount()
})

test('a refused branch is listed with its failing test and the next step', async ($, on) => {
  const { clock } = engine(on, {
    ...IDLE,
    needsFixing: [{
      branch: 'feat/pricing', sha: 'e42bf769', outcome: 'red', at: NOW - 42, gates: ['backend'],
      tests: ['Shop.Tests.PricingTests.Total_is_price_times_quantity'], moreTests: 2,
      log: '/tmp/land-queue-1/train-11-1.log', next: 'fix the failing tests on the branch and land again',
      culprit: 'yes (red alone)', status: 'not re-queued',
    }],
    landings: [{ label: 'feat/pricing · refused: gates red', branch: 'feat/pricing', sha: 'e42bf769', outcome: 'red', endedAt: NOW - 42, queuedAt: NOW - 400, trains: 2, tries: 1 }],
  })
  await $.session.start({ cwd: '/work/shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Needs fixing/ }))?.text ?? 'NOTHING').toContain('Needs fixing (1)')
  expect((await ui.find({ type: 'Text', text: /red in backend/ }))?.text ?? 'NOTHING').toContain('not re-queued')
  expect((await ui.find({ type: 'Text', text: /Total_is_price/ }))?.text ?? 'NOTHING').toContain('PricingTests')
  expect((await ui.find({ type: 'Text', text: /\+2 more/ }))?.text ?? 'NOTHING').toContain('+2 more')
  expect((await ui.find({ type: 'Text', text: /next:/ }))?.text ?? 'NOTHING').toContain('land again')
  await ui.unmount()
})

test('a red main and a split train are said in words', async ($, on) => {
  const { clock } = engine(on, { ...RUNNING, halving: 4, limit: 2, mainCi: { state: 'fail', sha: 'deadbeef00', commits: [] } })
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /main CI is RED/ }))?.text ?? 'NOTHING').toContain('only a revert lands')
  expect((await ui.find({ type: 'Text', text: /Splitting a red train/ }))?.text ?? 'NOTHING').toContain('4 under suspicion, the next train carries 2')
  await ui.unmount()
})

test('a repository with no landing train says so and never opens the pane', async ($, on) => {
  const { opens, clock } = engine(on, { now: NOW, installed: false, why: 'no scripts/landing/land.sh here and no landing queue for this repository' })
  await $.session.start({ cwd: '/work/other', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(opens).toEqual([])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /No landing train/ }))?.text ?? 'NOTHING').toContain('No landing train in this repository')
  await ui.unmount()
})

// The host section is four lines on every system. Linux reports all of it; Windows reports all Windows has,
// which is everything but the load average.
const hostLines = async (ui: { find: (q: { type: 'Text'; text: RegExp }) => Promise<{ text?: string } | undefined> }) =>
  Promise.all([/CPU/, /RAM/, /DISK/, /NET/].map(async label => (await ui.find({ type: 'Text', text: label }))?.text ?? 'MISSING'))

test('on Linux the host is four lines, with the load average beside processor use', async ($, on) => {
  const { clock } = engine(on, IDLE)
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await hostLines(ui)
  expect(lines[0]).toContain('25% of 8 cores')
  expect(lines[0]).toContain('load 1.5')
  expect(lines[1]).toContain('8 of 16 GB')
  expect(lines[2]).toContain('519 of 932 GB')
  expect(lines[2]).toContain('read 0.4  write 22 MB/s')
  expect(lines[3]).toContain('↓ 1.6  ↑ 0.0 MB/s')
  await ui.unmount()
})

test('on Windows the host is the same four lines, without the load average Windows does not keep', async ($, on) => {
  const linux = IDLE.host!
  const { clock } = engine(on, { ...IDLE, host: { ...linux, load: null } })
  await $.session.start({ cwd: 'C:\\work\\shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const lines = await hostLines(ui)
  expect(lines[0]).toContain('25% of 8 cores')
  expect(lines[0]).not.toContain('load')
  // Every other line is exactly what Linux shows for the same figures.
  expect(lines[1]).toContain('8 of 16 GB')
  expect(lines[2]).toContain('519 of 932 GB')
  expect(lines[2]).toContain('read 0.4  write 22 MB/s')
  expect(lines[3]).toContain('↓ 1.6  ↑ 0.0 MB/s')
  await ui.unmount()
})

test('a figure the machine does not report shows as not available, and no line goes missing', async ($, on) => {
  const { clock } = engine(on, {
    ...IDLE,
    host: { cpu: null, load: null, cores: 4, memTotalMb: 8192, memAvailMb: 4096,
      disk: { totalGb: 500, freeGb: 100, readMbps: null, writeMbps: null }, net: null },
  })
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await hostLines(ui)
  expect(lines[0]).toContain('not available · 4 cores')
  expect(lines[1]).toContain('4 of 8 GB')
  expect(lines[2]).toContain('400 of 500 GB')
  expect(lines[2]).toContain('speed not available')
  expect(lines[3]).toContain('not available')
  await ui.unmount()
})

test('a reader from before the disk and network lines still draws all four', async ($, on) => {
  const { clock } = engine(on, { ...IDLE, host: { cores: 4, memTotalMb: 8192, memAvailMb: 4096 } })
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const lines = await hostLines(ui)
  expect(lines.filter(l => l === 'MISSING')).toEqual([])
  expect(lines[2]).toContain('not available')
  await ui.unmount()
})

// Who is using the machine: one set of figures, drawn in a Linux session and in a Windows one. The keys
// under the four host lines must be the same on both; only the load average differs, on the CPU line itself.
const GROUPS = {
  order: ['SHOP', 'GATE', 'OTH', 'HOST'],
  cpu: { SHOP: 3, GATE: 2, OTH: 0.25, HOST: 2.75 },
  mem: { SHOP: 7, GATE: 1, OTH: 0.5, HOST: 11.5 },
  disk: { SHOP: 7, GATE: 2, OTH: 0, HOST: 3 },
  net: { SHOP: 4.5, GATE: 0, OTH: 0, HOST: 0.5 },
}
const KEYS = [
  '■SHOP 3.0  ■GATE 2.0  ■OTH 0.3  ■HOST 2.8  cores',
  '■SHOP 7.0  ■GATE 1.0  ■OTH 0.5  ■HOST 12  GB',
  '■SHOP 7.0  ■GATE 2.0  ■OTH 0.0  ■HOST 3.0  MB/s',
  '■SHOP 4.5  ■GATE 0.0  ■OTH 0.0  ■HOST 0.5  MB/s',
]
const keysOf = async (ui: { find: (q: { type: 'Text'; text: RegExp }) => Promise<{ text?: string } | undefined> }) =>
  Promise.all([/■SHOP 3\.0 .*cores$/, /■SHOP 7\.0 .*GB$/, /■SHOP 7\.0 .*MB\/s$/, /■SHOP 4\.5 .*MB\/s$/].map(async q => (await ui.find({ type: 'Text', text: q }))?.text ?? 'MISSING'))

test('on Linux, with containers running, each host line has a key that says who is using the machine', async ($, on) => {
  const { clock } = engine(on, { ...IDLE, host: { ...IDLE.host!, groups: GROUPS } })
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const keys = await keysOf(ui)
  KEYS.forEach((want, i) => expect(keys[i]).toContain(want))
  await ui.unmount()
})

test('on Windows the keys are the same as on Linux', async ($, on) => {
  const { clock } = engine(on, { ...IDLE, host: { ...IDLE.host!, load: null, groups: GROUPS } })
  await $.session.start({ cwd: 'C:\\work\\shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const keys = await keysOf(ui)
  KEYS.forEach((want, i) => expect(keys[i]).toContain(want))
  await ui.unmount()
})

test('without containers the host lines have no key under them', async ($, on) => {
  const { clock } = engine(on, IDLE)
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /■HOST/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /CPU/ }))?.text ?? 'NOTHING').toContain('25% of 8 cores')
  await ui.unmount()
})

test('the keep-warm section says who needed a ping, the pings of the last hour and the next one', async ($, on) => {
  const nowS = Date.now() / 1000
  const { clock } = engine(on, { ...IDLE, keepWarm: { sessions: 9, pinged: 2, sent: 9, replied: 9, lastAt: nowS - 120, nextAt: nowS + 302 } })
  await $.session.start({ cwd: '/work/shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Keep-warm/ }))?.text ?? 'NOTHING').toContain('9 open sessions · 7 warm from use, 2 needed a ping')
  expect((await ui.find({ type: 'Text', text: /pings, 1 h/ }))?.text ?? 'NOTHING').toMatch(/pings, 1 h\s+9 \(9 ok\) · last at \d\d:\d\d/)
  expect((await ui.find({ type: 'Text', text: /next ping/ }))?.text ?? 'NOTHING').toMatch(/next ping\s+\d\d:\d\d \(in 0[45]:\d\d\) if the idlest session stays idle/)
  await ui.unmount()
})

test('keep-warm with a failed ping says so, and with nothing due says that', async ($, on) => {
  const nowS = Date.now() / 1000
  const { clock } = engine(on, { ...IDLE, keepWarm: { sessions: 1, pinged: 1, sent: 3, replied: 2, lastAt: nowS - 60, nextAt: null } })
  await $.session.start({ cwd: 'C:\\work\\shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Keep-warm/ }))?.text ?? 'NOTHING').toContain('1 open session · 0 warm from use, 1 needed a ping')
  expect((await ui.find({ type: 'Text', text: /pings, 1 h/ }))?.text ?? 'NOTHING').toContain('3 (2 ok, 1 FAILED)')
  expect((await ui.find({ type: 'Text', text: /next ping/ }))?.text ?? 'NOTHING').toContain('none due')
  await ui.unmount()
})

test('without the keep-warm plugin there is no keep-warm section', async ($, on) => {
  const { clock } = engine(on, { ...IDLE, keepWarm: null })
  await $.session.start({ cwd: '/work/shop', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Keep-warm/ })).toBeUndefined()
  await ui.unmount()
})

test('on Windows the data reader is started with pythonw, so no console window flashes on each poll', async ($, on) => {
  const started: string[] = []
  on('command.register', () => ({ value: { command: 'landing-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: 'C:\\work\\shop' }))
  on('process.run', (_, e) => {
    started.push(e.argv.join(' '))
    const isProbe = e.argv.includes('-c')
    return { value: { exitCode: 0, stdout: isProbe ? '' : JSON.stringify(IDLE), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const clock = mock.clock(on, { now: NOW * 1000 })
  await $.session.start({ cwd: 'C:\\work\\shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  expect(started[0]).toMatch(/^pythonw -c .*os\.name == 'nt'/)
  expect(started[1]).toMatch(/^pythonw -I .*snapshot\.py --repo C:\\work\\shop$/)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Queue/ }))?.text ?? 'NOTHING').toContain('Queue (0)')
  await ui.unmount()
})

test('the data reader is started with whichever Python this machine has', async ($, on) => {
  // No pythonw (Linux), or it said this is not Windows (macOS); python3 is the Windows shortcut that
  // fails; python works. Every other call is answered as usual.
  const started: string[] = []
  on('command.register', () => ({ value: { command: 'landing-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: 'C:\\work\\shop' }))
  on('process.run', (_, e) => {
    started.push(e.argv.join(' '))
    const ok = e.argv[0] === 'python'
    const isProbe = e.argv.includes('-c')
    return { value: { exitCode: ok ? 0 : 9009, stdout: ok && !isProbe ? JSON.stringify(IDLE) : '', stderr: ok ? '' : 'Python was not found', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const clock = mock.clock(on, { now: NOW * 1000 })
  await $.session.start({ cwd: 'C:\\work\\shop', surface: 'vscode', isInteractive: true })
  await clock.settle()
  expect(started[0]).toContain('pythonw -c')
  expect(started[1]).toContain('python3 -c')
  expect(started[2]).toContain('python -c')
  expect(started[3]).toMatch(/^python -I .*snapshot\.py --repo C:\\work\\shop$/)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /Queue/ }))?.text ?? 'NOTHING').toContain('Queue (0)')
  await ui.unmount()
})
