/**
 * The plain way to use the kit: start it, open sessions, ask them things.
 *
 * ```ts
 * const kit = await createKit({ identity: { name: 'my-agent' }, persona: 'You are my-agent, …' })
 * const session = await kit.session()
 * const reply = await session.ask('What is in this directory?')
 * console.log(reply.text)
 * await kit.close()
 * ```
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { start, type StartOptions } from './boot.ts'
import { configure, identity } from './identity.ts'
import { loadServicePlan, type ServicePlan } from './services.ts'

/** A model on a provider route (`deepseek-official`, `anthropic`, `openai`, or a saved service's route). */
export interface Route { readonly provider: string; readonly model: string }

/**
 * The model new sessions start with: `<PREFIX>_PROVIDER` / `<PREFIX>_MODEL` win; else the service that last worked; else DeepSeek.
 */
export function defaultRoute(services: ServicePlan, env: NodeJS.ProcessEnv = process.env): Route {
  const { envPrefix } = identity()
  return {
    provider: env[`${envPrefix}_PROVIDER`] ?? services.start?.provider ?? 'deepseek-official',
    model: env[`${envPrefix}_MODEL`] ?? services.start?.model ?? 'deepseek-v4-flash',
  }
}

/** A key the built-in routes can use is there, or a service was saved. */
export function hasWayIn(plan: ServicePlan, env: NodeJS.ProcessEnv = process.env): boolean {
  if (plan.rows.length > 0) return true
  return ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].some(name => (env[name] ?? '').trim() !== '')
}

/** The live sessions, by id, as the host's seams hand them out. */
export type Handles = Map<string, { agent: any; dispose?: () => Promise<void> }>

/**
 * The seams the harness expects its face to provide: the face owns the sessions. Pass the result as `prepare`
 * (or call it from yours).
 * @param handles - filled with every session created or resumed.
 * @param chosen - the route a new session starts on.
 */
export function sessionSeams(handles: Handles, chosen: () => Route): (host: any) => void {
  return (host) => {
    // The schedule runtime creates and finds sessions through this seam.
    host.provide('sessionController', {
      async create(request: { sessionId?: string; cwd?: string; fork?: { seed: unknown[]; inherited: number; parent: string } }) {
        const sessionId = request.sessionId ?? `s-${Date.now()}`
        const handle = await host.agents.create({
          sessionId: brandString<SessionId>(sessionId),
          meta: { cwd: request.cwd ?? process.cwd(), ...request.fork === undefined ? {} : { isSeeded: true, parentSession: brandString<SessionId>(request.fork.parent) } },
          ...request.fork === undefined ? {} : { seed: request.fork.seed, inheritedEventCount: request.fork.inherited },
          agentOptions: { ...chosen() },
        })
        handles.set(sessionId, handle)
        return { sessionId }
      },
      async resume(sessionId: string) {
        const handle = await host.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId), agentOptions: { ...chosen() } })
        handles.set(sessionId, handle)
        return { sessionId }
      },
      async resolveAgent(sessionId: string) {
        const handle = handles.get(sessionId)
        return handle === undefined ? { error: new Error(`unknown session ${sessionId}`) } : { agent: handle.agent }
      },
    })
    host.on('schedule/resolve-agent', async (sessionId: string, next: () => Promise<unknown>) => handles.get(sessionId)?.agent ?? next())
    host.provide('sdkSessionActivation', { ready: true })
  }
}

/**
 * Whether this machine has no usable sandbox backend (no bubblewrap or Landlock). The model would fail its first
 * command and then ask to escalate; `Kit.session` then runs the session unconfined (autopilot still refuses dangerous commands).
 */
export async function sandboxMissing(ctx: any, agent: any): Promise<boolean> {
  const policy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
  if (policy === undefined || policy.mode === 'danger-full-access') return false
  try {
    await ctx.get('sandbox').confine(['true'], policy)
    return false
  } catch (error) {
    return (error as { code?: string }).code === 'SANDBOX_UNAVAILABLE' || String(error).includes('SANDBOX_UNAVAILABLE')
  }
}

const zone = ((): string | undefined => {
  try { return canonicalClientTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone ?? '') } catch { return undefined }
})()

/** The source of what the person types, with this machine's time zone so that "tomorrow at 9" means here. */
export function userSource(): { kind: 'user' } {
  return (zone === undefined ? { kind: 'user' } : { kind: 'user', clientTimeZone: zone }) as { kind: 'user' }
}

/** How one `ask` ended. */
export type ReplyStatus = 'completed' | 'error' | 'max-tokens' | 'aborted'

export interface Reply {
  readonly status: ReplyStatus
  /** What each turn of the answer ended by saying, joined. */
  readonly text: string
  readonly error?: string
  readonly usage: { requests: number; input: number; cached: number; output: number }
  readonly toolCalls: number
  readonly toolErrors: number
  /** What the kit's plugins had to say about the work (the evidence check). */
  readonly notes: readonly string[]
}

/** One event of a session, as the runtime records it (`assistant/message`, `tool/call`, `tool/result`, `turn/end`, …). */
export interface SessionEvent { readonly type: string; readonly data: any }

const textOf = (content: unknown): string => Array.isArray(content)
  ? content.map(b => (b !== null && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('')
  : typeof content === 'string' ? content : ''

/** What an answer amounts to, read off the session's events as they go by. */
class Tally {
  private readonly turns: string[] = []
  private current = ''
  status: ReplyStatus = 'completed'
  error: string | undefined
  toolCalls = 0
  toolErrors = 0
  readonly usage = { requests: 0, input: 0, cached: 0, output: 0 }
  readonly notes: string[] = []

  event({ type, data }: SessionEvent): void {
    if (type === 'assistant/message') {
      const text = textOf(data.message?.content).trim()
      if (text !== '') this.current = text
      const u = data.usage
      if (u !== undefined) {
        this.usage.requests++
        this.usage.input += u.inputTokens ?? 0
        this.usage.cached += u.cacheReadTokens ?? 0
        this.usage.output += u.outputTokens ?? 0
      }
    } else if (type === 'tool/call') {
      this.toolCalls++
    } else if (type === 'tool/result' && data.message?.isError === true) {
      this.toolErrors++
    } else if (type === 'turn/end') {
      if (this.current !== '') this.turns.push(this.current)
      this.current = ''
      // the last turn decides: an earlier failure the answer recovered from is not the outcome
      const kind = data.reason?.kind
      this.status = kind === 'error' || kind === 'max-tokens' || kind === 'aborted' ? kind : 'completed'
      this.error = kind === 'error' ? data.reason.error?.message ?? 'the model call failed' : undefined
    }
  }

  reply(): Reply {
    return {
      status: this.status,
      text: [...this.turns, ...this.current === '' ? [] : [this.current]].join('\n\n'),
      ...this.error === undefined ? {} : { error: this.error },
      usage: { ...this.usage }, toolCalls: this.toolCalls, toolErrors: this.toolErrors, notes: [...this.notes],
    }
  }
}

/** An approval the autopilot left open: a tool call the rules did not recognise. */
export interface ApprovalRequest { readonly toolName: string; readonly reason?: string; readonly callId?: string }
export type ApprovalAnswer = 'allowed-once' | 'rejected'

export interface KitOptions extends StartOptions {
  /** The route sessions start on. Default: `defaultRoute` of the saved services. */
  readonly route?: Route
  /**
   * Answers an approval the autopilot left open. Default: refuse, since nobody may be there to ask.
   * Not called at all with the autopilot at `full` (the default), which refuses only what is dangerous.
   */
  readonly approve?: (request: ApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>
}

export interface SessionOptions {
  /** The directory the session works in. Default: the process's. */
  readonly cwd?: string
  /** Another route for this session. */
  readonly route?: Route
  /** Continue a saved session by its id instead of starting one. */
  readonly resume?: string
}

export interface Session {
  readonly id: string
  /** The runtime's agent behind the session, for what this interface does not cover. */
  readonly agent: any
  /**
   * Send a message and wait until the agent is done with it: the model, its tools, its subagents and the evidence check.
   * @param signal - aborting it stops the work; the reply then says `aborted`.
   */
  ask(text: string, options?: { signal?: AbortSignal }): Promise<Reply>
  /** Every event of the session as it is recorded. @returns a function that stops listening. */
  on(listener: (event: SessionEvent) => void): () => void
  /** Stop what the agent is doing. */
  cancel(): void
  close(): Promise<void>
}

export interface Kit {
  /** The root context of the runtime, for everything else (`ctx.get('llm')`, `ctx.get('mcpManager')`, …). */
  readonly ctx: Context
  /** The services read when the kit started, with their warnings. */
  readonly services: ServicePlan
  session(options?: SessionOptions): Promise<Session>
  /** Close every session and stop the runtime. */
  close(): Promise<void>
}

/**
 * Start the runtime with the application's composition and get a handle to open sessions with.
 * @throws when no model service can be reached at all (no key, no saved service).
 */
export async function createKit(options: KitOptions = {}): Promise<Kit> {
  if (options.identity !== undefined) configure(options.identity)
  // read once, after the application named itself: the services file is in its home
  const plan: ServicePlan = options.services ?? loadServicePlan()
  if (!hasWayIn(plan)) throw new Error('no model service: set DEEPSEEK_API_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY), or save a service')
  const handles: Handles = new Map()
  let route: Route = options.route ?? defaultRoute(plan)
  const seams = sessionSeams(handles, () => route)
  const { identity: _named, ...rest } = options
  const ctx: any = await start({ ...rest, services: plan, prepare: async (host) => { seams(host); await options.prepare?.(host) } })

  const listeners = new Map<string, Set<(event: SessionEvent) => void>>()
  const tallies = new Map<string, Tally>()
  /** every session's subagents still running, its own and theirs, by the session's id */
  const running = new Map<string, Set<string>>()
  /** the session each running subagent belongs to, recorded when it starts (its parent may end first) */
  const rootOf = new Map<string, string>()
  ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
    const id = String(session.id)
    tallies.get(id)?.event(event)
    for (const listener of listeners.get(id) ?? []) listener(event)
  })
  ctx.on('kit/note', (note: { session: string; text: string }) => { tallies.get(note.session)?.notes.push(note.text) })
  ctx.on('subagent/start', (info: { id: string; parentSessionId: string }) => {
    const parent = String(info.parentSessionId)
    const root = rootOf.get(parent) ?? parent
    rootOf.set(String(info.id), root)
    running.get(root)?.add(String(info.id))
  })
  ctx.on('subagent/end', (info: { id: string }) => {
    const root = rootOf.get(String(info.id))
    if (root !== undefined) running.get(root)?.delete(String(info.id))
    rootOf.delete(String(info.id))
  })
  ctx.on('approval/request', async (request: ApprovalRequest) => options.approve === undefined ? 'rejected' : options.approve(request))

  // sessions are made one at a time: the route a new one starts on is read through the seam while it is made
  let making: Promise<unknown> = Promise.resolve()
  const make = (opts: SessionOptions): Promise<string> => {
    const next = making.then(async () => {
      const was = route
      route = opts.route ?? was
      try {
        return opts.resume !== undefined
          ? (await ctx.get('sessionController').resume(opts.resume)).sessionId as string
          : (await ctx.get('sessionController').create({ sessionId: `s-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, cwd: opts.cwd ?? process.cwd() })).sessionId as string
      } finally {
        route = was
      }
    })
    making = next.catch(() => {})
    return next
  }

  const session = async (opts: SessionOptions = {}): Promise<Session> => {
    const id = await make(opts)
    const handle = handles.get(id) as { agent: any; dispose?: () => Promise<void> }
    const agent = handle.agent
    if (await sandboxMissing(ctx, agent)) ctx.get('permissionPresets').set(agent.session, 'danger-full-access')
    running.set(id, new Set())
    const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    let asking = false
    return {
      id,
      agent,
      async ask(text, { signal } = {}) {
        if (asking) throw new Error('this session is still answering the previous message: await it, or open another session')
        asking = true
        const tally = new Tally()
        tallies.set(id, tally)
        const cancel = (): void => { agent.cancel({ kind: 'user' }) }
        signal?.addEventListener('abort', cancel, { once: true })
        const stopped = (): boolean => signal?.aborted === true
        try {
          if (!stopped()) {
            agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: userSource() }))
            // done when the model, the evidence check and every subagent are
            for (;;) {
              await agent.whenIdle()
              await ctx.get('kitEvidence')?.settled(id)
              if (stopped()) break
              if (agent.status !== 'idle') continue
              if ((running.get(id)?.size ?? 0) > 0) { await sleep(200); continue }
              break
            }
          }
          const reply = tally.reply()
          return stopped() ? { ...reply, status: 'aborted' } : reply
        } finally {
          asking = false
          signal?.removeEventListener('abort', cancel)
          if (tallies.get(id) === tally) tallies.delete(id)
        }
      },
      on(listener) {
        const set = listeners.get(id) ?? new Set()
        set.add(listener)
        listeners.set(id, set)
        return () => { set.delete(listener) }
      },
      cancel() { agent.cancel({ kind: 'user' }) },
      async close() {
        listeners.delete(id)
        running.delete(id)
        handles.delete(id)
        await handle.dispose?.().catch(() => {})
      },
    }
  }

  return {
    ctx,
    services: plan,
    session,
    async close() {
      for (const handle of handles.values()) await handle.dispose?.().catch(() => {})
      handles.clear()
      await ctx.get('sessionPersistence')?.flush()
      await ctx.fiber.dispose()
    },
  }
}
