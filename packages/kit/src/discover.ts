/**
 * What a service says about its own models (`GET <baseUrl>/models`), turned into model declarations: context length,
 * output limit, pictures, reasoning efforts, the protocols a model is served on. A gateway that reports these spares
 * the application from writing them out by hand.
 *
 * Read from each listed model, all optional, under `capabilities` or at the top:
 * `context_length` / `context_window`, `max_output_tokens` / `max_tokens`, `vision` / `input_modalities`,
 * `reasoning: { efforts: [...], adaptive }` (or `reasoning: false`), `apis` (`chat`, `responses`, `messages`),
 * `chat_tools_require_effort_none`, `responses_required_for_tools`.
 */
import { keyHeaderFor, THINKING_LEVELS, type ModelEntry, type ServiceEntry, type ThinkingLevel } from './services.ts'

/** What the listing said, per model, beyond the declaration. */
export interface DiscoveredModel extends ModelEntry {
  /** Protocols the service serves the model on, as it names them (`chat`, `responses`, `messages`). */
  readonly apis?: readonly string[]
  /** On Chat Completions, a call with tools needs `reasoning_effort: 'none'`. */
  readonly toolsNeedEffortNone?: boolean
  /** A call with tools needs the Responses API. */
  readonly toolsNeedResponses?: boolean
}

export interface Discovery {
  readonly models: readonly DiscoveredModel[]
  /**
   * The OpenAI protocol the service is best spoken to with: `responses` when no listed model can take tools on Chat
   * Completions, else undefined (leave `api` as it is; `auto` moves single requests as the service asks).
   */
  readonly api?: 'responses'
}

export interface DiscoverOptions {
  readonly fetch?: typeof fetch
  /** Where `keyVar` is read. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Default: a 10 s timeout per service. */
  readonly signal?: AbortSignal
}

const num = (...values: unknown[]): number | undefined => {
  for (const v of values) if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v
  return undefined
}

/** A listed effort's level: the names are the levels themselves, `none` is `off`. */
function levelOf(wire: string): ThinkingLevel | undefined {
  const w = wire.toLowerCase()
  if (w === 'none') return 'off'
  return (THINKING_LEVELS as readonly string[]).includes(w) ? w as ThinkingLevel : undefined
}

/**
 * One listed model as a declaration, or undefined when it has no id. Pure.
 * @param raw - one entry of the listing's `data` (or of a bare list).
 * @param provider - the protocol the service speaks: an adaptive model is declared as such only where it is the
 *   Anthropic one (the switch belongs to it).
 */
export function modelFromListing(raw: unknown, provider: ServiceEntry['provider'] = 'openai'): DiscoveredModel | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id.trim() : ''
  if (id === '') return undefined
  const caps = (o.capabilities !== null && typeof o.capabilities === 'object' ? o.capabilities : {}) as Record<string, unknown>
  const pick = (key: string): unknown => caps[key] ?? o[key]
  const model: { -readonly [K in keyof DiscoveredModel]: DiscoveredModel[K] } = { id }
  const name = typeof o.display_name === 'string' ? o.display_name : typeof o.name === 'string' ? o.name : undefined
  if (name !== undefined && name.trim() !== '') model.name = name.trim()
  // (max_model_len: vLLM, SGLang and others that run a model on one's own machine; meta.n_ctx: llama.cpp)
  const meta = (o.meta !== null && typeof o.meta === 'object' ? o.meta : {}) as Record<string, unknown>
  const window = num(pick('context_length'), pick('context_window'), pick('contextWindow'), pick('max_model_len'), meta.n_ctx)
  if (window !== undefined) model.contextWindow = window
  const max = num(pick('max_output_tokens'), pick('max_tokens'), pick('maxTokens'))
  if (max !== undefined) model.maxTokens = max
  const vision = pick('vision')
  const modalities = pick('input_modalities') ?? pick('modalities')
  if (vision === true || (Array.isArray(modalities) && modalities.includes('image'))) model.input = ['text', 'image']
  else if (vision === false || Array.isArray(modalities)) model.input = ['text']
  const reasoning = pick('reasoning')
  if (reasoning === false) model.reasoningEfforts = false
  else if (reasoning !== null && typeof reasoning === 'object') {
    const efforts = (reasoning as { efforts?: unknown }).efforts
    if (Array.isArray(efforts)) {
      const map: Partial<Record<ThinkingLevel, string | null>> = {}
      for (const wire of efforts) {
        if (typeof wire !== 'string') continue
        const level = levelOf(wire)
        if (level !== undefined) map[level] = wire
      }
      if (Object.keys(map).some(level => level !== 'off')) model.reasoningEfforts = map
      else if (efforts.length === 0) model.reasoningEfforts = false
    }
    // Claude that decides for itself how much to think: without the switch it is sent the budget form of older models.
    // It reasons even when the listing names no efforts: then it is offered Claude's own three.
    if ((reasoning as { adaptive?: unknown }).adaptive === true && provider === 'anthropic') {
      model.compat = { ...model.compat, forceAdaptiveThinking: true }
      if (model.reasoningEfforts === undefined || model.reasoningEfforts === false) model.reasoningEfforts = { low: 'low', medium: 'medium', high: 'high' }
    }
  }
  const apis = pick('apis')
  if (Array.isArray(apis)) model.apis = apis.filter((a): a is string => typeof a === 'string').map(a => a.toLowerCase().replace(/_completions$/, ''))
  if (pick('chat_tools_require_effort_none') === true) model.toolsNeedEffortNone = true
  if (pick('responses_required_for_tools') === true) model.toolsNeedResponses = true
  return model
}

/**
 * Whether a model cannot take tools on Chat Completions: the listing says so, it is not served there, or it needs `reasoning_effort: 'none'`
 * there and does not offer it.
 */
function cannotUseChatTools(m: DiscoveredModel): boolean {
  if (m.toolsNeedResponses === true) return true
  if (m.apis !== undefined && m.apis.includes('responses') && !m.apis.includes('chat')) return true
  if (m.toolsNeedEffortNone === true) {
    const efforts = m.reasoningEfforts
    return !(efforts !== undefined && efforts !== false && efforts.off === 'none')
  }
  return false
}

/** The listing's models as declarations; what the service should be spoken to with. Pure. */
export function discoveryFromListing(body: unknown, provider: ServiceEntry['provider'] = 'openai'): Discovery {
  const list = Array.isArray(body) ? body : body !== null && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : []
  const models = list.map(raw => modelFromListing(raw, provider)).filter((m): m is DiscoveredModel => m !== undefined)
  const answering = models.filter(m => m.apis === undefined || m.apis.includes('chat') || m.apis.includes('responses'))
  return { models, ...answering.length > 0 && answering.every(cannotUseChatTools) ? { api: 'responses' as const } : {} }
}

/**
 * Ask a service for its models.
 * @throws when the service does not answer with a listing.
 */
export async function discoverModels(service: Pick<ServiceEntry, 'provider' | 'baseUrl' | 'keyVar' | 'apiKey' | 'keyless' | 'keyHeader' | 'extraQuery'>, options: DiscoverOptions = {}): Promise<Discovery> {
  const env = options.env ?? process.env
  const base = service.baseUrl ?? (service.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')
  // the Anthropic base is the one its SDK adds `/v1/messages` to
  const url = new URL(`${base.replace(/\/+$/, '')}${service.provider === 'anthropic' ? '/v1/models' : '/models'}`)
  for (const [k, v] of Object.entries(service.extraQuery ?? {})) url.searchParams.set(k, v)
  const key = service.keyless === true ? undefined : service.apiKey ?? (service.keyVar === undefined ? undefined : env[service.keyVar])
  const headers: Record<string, string> = { accept: 'application/json', ...service.provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {} }
  if (key !== undefined && key !== '') {
    const header = keyHeaderFor(service)
    if (service.provider === 'anthropic') headers['x-api-key'] = key
    else if (header !== undefined) headers[header] = key
    else headers.authorization = `Bearer ${key}`
  }
  // a service that does not answer must not hold the application's start: 10 s unless the caller says otherwise
  const response = await (options.fetch ?? fetch)(url, { headers, signal: options.signal ?? AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`${url.origin}${url.pathname} answered ${response.status}`)
  return discoveryFromListing(await response.json(), service.provider)
}

/**
 * The services with the models their listings report declared, field by field under what is declared by hand (a
 * declared field wins, the rest comes from the listing); `api` set to
 * `responses` where nothing could take tools on Chat Completions. A service that does not answer is kept as it was
 * (and said in `warnings`).
 */
export async function withDiscoveredModels(services: readonly ServiceEntry[], options: DiscoverOptions = {}): Promise<{ services: ServiceEntry[]; warnings: string[] }> {
  const warnings: string[] = []
  const out = await Promise.all(services.map(async (s) => {
    if (s.baseUrl === undefined) return s
    try {
      const found = await discoverModels(s, options)
      const listed = new Map(found.models.map(({ apis: _apis, toolsNeedEffortNone: _none, toolsNeedResponses: _responses, ...m }) => [m.id, m as ModelEntry]))
      const declared = s.models ?? []
      const merged = declared.map((mine) => {
        const theirs = listed.get(mine.id)
        if (theirs === undefined) return mine
        const compat = theirs.compat === undefined && mine.compat === undefined ? undefined : { ...theirs.compat, ...mine.compat }
        return { ...theirs, ...mine, ...compat === undefined ? {} : { compat } }
      })
      const added = [...listed.values()].filter(m => !declared.some(d => d.id === m.id))
      const models = [...merged, ...added]
      return {
        ...s,
        ...models.length > 0 ? { models } : {},
        ...s.provider === 'openai' && s.api === undefined && found.api !== undefined ? { api: found.api } : {},
      }
    } catch (error) {
      warnings.push(`${s.name}: its models could not be read (${error instanceof Error ? error.message : String(error)}); declared ones only`)
      return s
    }
  }))
  return { services: out, warnings }
}
