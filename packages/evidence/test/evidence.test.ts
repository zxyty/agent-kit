import { describe, expect, it } from 'vitest'
import { logFromEvents, turnEvents, underAny, type Ev } from '../src/collect.ts'
import { evaluate, formatEvidence, nudgeText, HARNESS_MARK, redactString } from '../src/evidence.ts'
import { runEvidenceGate } from '../src/gate.ts'
import { jsonIn, makeEvidenceJudge, describeChange } from '../src/judge.ts'

let seq = 0
let clock = 0
const ev = (type: string, data: unknown, at?: number): Ev => ({ type, seq: seq++, time: at ?? ++clock, data })
const user = (text: string): Ev => ev('user/message', { content: [{ type: 'text', text }], source: { kind: 'user' } })
const call = (id: string, name: string, args: unknown): Ev => ev('tool/call', { callId: id, name, arguments: JSON.stringify(args) })
const result = (id: string, at: number, meta?: unknown, over: { isError?: boolean; text?: string } = {}): Ev => ev('tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: over.text ?? 'ok' }], isError: over.isError === true }, ...meta === undefined ? {} : { meta } }, at)
const create = (at: number): Ev[] => [call('w', 'write', { file_path: 'calc.js', content: 'function add(a,b){\n  return a+b\n}\n' }), result('w', at, { operation: 'create', path: 'calc.js', diffs: [] })]
const run = (id: string, command: string, at: number, failed = false): Ev[] => [call(id, 'bash', { command }), result(id, at, undefined, failed ? { text: 'boom\n[exit code: 2]' } : {})]
const user0 = user('go')


describe('what a turn did, read from its calls', () => {
  it('leaves out the application\'s own files: a memory note is not the work', () => {
    const own = underAny(['/h/bh', '/m'], '/w/proj')
    const note = (id: string, file: string, at: number): Ev[] => [call(id, 'write', { file_path: file, content: 'x\n' }), result(id, at, { operation: 'create', path: file, diffs: [] })]
    const edit = (id: string, file: string, at: number): Ev[] => [call(id, 'edit', { file_path: file }), result(id, at, { operation: 'update', path: file, diffs: [{ path: file, oldText: 'a', newText: 'b' }] })]
    const snap = logFromEvents([...note('a', '/h/bh/projects/x/memory/deploy.md', 3), ...edit('b', '../../m/MEMORY.md', 4), ...note('c', 'src/a.ts', 5), ...note('d', '/h/bhx/a.ts', 6)], own).snapshot()
    expect([...snap.edits.keys()]).toEqual(['src/a.ts', '/h/bhx/a.ts'])
    expect(underAny(['/w'], '/w/proj')('/w/proj/a.ts')).toBe(false)
  })
  it('finds the edits and the commands, with how they ended', () => {
    const snap = logFromEvents(turnEvents([user0, ...create(5), ...run('r1', 'npm test', 9, true)])).snapshot()
    expect([...snap.edits.keys()]).toEqual(['calc.js'])
    expect(snap.lines.get('calc.js')).toBe(3)
    expect(snap.samples.get('calc.js')?.[0]).toBe('+ function add(a,b){')
    expect(snap.runs).toEqual([{ command: 'npm test', ok: false, at: 9 }])
  })
  it('counts only the turn now ending', () => {
    const events = [user0, ...create(5), user('next'), ...run('r', 'ls', 20)]
    expect(logFromEvents(turnEvents(events)).snapshot().edits.size).toBe(0)
  })
  it('ignores calls that have not finished, and the harness’s own nudge does not start a new turn', () => {
    expect(logFromEvents([...create(5), call('r', 'bash', { command: 'npm test' })]).snapshot().runs).toEqual([])
    const events = [user0, ...create(5), user(`${HARNESS_MARK}, not from the user.`), ...run('r', 'npm test', 9)]
    expect(logFromEvents(turnEvents(events)).snapshot().edits.size).toBe(1)
  })
})

describe('a look at the rendered result', () => {
  const shot = (at: number): Ev[] => [call('i', 'read_image', { file_path: '/tmp/shot.png' }), result('i', at)]
  it('is noted when read_image succeeded, and a failed look is not', () => {
    expect(logFromEvents(shot(5)).snapshot().images).toEqual([{ path: '/tmp/shot.png', at: 5 }])
    expect(logFromEvents([call('i', 'read_image', { file_path: '/x.png' }), result('i', 5, undefined, { isError: true })]).snapshot().images).toEqual([])
  })
  it('a change to what is seen needs the check AND a look after the last edit', () => {
    const snap = (events: Ev[]) => logFromEvents(events).snapshot()
    const checks = new Set(['npm test'])
    expect(evaluate(snap([...create(5), ...run('r', 'npm test', 9)]), ['ui'], checks).missing).toEqual(['image'])
    expect(evaluate(snap([...create(5), ...run('r', 'npm test', 9), ...shot(10)]), ['ui'], checks).missing).toEqual([])
    expect(evaluate(snap([...shot(2), ...create(5), ...run('r', 'npm test', 9)]), ['ui'], checks).missing).toEqual(['image'])
    expect(evaluate(snap([...create(5), ...run('r', 'npm test', 9)]), ['behavior'], checks).missing).toEqual([])
  })
})

describe('the verdict', () => {
  const snap = (events: Ev[]) => logFromEvents(events).snapshot()
  it('a check that ran after the last edit counts; one that ran before does not', () => {
    const after = evaluate(snap([...create(5), ...run('r', 'npm test', 9)]), ['behavior'], new Set(['npm test']))
    expect(after.missing).toEqual([])
    const before = evaluate(snap([...run('r', 'npm test', 3), ...create(5)]), ['behavior'], new Set(['npm test']))
    expect(before.missing).toEqual(['check'])
  })
  it('the last run of a check is the one that counts', () => {
    const r = evaluate(snap([...create(5), ...run('a', 'npm test', 6), ...run('b', 'npm test', 7, true)]), ['behavior'], new Set(['npm test']))
    expect(r.failed).toEqual(['npm test'])
    expect(r.missing).toEqual(['check'])
  })
  it('says what is missing, and tells the model once, as the harness', () => {
    const r = evaluate(snap(create(5)), ['behavior'], new Set())
    expect(formatEvidence(r)).toContain('⚠')
    expect(nudgeText(r).startsWith(HARNESS_MARK)).toBe(true)
  })
  it('blots out keys in what the judge reads', () => {
    expect(redactString('curl -H "Authorization: Bearer abc123def" sk-live-0123456789')).not.toMatch(/abc123def|0123456789/)
  })
})

describe('the judge', () => {
  it('reads JSON out of a model’s words', () => {
    expect(jsonIn('Sure: {"ui": false, "behavior": true} hope that helps')).toEqual({ ui: false, behavior: true })
    expect(jsonIn('[1, 3]')).toEqual([1, 3])
    expect(jsonIn('no json here')).toBeUndefined()
  })
  it('turns the answers into kinds and into the commands that are checks', async () => {
    const j = makeEvidenceJudge({ ask: async (_s, p) => (p.includes('shell commands') ? 'The checks: [2]' : '{"ui": false, "behavior": true}') })
    expect(await j.kinds([{ file: 'a.js', lines: 3 }])).toEqual(['behavior'])
    expect([...(await j.checks(['ls', 'npm test']))!]).toEqual(['npm test'])
  })
  it('tells the model that running the changed code counts as a check', async () => {
    let seen = ''
    await makeEvidenceJudge({ ask: async (_s, p) => { seen = p; return '[]' } }).checks(['node -e "console.log(add(2,3))"'])
    expect(seen).toContain('running the changed code itself')
    expect(seen).toContain('Listing files')
  })
  it('gives no verdict when the model cannot answer, never a guess', async () => {
    const dead = makeEvidenceJudge({ ask: async () => { throw new Error('offline') } })
    expect(await dead.kinds([{ file: 'a.js', lines: 3 }])).toBeNull()
    expect(await dead.checks(['npm test'])).toBeNull()
    expect(await makeEvidenceJudge({ ask: async () => 'what?' }).kinds([{ file: 'a.js', lines: 3 }])).toBeNull()
  })
  it('lists the changed files biggest first', () => {
    expect(describeChange([{ file: 'small', lines: 1 }, { file: 'big', lines: 90, sample: ['+ x'] }]).split('\n')).toEqual(['- big (90 lines)', '    + x', '- small (1 lines)'])
  })
})

describe('the gate', () => {
  const judge = makeEvidenceJudge({ ask: async (_s, p) => (p.includes('shell commands') ? '[1]' : '{"ui": false, "behavior": true}') })
  it('asks the model once for what is missing, then tells the person what there is', async () => {
    let items: Ev[] = [user0, ...create(5)]
    const log = { snapshot: () => logFromEvents(items).snapshot() } as never
    const said: string[] = []
    const nudges: string[] = []
    const r = await runEvidenceGate({
      log, judge, note: t => said.push(t),
      fix: async prompt => { nudges.push(prompt); items = [...items, ...run('r', 'npm test', 9)]; return true },
    })
    expect(r).toMatchObject({ asked: true, nudged: true })
    expect(nudges).toHaveLength(1)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('✓')
  })
  it('says nothing and asks nothing when no file was edited', async () => {
    const r = await runEvidenceGate({ log: { snapshot: () => logFromEvents([user0]).snapshot() } as never, judge, note: () => { throw new Error('no') }, fix: async () => { throw new Error('no') } })
    expect(r).toEqual({ asked: false, nudged: false, report: null })
  })
  it('a judge that cannot answer never blocks the turn', async () => {
    const dead = makeEvidenceJudge({ ask: async () => null })
    const r = await runEvidenceGate({ log: { snapshot: () => logFromEvents([user0, ...create(5)]).snapshot() } as never, judge: dead, note: () => { throw new Error('no') }, fix: async () => { throw new Error('no') } })
    expect(r.nudged).toBe(false)
  })
})

describe('what the model is told', () => {
  it('to render and look, with no limit on how it gets there', () => {
    const r = evaluate(logFromEvents(create(5)).snapshot(), ['ui'], new Set())
    expect(nudgeText(r)).toContain('read_image')
    expect(nudgeText(r)).not.toContain('Do NOT install')
  })
})
