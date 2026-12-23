/**
 * How one route addresses its service beyond a base URL and headers: query parameters every request carries (an
 * Azure-style `api-version`), the header the key travels in (Azure's `api-key`), and a deployment named in the
 * address that follows the model asked for (`…/openai/deployments/<model>`). pi-ai builds each request from
 * `Model.baseUrl` and hands it to the `fetch` it is given, so the route's addressing is applied there: the protocol
 * implementations stay as they are.
 *
 * The same place repairs a Chat Completions request a service refuses for one parameter (OpenAI's newer models and the
 * gateways and api-versions in front of them disagree on several): the 400 names the parameter, the body is changed in
 * the one way that error asks for and sent again, and the change is remembered for that address and model so later
 * requests go out already changed. An Anthropic Messages request is repaired the same way, for a gateway in front of
 * Claude that does not take a beta the client asks for (the `anthropic-beta` header, or a field only a beta allows).
 */

import { modelPrefersResponses, modelToolsNeedReasoningNone, type Refusal } from './protocol.ts'

/** The fetch pi-ai calls. */
export type RouteFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** The route facts this reads. */
export interface RouteAddressing {
  query?: Readonly<Record<string, string>>
  apiKeyHeader?: string
  keyless?: boolean
  deploymentFollowsModel?: boolean
}

const DEPLOYMENT = /^(.*\/deployments\/)([^/?#]+)\/?$/

/** The deployment an address names (`…/deployments/<name>`), if it does. */
export function deploymentOf(baseUrl: string): string | undefined {
  let path: string
  try { path = new URL(baseUrl).pathname } catch { return undefined }
  const m = DEPLOYMENT.exec(path)
  if (m === null) return undefined
  try { return decodeURIComponent(m[2] as string) } catch { return undefined }
}

/**
 * The fetch for one request on a route, or undefined when the route needs nothing beyond its base URL.
 * @param route - the route's addressing.
 * @param model - the model the request is for: its id, and the base URL its requests are built on.
 * @param base - the fetch to call in the end (tests pass their own).
 * @param observe - told of a refusal (400, 404, 405) the request ends with, after any repair: what decides whether the
 *   request moves to the other protocol (protocol.ts).
 */
/**
 * kit: what the request is for, beyond its address. `thinkingLevelMap` is the model's declared reasoning efforts (level →
 * the value sent, `null` = not offered): a repair never sends a value the model does not declare.
 */
export interface RouteModel { readonly id: string; readonly baseUrl: string; readonly thinkingLevelMap?: Readonly<Record<string, string | null | undefined>> }

/** kit: whether `reasoning_effort: 'none'` is a value the model takes; unknown (nothing declared) counts as yes. */
export function acceptsEffortNone(model: Pick<RouteModel, 'thinkingLevelMap'>): boolean {
  const map = model.thinkingLevelMap
  if (map === undefined) return true
  return Object.values(map).some(wire => wire === 'none')
}

export function routeFetch(route: RouteAddressing, model: RouteModel, base: RouteFetch = (i, n) => fetch(i, n), observe?: (refusal: Refusal) => void): RouteFetch {
  const sent = addressed(route, model, base)
  // `before`: what the refusals repaired on the way said. A service that first answered "use /v1/responses, or set
  // reasoning_effort to 'none'" and then refused 'none' has named the Responses API all the same.
  const told = async (response: Response, before: readonly string[] = []): Promise<Response> => {
    if (observe === undefined || (response.status !== 400 && response.status !== 404 && response.status !== 405)) return response
    const text = await response.text()
    observe({ status: response.status, text: [...before, text].join('\n') })
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    const kind = target.pathname.endsWith('/chat/completions') ? 'completions' : target.pathname.endsWith('/responses') ? 'responses' : target.pathname.endsWith('/v1/messages') ? 'messages' : undefined
    if (kind === undefined || typeof init?.body !== 'string' || (init.method ?? 'GET').toUpperCase() !== 'POST') return told(await sent(input, init))
    let body: Record<string, unknown>
    try { body = JSON.parse(init.body) as Record<string, unknown> } catch { return told(await sent(input, init)) }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return told(await sent(input, init))
    const id = typeof body.model === 'string' ? body.model : model.id
    const key = `${target.origin}${target.pathname}|${id}`
    const learned = LEARNED.get(key) ?? []
    const noneAccepted = acceptsEffortNone(model)
    for (const change of [...kind === 'completions' ? presumed(id, noneAccepted) : [], ...learned]) body = applyChange(body, change)
    // the betas travel outside the body: in a header, and in the address (`?beta=true`)
    let request: { input: string | URL | Request; init: RequestInit } = learned.includes('drop-betas') ? withoutBetas(input, init) : { input, init }
    const repaired: string[] = []
    const limit = kind === 'completions' ? ADAPTABLE : kind === 'responses' ? RESPONSES_ADAPTABLE : MESSAGES_ADAPTABLE
    for (let attempt = 0; ; attempt++) {
      const response = await sent(request.input, { ...request.init, body: JSON.stringify(body) })
      if (response.status !== 400 || attempt >= limit) return told(response, repaired)
      const text = await response.text()
      const fix = kind === 'completions' ? adaptForParamError(body, text, noneAccepted)
        : kind === 'responses' ? adaptResponsesForError(body, text)
          : adaptMessagesForError(body, text, betasIn(request.input, request.init))
      if (fix?.change === 'drop-betas') request = withoutBetas(request.input, request.init)
      if (fix === null) return told(new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }), repaired)
      repaired.push(text)
      body = fix.body
      remember(key, fix.change)
    }
  }
}

/** What a model is known to refuse on Chat Completions before it says so: the first request goes out without it. */
function presumed(model: string, noneAccepted = true): ParamChange[] {
  if (modelPrefersResponses(model)) return ['drop-temperature', 'drop-reasoning-effort-always']
  if (noneAccepted && modelToolsNeedReasoningNone(model)) return ['reasoning-effort-none']
  return []
}

/** The fetch that applies the route's addressing, or `base` itself when the route needs nothing beyond its base URL. */
function addressed(route: RouteAddressing, model: { id: string; baseUrl: string }, base: RouteFetch): RouteFetch {
  const query = Object.entries(route.query ?? {})
  const header = route.apiKeyHeader
  const rebase = route.deploymentFollowsModel === true ? deploymentRebase(model.baseUrl, model.id) : undefined
  if (query.length === 0 && header === undefined && rebase === undefined && route.keyless !== true) return base
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request?.url ?? String(input))
    if (rebase !== undefined && (url.pathname === rebase.from || url.pathname.startsWith(`${rebase.from}/`))) url.pathname = rebase.to + url.pathname.slice(rebase.from.length)
    for (const [k, v] of query) if (!url.searchParams.has(k)) url.searchParams.set(k, v)
    const headers = new Headers(request?.headers)
    for (const [k, v] of new Headers(init?.headers)) headers.set(k, v)
    if (route.keyless === true) for (const name of ['authorization', 'x-api-key']) headers.delete(name)
    let keyMoved = false
    if (header !== undefined) {
      const bearer = /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')
      if (bearer !== null) {
        headers.set(header, bearer[1] as string)
        headers.delete('authorization')
        keyMoved = true
      }
    }
    // Fetch drops Authorization on a redirect to another origin, but not a header of another name: a key moved into one
    // is never followed anywhere — the service is asked at the address the route names, or not at all.
    const redirect: RequestRedirect | undefined = keyMoved ? 'error' : undefined
    if (request === undefined) return base(url.toString(), { ...init, headers, ...redirect === undefined ? {} : { redirect } })
    return base(new Request(url.toString(), { method: request.method, headers, body: request.body, signal: init?.signal ?? request.signal, redirect: redirect ?? request.redirect, ...request.body === null ? {} : { duplex: 'half' } } as RequestInit))
  }
}

/** The path prefix to swap so a request reaches the deployment named like `model`; undefined when it already does. */
function deploymentRebase(baseUrl: string, model: string): { from: string; to: string } | undefined {
  let path: string
  try { path = new URL(baseUrl).pathname } catch { return undefined }
  const m = DEPLOYMENT.exec(path)
  if (m === null || /[/?#\s]/.test(model)) return undefined
  const named = m[2] as string
  let decoded: string
  try { decoded = decodeURIComponent(named) } catch { return undefined }
  if (decoded === model) return undefined
  const prefix = m[1] as string
  return { from: `${prefix}${named}`, to: `${prefix}${encodeURIComponent(model)}` }
}

/** One way a Chat Completions body is changed to suit a service that refused it. */
export type ParamChange = 'max_completion_tokens' | 'max_tokens' | 'drop-temperature' | 'drop-response-format' | 'reasoning-effort-none' | 'drop-reasoning-effort' | 'drop-reasoning-effort-always'
  // the Responses API
  | 'developer-to-instructions' | 'drop-stateless' | 'drop-reasoning-summary' | 'drop-reasoning' | 'drop-text-format' | 'drop-prompt-cache-key' | 'drop-max-output-tokens'
  // Anthropic Messages (a gateway in front of Claude)
  | 'drop-betas' | 'drop-block-binding' | 'drop-output-config' | 'drop-eager-input-streaming' | 'drop-defer-loading'
  // kit: the effort at the top of the request instead of in the conversation; thinking turned off the way the model asks
  | 'effort-to-top-level' | 'thinking-off-between-tools'

/** At most one retry per change `adaptForParamError` can make (the two token renames exclude each other). */
const ADAPTABLE = 5
/** The same for a Responses request: one per change `adaptResponsesForError` can make. */
const RESPONSES_ADAPTABLE = 8
/** The same for an Anthropic Messages request. */
const MESSAGES_ADAPTABLE = 7
/** What each address and model refused before (bounded: one entry per address and model actually used). */
const LEARNED = new Map<string, ParamChange[]>()
const MAX_LEARNED = 256

function remember(key: string, change: ParamChange): void {
  const list = LEARNED.get(key) ?? []
  // the token renames undo each other: the later one is what the service accepts
  const kept = list.filter(c => c !== change && !(isTokenRename(c) && isTokenRename(change)))
  if (!LEARNED.has(key) && LEARNED.size >= MAX_LEARNED) LEARNED.delete(LEARNED.keys().next().value as string)
  LEARNED.set(key, [...kept, change])
}

const isTokenRename = (c: ParamChange): boolean => c === 'max_tokens' || c === 'max_completion_tokens'

/** Forget what was learned (tests). */
export function forgetParamChanges(): void { LEARNED.clear() }

function without(body: Record<string, unknown>, field: string): Record<string, unknown> {
  const { [field]: _dropped, ...rest } = body
  return rest
}

function rename(body: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  if (body[from] === undefined) return body
  return { ...without(body, from), [to]: body[from] }
}

const hasTools = (body: Record<string, unknown>): boolean => Array.isArray(body.tools) && body.tools.length > 0

/** A change learned earlier, applied to a new body (a no-op where the body does not carry what it changes). */
function applyChange(body: Record<string, unknown>, change: ParamChange): Record<string, unknown> {
  switch (change) {
    case 'max_completion_tokens': return rename(body, 'max_tokens', 'max_completion_tokens')
    case 'max_tokens': return rename(body, 'max_completion_tokens', 'max_tokens')
    case 'drop-temperature': return without(body, 'temperature')
    case 'drop-response-format': return without(body, 'response_format')
    case 'reasoning-effort-none': return hasTools(body) ? { ...body, reasoning_effort: 'none' } : body
    case 'drop-reasoning-effort': return hasTools(body) ? body : without(body, 'reasoning_effort')
    case 'drop-reasoning-effort-always': return without(body, 'reasoning_effort')
    case 'developer-to-instructions': return developerToInstructions(body)
    case 'drop-stateless': return without(without(body, 'include'), 'store')
    case 'drop-reasoning-summary': return withoutSummary(body)
    case 'drop-reasoning': return without(body, 'reasoning')
    case 'drop-text-format': return without(body, 'text')
    case 'drop-prompt-cache-key': return without(without(without(body, 'prompt_cache_key'), 'prompt_cache_retention'), 'prompt_cache_options')
    case 'drop-max-output-tokens': return without(body, 'max_output_tokens')
    case 'drop-betas': return body
    case 'drop-block-binding': return withoutBlockBinding(body)
    case 'drop-output-config': return without(body, 'output_config')
    case 'drop-eager-input-streaming': return withoutToolField(body, 'eager_input_streaming')
    case 'drop-defer-loading': return withoutToolField(body, 'defer_loading')
    case 'effort-to-top-level': return effortAtTop(body)
    case 'thinking-off-between-tools': return thinkingOffBetweenTools(body)
  }
}

/**
 * The body changed in the one way a 400 asks for, or null when the error is not one of these. Pure.
 * - `max_tokens` refused (OpenAI's newer models): renamed `max_completion_tokens`;
 * - `max_completion_tokens` unknown (an older gateway or api-version): renamed back;
 * - `temperature` refused (reasoning models take only the default): dropped;
 * - `response_format` refused: dropped (whoever asked for structured output checks the answer anyway);
 * - function tools refused while reasoning is on ("Function tools with reasoning_effort are not supported for
 *   gpt-6-luna in /v1/chat/completions … set reasoning_effort to 'none'"): `reasoning_effort: 'none'`, which keeps the
 *   call on this API; when it already is, there is nothing more to do here;
 * - a bare `reasoning_effort` refused (a model without reasoning, an api-version before it): dropped — never on a
 *   call with tools that was only told `'none'` is not accepted, where dropping it brings the tools error back.
 */
export function adaptForParamError(body: Record<string, unknown>, errorText: string, noneAccepted = true): { body: Record<string, unknown>; change: ParamChange } | null {
  const msg = errorText.toLowerCase()
  if (msg === '') return null
  const unsupported = /unsupported|unrecognized|unknown|not supported|not permitted|invalid|extra inputs/.test(msg)
  if (body.max_tokens !== undefined && msg.includes('max_tokens') && msg.includes('max_completion_tokens')) return { body: rename(body, 'max_tokens', 'max_completion_tokens'), change: 'max_completion_tokens' }
  if (body.max_completion_tokens !== undefined && unsupported && msg.includes('max_completion_tokens')) return { body: rename(body, 'max_completion_tokens', 'max_tokens'), change: 'max_tokens' }
  if (body.temperature !== undefined && unsupported && msg.includes('temperature')) return { body: without(body, 'temperature'), change: 'drop-temperature' }
  if (body.response_format !== undefined && unsupported && /response_format|json_schema|structured output/.test(msg)) return { body: without(body, 'response_format'), change: 'drop-response-format' }
  if (hasTools(body) && msg.includes('function tools') && msg.includes('reasoning_effort')) {
    // kit: a model that does not offer 'none' is not sent it; the refusal stands and names the Responses API instead
    return body.reasoning_effort === 'none' || !noneAccepted ? null : { body: { ...body, reasoning_effort: 'none' }, change: 'reasoning-effort-none' }
  }
  if (hasTools(body) && body.reasoning_effort === 'none' && msg.includes('reasoning_effort') && msg.includes("'none'")) return null
  if (body.reasoning_effort !== undefined && unsupported && msg.includes('reasoning_effort')) return { body: without(body, 'reasoning_effort'), change: 'drop-reasoning-effort' }
  return null
}

type Item = Record<string, unknown>

const textOf = (content: unknown): string => typeof content === 'string'
  ? content
  : Array.isArray(content) ? (content as Item[]).map(p => (typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n') : ''

const hasDeveloper = (body: Record<string, unknown>): boolean => Array.isArray(body.input) && (body.input as Item[]).some(i => i.role === 'developer')

/** `developer` items moved into `instructions`, for a service that takes only user, assistant and system roles. */
function developerToInstructions(body: Record<string, unknown>): Record<string, unknown> {
  if (!hasDeveloper(body)) return body
  const items = body.input as Item[]
  const moved = items.filter(i => i.role === 'developer').map(i => textOf(i.content))
  const instructions = [typeof body.instructions === 'string' ? body.instructions : '', ...moved].filter(Boolean).join('\n\n')
  return { ...body, input: items.filter(i => i.role !== 'developer'), ...instructions === '' ? {} : { instructions } }
}

function withoutSummary(body: Record<string, unknown>): Record<string, unknown> {
  const reasoning = body.reasoning
  if (reasoning === null || typeof reasoning !== 'object' || !('summary' in reasoning)) return body
  const { summary: _summary, ...rest } = reasoning as Item
  return Object.keys(rest).length > 0 ? { ...body, reasoning: rest } : without(body, 'reasoning')
}

/**
 * A Responses request changed in the one way a 400 asks for, or null. Pure. What gateways and accounts have refused:
 * the `developer` role; stateless replay (`include` of encrypted reasoning, `store`); reasoning summaries (gated on
 * some accounts) and then reasoning itself; native structured output; the prompt cache fields; a temperature (reasoning
 * models); the output cap.
 */
export function adaptResponsesForError(body: Record<string, unknown>, errorText: string): { body: Record<string, unknown>; change: ParamChange } | null {
  const msg = errorText.toLowerCase()
  if (msg === '') return null
  // checked first: a session would otherwise work for one message and fail on every later one
  if (hasDeveloper(body) && /developer|\brole\b/.test(msg)) return { body: developerToInstructions(body), change: 'developer-to-instructions' }
  if (!/unsupported|unrecognized|unknown|not supported|invalid|not allowed|not permitted|must be verified|extra inputs/.test(msg)) return null
  if ((body.include !== undefined || body.store !== undefined) && /encrypted_content|\binclude\b|\bstore\b/.test(msg)) return { body: applyChange(body, 'drop-stateless'), change: 'drop-stateless' }
  const reasoning = body.reasoning as Item | undefined
  if (reasoning !== null && typeof reasoning === 'object' && reasoning.summary !== undefined && msg.includes('summar')) return { body: withoutSummary(body), change: 'drop-reasoning-summary' }
  if (body.reasoning !== undefined && msg.includes('reasoning')) return { body: without(body, 'reasoning'), change: 'drop-reasoning' }
  if (body.text !== undefined && /text\.format|json_schema|response_format/.test(msg)) return { body: without(body, 'text'), change: 'drop-text-format' }
  if ((body.prompt_cache_key !== undefined || body.prompt_cache_retention !== undefined || body.prompt_cache_options !== undefined) && msg.includes('prompt_cache')) return { body: applyChange(body, 'drop-prompt-cache-key'), change: 'drop-prompt-cache-key' }
  if (body.temperature !== undefined && msg.includes('temperature')) return { body: without(body, 'temperature'), change: 'drop-temperature' }
  if (body.max_output_tokens !== undefined && msg.includes('max_output_tokens')) return { body: without(body, 'max_output_tokens'), change: 'drop-max-output-tokens' }
  return null
}

/** Whether a request asks for betas: the `anthropic-beta` header, or the SDK's `?beta=true`. */
function betasIn(input: string | URL | Request, init: RequestInit | undefined): boolean {
  if (input instanceof Request) return false
  try { if (new URL(String(input)).searchParams.has('beta')) return true } catch { /* not an address */ }
  return new Headers(init?.headers).has('anthropic-beta')
}

/** The request without its betas: no `anthropic-beta` header, no `?beta=true` (a Request object is left as it is). */
function withoutBetas(input: string | URL | Request, init: RequestInit | undefined): { input: string | URL | Request; init: RequestInit } {
  if (input instanceof Request) return { input, init: init ?? {} }
  const url = new URL(String(input))
  url.searchParams.delete('beta')
  const headers = new Headers(init?.headers)
  headers.delete('anthropic-beta')
  return { input: url.toString(), init: { ...init, headers } }
}

function withoutBlockBinding(body: Record<string, unknown>): Record<string, unknown> {
  const thinking = body.thinking
  if (thinking === null || typeof thinking !== 'object' || !('block_binding' in thinking)) return body
  const { block_binding: _binding, ...rest } = thinking as Item
  return { ...body, thinking: rest }
}

/** kit: the conversation's effort messages (`system`, no content, `output_config`) taken out; the last one's effort goes to the top. */
const effortMessage = (m: unknown): m is Item => m !== null && typeof m === 'object' && (m as Item).role === 'system'
  && (m as Item).output_config !== undefined && (!Array.isArray((m as Item).content) || ((m as Item).content as unknown[]).length === 0)
const carriesEffortMessages = (body: Record<string, unknown>): boolean => Array.isArray(body.messages) && body.messages.some(effortMessage)

/** kit: the refusal is about an effort message: it names `output_config` inside a message, or the index of one (`messages.3`). */
function refusesEffortMessage(body: Record<string, unknown>, msg: string): boolean {
  const messages = body.messages as unknown[]
  if (/messages[^a-z]{0,12}output_config/.test(msg)) return true
  for (const m of msg.matchAll(/messages[.[](\d+)/g)) if (effortMessage(messages[Number(m[1])])) return true
  return false
}

function effortAtTop(body: Record<string, unknown>): Record<string, unknown> {
  if (!carriesEffortMessages(body)) return body
  const messages = body.messages as unknown[]
  const last = [...messages].reverse().find(effortMessage)
  const effort = ((last?.output_config ?? {}) as Item).effort
  return { ...body, messages: messages.filter(m => !effortMessage(m)), ...effort === undefined ? {} : { output_config: { ...(body.output_config as Item | undefined), effort } } }
}

/** kit: `thinking: {type: 'disabled'}` as `{type: 'between_tools'}`, for a model that turns thinking off that way. */
function thinkingOffBetweenTools(body: Record<string, unknown>): Record<string, unknown> {
  const thinking = body.thinking as Item | undefined
  return thinking?.type === 'disabled' ? { ...body, thinking: { type: 'between_tools' } } : body
}

function withoutToolField(body: Record<string, unknown>, field: string): Record<string, unknown> {
  if (!Array.isArray(body.tools) || !body.tools.some(t => t !== null && typeof t === 'object' && field in t)) return body
  return { ...body, tools: body.tools.map(t => t !== null && typeof t === 'object' && field in t ? without(t as Item, field) : t) }
}

const toolsCarry = (body: Record<string, unknown>, field: string): boolean =>
  Array.isArray(body.tools) && body.tools.some(t => t !== null && typeof t === 'object' && field in t)

/**
 * An Anthropic Messages request changed in the one way a 400 asks for, or null. Pure. A gateway in front of Claude
 * (a cloud's, a company's) may not pass on the betas the client asks for: a field that names itself in the refusal is
 * dropped (thinking's `block_binding`, `output_config`, a tool's `eager_input_streaming` or `defer_loading`), and
 * a refused beta drops the betas (`drop-betas`, applied to the header and the address by the caller).
 * @param betas - whether the request still asks for betas.
 */
export function adaptMessagesForError(body: Record<string, unknown>, errorText: string, betas: boolean): { body: Record<string, unknown>; change: ParamChange } | null {
  const msg = errorText.toLowerCase()
  // kit: the model says how it turns thinking off
  if ((body.thinking as Item | undefined)?.type === 'disabled' && msg.includes('between_tools')) return { body: thinkingOffBetweenTools(body), change: 'thinking-off-between-tools' }
  if (!/unsupported|unrecognized|unknown|not supported|invalid|not allowed|not permitted|extra inputs|unexpected/.test(msg)) return null
  // kit: a gateway that refuses the effort messages in the conversation (`messages.N.output_config: Extra inputs are not
  // permitted`) takes the effort at the top of the request, where every Claude API reads it
  if (carriesEffortMessages(body) && refusesEffortMessage(body, msg)) return { body: effortAtTop(body), change: 'effort-to-top-level' }
  const thinking = body.thinking as Item | undefined
  if (thinking !== null && typeof thinking === 'object' && 'block_binding' in thinking && msg.includes('block_binding')) return { body: withoutBlockBinding(body), change: 'drop-block-binding' }
  if (body.output_config !== undefined && msg.includes('output_config')) return { body: without(body, 'output_config'), change: 'drop-output-config' }
  if (toolsCarry(body, 'eager_input_streaming') && msg.includes('eager_input_streaming')) return { body: withoutToolField(body, 'eager_input_streaming'), change: 'drop-eager-input-streaming' }
  if (toolsCarry(body, 'defer_loading') && msg.includes('defer_loading')) return { body: withoutToolField(body, 'defer_loading'), change: 'drop-defer-loading' }
  if (betas && /anthropic-beta|\bbetas?\b/.test(msg)) return { body, change: 'drop-betas' }
  return null
}
