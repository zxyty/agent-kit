/**
 * Which OpenAI wire protocol one request on a hand-declared route goes over: Chat Completions or the Responses API.
 *
 * A route declared as `openai-completions` with `openaiApi` set (`auto`, the default the kit gives saved services) is not
 * held to one protocol. OpenAI's GPT-6 generation splits across the two: Astra and 6.1 Sol take function tools only on
 * the Responses API; Sol and Luna take them on Chat Completions only with reasoning switched off, and keep reasoning on
 * the Responses API; and a service may serve only one of the two routes. So each request is planned as an ordered list
 * of protocols to try, and a protocol is left for the next only when the service refused the request before any output
 * (a 404/405 for a route it does not serve, a 400 that names the Responses API as the way). What was learned is kept
 * for the address and model, so later requests start on the protocol that works.
 *
 * `chat` keeps a route on Chat Completions; `responses` sends everything over the Responses API.
 */

export type OpenAIApiMode = 'auto' | 'chat' | 'responses'
export type OpenAIWire = 'openai-completions' | 'openai-responses'

/** GPT-6 Astra and GPT-6.1 Sol: function tools only over the Responses API. */
export function modelPrefersResponses(model: string): boolean {
  const m = model.toLowerCase()
  return /(?:^|[/:_-])gpt-6(?:\.\d+)?-astra(?:-|$)/.test(m) || /(?:^|[/:_-])gpt-6\.1-sol(?:-|$)/.test(m)
}

/** GPT-6 Sol and Luna (not 6.1 Sol): on Chat Completions a call with tools needs `reasoning_effort: 'none'`. */
export function modelToolsNeedReasoningNone(model: string): boolean {
  if (modelPrefersResponses(model)) return false
  return /(?:^|[/:_-])gpt-6-(?:sol|luna)(?:-|$)/.test(model.toLowerCase())
}

const DEPLOYMENT = /^(.*)\/deployments\/[^/?#]+\/?$/

/** Whether an address names an Azure-style deployment (`…/openai/deployments/<name>`). */
export function isDeploymentBase(baseUrl: string): boolean {
  try { return DEPLOYMENT.test(new URL(baseUrl).pathname) } catch { return false }
}

/**
 * The base the Responses API is reached on. A deployment address serves Chat Completions under the deployment;
 * Azure serves the Responses API beside the deployments (`…/openai/responses`, the deployment named as the model).
 */
export function responsesBaseOf(baseUrl: string): string {
  let url: URL
  try { url = new URL(baseUrl) } catch { return baseUrl }
  const m = DEPLOYMENT.exec(url.pathname)
  if (m === null) return baseUrl.replace(/\/+$/, '')
  url.pathname = m[1] as string
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

interface Learned {
  /** The address has no Responses route, or refused it outright: not tried again. */
  responsesRefused?: boolean
  /** Per model: Chat Completions named the Responses API as the way for tool calls. */
  toolsNeedResponses: Set<string>
  /** Per model: Chat Completions is not served for it (404/405) — everything goes over Responses. */
  completionsMissing: Set<string>
}

const LEARNED = new Map<string, Learned>()
const MAX_ADDRESSES = 64
const keyOf = (baseUrl: string): string => baseUrl.replace(/\/+$/, '')

function learned(baseUrl: string): Learned {
  const key = keyOf(baseUrl)
  let entry = LEARNED.get(key)
  if (entry === undefined) {
    if (LEARNED.size >= MAX_ADDRESSES) LEARNED.delete(LEARNED.keys().next().value as string)
    entry = { toolsNeedResponses: new Set(), completionsMissing: new Set() }
    LEARNED.set(key, entry)
  }
  return entry
}

/** Forget what was learned (tests). */
export function forgetProtocols(): void { LEARNED.clear() }

/**
 * The protocols to try for one request, in order.
 * @param mode - the route's `openaiApi`.
 * @param baseUrl - the route's address for this model.
 * @param model - the model id sent.
 * @param hasTools - whether the request offers function tools.
 */
export function plannedWires(mode: OpenAIApiMode, baseUrl: string, model: string, hasTools: boolean): OpenAIWire[] {
  if (mode === 'chat') return ['openai-completions']
  if (mode === 'responses') return ['openai-responses']
  const known = LEARNED.get(keyOf(baseUrl))
  const responsesOk = known?.responsesRefused !== true
  if (known?.completionsMissing.has(model) === true) return responsesOk ? ['openai-responses'] : ['openai-completions']
  if (!responsesOk) return ['openai-completions']
  // tools Chat Completions cannot take for this model: Responses, nothing to fall back to
  if (hasTools && (modelPrefersResponses(model) || known?.toolsNeedResponses.has(model) === true)) return ['openai-responses']
  // Sol and Luna keep their reasoning on Responses; Chat Completions with reasoning off when the service lacks it.
  // A deployment address is known to serve Chat Completions: the reasoning is not worth a refused first request there.
  if (hasTools && modelToolsNeedReasoningNone(model) && !isDeploymentBase(baseUrl)) return ['openai-responses', 'openai-completions']
  return ['openai-completions', 'openai-responses']
}

/** What the service answered when it refused a request (status and body), as the route's fetch saw it. */
export interface Refusal { status: number; text: string }

/**
 * Whether a refusal before any output sends the request on to the next planned protocol.
 * @returns what it teaches about the address — to keep once the next protocol has answered, since a refusal the
 *   other protocol repeats (an unknown model) teaches nothing — or undefined to hand the refusal over as it is.
 */
export function moveOnAfter(wire: OpenAIWire, refusal: Refusal | undefined, baseUrl: string, model: string, hasTools: boolean): (() => void) | undefined {
  if (refusal === undefined) return undefined
  const { status } = refusal
  const text = refusal.text.toLowerCase()
  if (wire === 'openai-responses') {
    // no such route, or a request shape (an api-version, a parameter) this address will not take on it
    if (status === 404 || status === 405 || status === 400) return () => { learned(baseUrl).responsesRefused = true }
    return undefined
  }
  if (status === 404 || status === 405) return () => { learned(baseUrl).completionsMissing.add(model) }
  if (status === 400 && hasTools && /\/(?:v1\/)?responses\b/.test(text) && text.includes('tools')) return () => { learned(baseUrl).toolsNeedResponses.add(model) }
  return undefined
}
