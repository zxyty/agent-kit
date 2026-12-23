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
import { workFolder } from './workplace.ts'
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
          meta: { cwd: request.cwd ?? workFolder(), ...request.fork === undefined ? {} : { isSeeded: true, parentSession: brandString<SessionId>(request.fork.parent) } },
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

/**
 * How one `ask` ended. `empty`: the model finished without a word (it may have called tools) — see `KitOptions.retryEmpty`.
 */
export type ReplyStatus = 'completed' | 'empty' | 'error' | 'max-tokens' | 'aborted'

export interface Reply {
  readonly status: ReplyStatus
  /** Everything the model said in words while answering, in order: each step's text, across turns. */
  readonly messages: readonly string[]
  /** `messages` joined by blank lines. */
  readonly text: string
  readonly error?: string
  readonly usage: { requests: number; input: number; cached: number; output: number }
  readonly toolCalls: number
  readonly toolErrors: number
  /** What the kit's plugins had to say about the work (the evidence check). */
  readonly notes: readonly string[]
}

/**
 * One event of a session. Most are as the runtime records them (`user/message`, `assistant/message`, `tool/call`,
 * `tool/result`, `turn/end`, `session/title`, …). Three are live only, never recorded:
 * - `assistant/start` `{ turn, step, attempt }`: a model request begins; a new attempt of the same turn and step
 *   (a retry) replaces what the earlier one streamed;
 * - `assistant/delta` `{ turn, step, attempt, kind: 'text' | 'reasoning', text }`: the next piece of it;
 * - `question` `{ id, questions }`: the model asks the person (`ask_user_question`); see `Session.onQuestion`.
 */
export interface SessionEvent { readonly type: string; readonly data: any }

const textOf = (content: unknown): string => Array.isArray(content)
  ? content.map(b => (b !== null && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('')
  : typeof content === 'string' ? content : ''

/** A model call that ended with nothing in it, as the runtime words it. */
const NO_CONTENT = /no content|empty (?:response|reply|completion)|returned nothing/i

/** What an answer amounts to, read off the session's events as they go by. */
class Tally {
  readonly messages: string[] = []
  status: ReplyStatus = 'completed'
  error: string | undefined
  toolCalls = 0
  toolErrors = 0
  readonly usage = { requests: 0, input: 0, cached: 0, output: 0 }
  readonly notes: string[] = []
  /** what spoke last in the turn: the model, or a tool (the model was not asked again: the tool ended the turn) */
  private last: 'model' | 'tool' | undefined
  private endedByTool = false

  event({ type, data }: SessionEvent): void {
    if (type === 'assistant/message') this.last = 'model'
    else if (type === 'tool/result') this.last = 'tool'
    if (type === 'assistant/message') {
      const text = textOf(data.message?.content).trim()
      if (text !== '') this.messages.push(text)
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
      this.endedByTool = this.last === 'tool'
      this.last = undefined
      // the last turn decides: an earlier failure the answer recovered from is not the outcome
      const kind = data.reason?.kind
      this.status = kind === 'error' || kind === 'max-tokens' || kind === 'aborted' ? kind : 'completed'
      this.error = kind === 'error' ? data.reason.error?.message ?? 'the model call failed' : undefined
    }
  }

  /** Nothing was said: a completed turn without text, or the model call refused as having no content. */
  get empty(): boolean {
    // a turn a tool ended (concludeTurn) is silent by design
    return this.messages.length === 0 && ((this.status === 'completed' && !this.endedByTool) || (this.status === 'error' && NO_CONTENT.test(this.error ?? '')))
  }

  reply(): Reply {
    return {
      status: this.empty ? 'empty' : this.status,
      messages: [...this.messages],
      text: this.messages.join('\n\n'),
      ...this.error === undefined ? {} : { error: this.error },
      usage: { ...this.usage }, toolCalls: this.toolCalls, toolErrors: this.toolErrors, notes: [...this.notes],
    }
  }
}

/** An approval the autopilot left open: a tool call the rules did not recognise. */
export interface ApprovalRequest { readonly toolName: string; readonly reason?: string; readonly callId?: string }
export type ApprovalAnswer = 'allowed-once' | 'rejected'

/** One question of an `ask_user_question` call. */
export interface QuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** The model asking the person. Answer every question by id. */
export interface Question {
  /** Pass it to `Session.answer`. The tool call's id when there is one. */
  readonly id: string
  readonly questions: readonly QuestionItem[]
  /** Aborted when the question no longer needs an answer (the turn was stopped). */
  readonly signal: AbortSignal
}

/** The answer to one question: the labels chosen, and/or free text. */
export interface Answer { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }

export interface KitOptions extends StartOptions {
  /** The route sessions start on. Default: `defaultRoute` of the saved services. */
  readonly route?: Route
  /**
   * Answers an approval the autopilot left open. Default: refuse, since nobody may be there to ask.
   * Not called at all with the autopilot at `full` (the default), which refuses only what is dangerous.
   */
  readonly approve?: (request: ApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>
  /**
   * When an answer comes back without a word (`status: 'empty'`), ask once more with this message (`true`: a short
   * request to answer in words). The second answer is the reply; its usage is added to the first. Default: no.
   */
  readonly retryEmpty?: boolean | string
  /** What of a message the session title is made from: return the text without the application's own markup. */
  readonly titleText?: (text: string) => string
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
   * One at a time per session: a second `ask` before the first settles is refused.
   * @param signal - aborting it stops the work; the reply then says `aborted`.
   */
  ask(text: string, options?: { signal?: AbortSignal }): Promise<Reply>
  /** Every event of the session, recorded and live (see {@link SessionEvent}). @returns a function that stops listening. */
  on(listener: (event: SessionEvent) => void): () => void
  /**
   * Take the model's questions (`ask_user_question`). Return the answers, or return nothing and call `answer` later
   * (when the person replies); `ask()` stays pending meanwhile. Without a handler, the tool tells the model nobody can
   * be asked, and the model goes on. @returns a function that removes the handler.
   */
  onQuestion(handler: (question: Question) => readonly Answer[] | void | Promise<readonly Answer[] | void>): () => void
  /** Answer a question `onQuestion` was given. @returns false when it is no longer waiting. */
  answer(id: string, answers: readonly Answer[]): boolean
  /** The session's title: the runtime's (made from the first messages), or the one set. */
  title(): string | undefined
  /** Name the session; automatic titles stop replacing it. */
  setTitle(title: string): void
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

/** What `retryEmpty: true` asks. */
const ANSWER_IN_WORDS = 'You finished without saying anything. Answer my previous message in words.'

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
  if (options.titleText !== undefined) ctx.get('sessionTitle')?.setInputFilter?.(options.titleText)

  const listeners = new Map<string, Set<(event: SessionEvent) => void>>()
  const emit = (id: string, event: SessionEvent): void => { for (const listener of listeners.get(id) ?? []) listener(event) }
  const tallies = new Map<string, Tally>()
  /** every session's subagents still running, its own and theirs, by the session's id */
  const running = new Map<string, Set<string>>()
  /** the session each running subagent belongs to, recorded when it starts (its parent may end first) */
  const rootOf = new Map<string, string>()
  ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
    const id = String(session.id)
    tallies.get(id)?.event(event)
    emit(id, event)
  })
  // the model's words as they come: which turn and step each attempt is, then its pieces
  const attempts = new Map<string, { turn: number; step: number }>()
  ctx.on('agent/assistant-stream', ({ agent, frame }: { agent: any; frame: any }) => {
    const id = String(agent?.session?.id)
    if (!listeners.has(id)) return
    if (frame.type === 'start') {
      attempts.set(String(frame.attemptId), { turn: frame.turn, step: frame.step })
      emit(id, { type: 'assistant/start', data: { turn: frame.turn, step: frame.step, attempt: String(frame.attemptId) } })
    } else if (frame.type === 'chunk') {
      const chunk = frame.chunk
      const kind = chunk?.type === 'text-delta' ? 'text' : chunk?.type === 'reasoning-delta' ? 'reasoning' : undefined
      if (kind === undefined) return
      const at = attempts.get(String(frame.attemptId))
      emit(id, { type: 'assistant/delta', data: { turn: at?.turn, step: at?.step, attempt: String(frame.attemptId), kind, text: chunk.text } })
    } else if (frame.type === 'end') {
      attempts.delete(String(frame.attemptId))
    }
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

  // the model's questions go to the session's handler; without one, to the runtime's next answerer (none: the tool says so)
  type Waiting = { resolve: (answers: readonly Answer[]) => void; reject: (error: Error) => void; questions: readonly QuestionItem[] }
  const askers = new Map<string, Set<(question: Question) => readonly Answer[] | void | Promise<readonly Answer[] | void>>>()
  const waiting = new Map<string, Map<string, Waiting>>()
  let asked = 0
  ctx.on('user-questions/request', async (request: { questions: QuestionItem[]; agent?: any; signal?: AbortSignal; wait?: { callId: string } }, next: () => Promise<unknown>) => {
    const id = request.agent?.session?.id === undefined ? undefined : String(request.agent.session.id)
    const handlers = id === undefined ? undefined : askers.get(id)
    if (id === undefined || handlers === undefined || handlers.size === 0) return next()
    const qid = request.wait?.callId === undefined ? `q${++asked}` : String(request.wait.callId)
    const signal = request.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const list = waiting.get(id) ?? new Map<string, Waiting>()
    waiting.set(id, list)
    const answered = new Promise<readonly Answer[]>((resolve, reject) => {
      const withdrawn = (): void => { settle(); reject(signal.reason ?? new Error('the question was withdrawn')) }
      // settled once, whichever comes first: an answer, a handler failing, the question withdrawn
      const settle = (): void => { list.delete(qid); signal.removeEventListener('abort', withdrawn) }
      list.set(qid, {
        questions: request.questions,
        resolve: answers => { settle(); resolve(answers) },
        reject: error => { settle(); reject(error) },
      })
      signal.addEventListener('abort', withdrawn, { once: true })
    })
    const question: Question = { id: qid, questions: request.questions, signal }
    emit(id, { type: 'question', data: { id: qid, questions: request.questions } })
    for (const handler of handlers) {
      // a handler that throws or rejects ends the question with its error: the tool reports it, the model goes on
      void Promise.resolve().then(() => handler(question)).then(
        answers => { if (answers !== undefined) answerFor(id, qid, answers) },
        error => { list.get(qid)?.reject(error instanceof Error ? error : new Error(String(error))) },
      )
    }
    const answers = await answered
    return { answers: answers.map(a => ({ id: a.id, selected: [...a.selected], ...a.custom === undefined ? {} : { custom: a.custom } })) }
  })
  const answerFor = (id: string, qid: string, answers: readonly Answer[]): boolean => {
    const entry = waiting.get(id)?.get(qid)
    if (entry === undefined) return false
    entry.resolve(answers)
    return true
  }

  // sessions are made one at a time: the route a new one starts on is read through the seam while it is made
  let making: Promise<unknown> = Promise.resolve()
  const make = (opts: SessionOptions): Promise<string> => {
    const next = making.then(async () => {
      const was = route
      route = opts.route ?? was
      try {
        return opts.resume !== undefined
          ? (await ctx.get('sessionController').resume(opts.resume)).sessionId as string
          : (await ctx.get('sessionController').create({ sessionId: `s-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, cwd: opts.cwd ?? workFolder() })).sessionId as string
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
    listeners.set(id, listeners.get(id) ?? new Set())
    const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    let asking = false
    /** Send one message and wait for everything it set going. */
    const turn = async (text: string, stopped: () => boolean): Promise<void> => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: userSource() }))
      for (;;) {
        await agent.whenIdle()
        await ctx.get('kitEvidence')?.settled(id)
        if (stopped()) return
        if (agent.status !== 'idle') continue
        if ((running.get(id)?.size ?? 0) > 0) { await sleep(200); continue }
        return
      }
    }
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
          if (!stopped()) await turn(text, stopped)
          const retry = options.retryEmpty === true ? ANSWER_IN_WORDS : typeof options.retryEmpty === 'string' ? options.retryEmpty : undefined
          if (retry !== undefined && !stopped() && tally.empty) await turn(retry, stopped)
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
      onQuestion(handler) {
        const set = askers.get(id) ?? new Set()
        set.add(handler)
        askers.set(id, set)
        return () => { set.delete(handler) }
      },
      answer(qid, answers) {
        if (answerFor(id, qid, answers)) return true
        // a timed question the tool already gave up waiting for: its answer comes in as the next message
        try {
          return ctx.get('userQuestions')?.answer(agent, qid, { answers: answers.map(a => ({ id: a.id, selected: [...a.selected], ...a.custom === undefined ? {} : { custom: a.custom } })) }) === true
        } catch {
          return false
        }
      },
      title() {
        const title = ctx.get('sessionTitle')?.get(agent.session)?.title
        return typeof title === 'string' ? title : undefined
      },
      setTitle(title) {
        const titles = ctx.get('sessionTitle')
        if (titles === undefined) throw new Error('session titles are not kept: the session-title plugin is disabled')
        titles.rename(agent.session, title)
      },
      cancel() { agent.cancel({ kind: 'user' }) },
      async close() {
        listeners.delete(id)
        askers.delete(id)
        waiting.delete(id)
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
