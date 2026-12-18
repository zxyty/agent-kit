/**
 * The evidence gate as a plugin of the harness. When a turn of a session ends and it changed files, the model in use is asked what
 * kind of change it was and which of the turn's commands were checks; if no check ran after the last edit, the model is asked once
 * (as the harness, not as the person) to run one or say plainly it is not verified. The person is told what there is, either way:
 * the verdict goes out as the `kit/note` event, for whichever face is showing the session.
 *
 * Never blocks: no answer from the judge, an error, or the person typing something else — the turn is simply done.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as os from 'node:os'
import * as path from 'node:path'
import { logFromEvents, textOf, underAny, type Ev } from './collect.ts'
import { HARNESS_MARK } from './evidence.ts'
import { runEvidenceGate } from './gate.ts'
import { makeEvidenceJudge, type Ask } from './judge.ts'

export { HARNESS_MARK } from './evidence.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** A line from a plugin for the person watching the session. */
    'kit/note'(note: { readonly session: string; readonly text: string }): void
  }
}

export const name = 'kit-evidence'
export const inject = ['agents', 'llm']

export interface Config {
  /** `off` leaves the gate out (also `<PREFIX>_EVIDENCE=off`). */
  enabled?: boolean
  /** The application's home directory: what the model writes there (its memory notes) is not the work. Default `~/.agent-kit`. */
  home?: string
  /** Prefix of `<PREFIX>_EVIDENCE` and `<PREFIX>_MEMORY_DIR`. Default `AGENT_KIT`. */
  envPrefix?: string
}

const JUDGE_TIMEOUT_MS = 30_000

export function apply(ctx: Context, config: Config = {}): void {
  const prefix = config.envPrefix ?? 'AGENT_KIT'
  const home = config.home ?? path.join(os.homedir(), '.agent-kit')
  if (config.enabled === false || process.env[`${prefix}_EVIDENCE`] === 'off') return
  const c = ctx as any
  type Run = { stop: AbortController; waiter: ((completed: boolean) => void) | null; nudged: boolean }
  const running = new Map<string, Run>()
  const checks = new Map<string, Promise<void>>()
  // for a face that exits when the work is done: the check runs after the turn it checks
  c.provide('kitEvidence', { settled: (session: string): Promise<void> => checks.get(session) ?? Promise.resolve() })

  const askFor = (agent: Agent): Ask => async (system, prompt, signal) => {
    const route = (agent as any).model.current() as { provider: string; model: string } | undefined
    if (route === undefined) return null
    let out = ''
    const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS)
    const stream = c.llm.stream({
      provider: route.provider, model: route.model, system, maxTokens: 2000, temperature: 0,
      messages: [createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })],
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    }) as AsyncIterable<{ type: string; text?: string }>
    for await (const chunk of stream) if (chunk.type === 'text-delta') out += chunk.text ?? ''
    return out.trim() === '' ? null : out
  }

  // What happened since the person last spoke, kept as it goes by: the harness no longer offers a synchronous read of a live log.
  const turn = new Map<string, Ev[]>()
  ctx.on('session/event', (session: any, event: any) => {
    const id = String(session.id)
    if (session.header?.origin !== undefined) return                       // subagents and side conversations are not gated
    const d = event.data as { content?: unknown; source?: { kind?: string } } | undefined
    if (event.type === 'user/message' && d?.source?.kind === 'user' && !textOf(d.content).startsWith(HARNESS_MARK)) turn.set(id, [])
    else { const list = turn.get(id) ?? []; list.push(event as Ev); turn.set(id, list) }
    const run = running.get(id)
    if (event.type === 'turn/start') {
      // a turn the gate did not ask for is the person going on: the gate is done
      if (run !== undefined && !run.nudged) run.stop.abort()
      return
    }
    if (event.type !== 'turn/end') return
    const completed = (event.data as { reason?: { kind?: string } }).reason?.kind === 'completed'
    if (run?.waiter != null) { const w = run.waiter; run.waiter = null; w(completed); return }
    if (!completed || run !== undefined) return
    const agent = c.agents.get(session.id) as Agent | undefined
    if (agent === undefined) return
    // the application's home holds the model's memory notes: writing one is not a change to the work, and alone needs no check
    const cwd = String(session.header?.cwd ?? process.cwd())
    const own = underAny([home, process.env[`${prefix}_MEMORY_DIR`] ?? ''], cwd, path.basename(home))
    const snapshot = (): ReturnType<ReturnType<typeof logFromEvents>['snapshot']> => logFromEvents(turn.get(id) ?? [], own).snapshot()
    if (snapshot().edits.size === 0) return
    const mine: Run = { stop: new AbortController(), waiter: null, nudged: false }
    running.set(id, mine)
    const say = (text: string): void => { c.emit('kit/note', { session: id, text }) }
    checks.set(id, runEvidenceGate({
      log: { snapshot } as never,
      judge: makeEvidenceJudge({ ask: askFor(agent), workDir: cwd }),
      signal: mine.stop.signal,
      note: say,
      fix: prompt => new Promise<boolean>(resolve => {
        mine.nudged = true
        mine.waiter = done => { mine.nudged = false; resolve(done) }
        agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
      }),
    }).then(() => {}, (error: unknown) => { say(`(the evidence check did not finish: ${error instanceof Error ? error.message : String(error)})`) })
      .finally(() => { running.delete(id); checks.delete(id) }))
  })
}
