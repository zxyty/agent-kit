/**
 * What a service says about its own models (`GET <baseUrl>/models`), turned into model declarations: context length,
 * output limit, pictures, reasoning efforts, the protocols a model is served on. A gateway that reports these spares
 * the application from writing them out by hand.
 *
 * Read from each listed model, all optional, under `capabilities` or at the top:
 * `context_length` / `context_window`, `max_output_tokens` / `max_tokens`, `vision` / `input_modalities`,
 * `reasoning: { efforts: [...] }` (or `reasoning: false`), `apis` (`chat`, `responses`, `messages`),
 * `chat_tools_require_effort_none`.
 */
import { keyHeaderFor, KEYLESS, THINKING_LEVELS, type ModelEntry, type ServiceEntry, type ThinkingLevel } from './services.ts'

/** What the listing said, per model, beyond the declaration. */
export interface DiscoveredModel extends ModelEntry {
  /** Protocols the service serves the model on, as it names them (`chat`, `responses`, `messages`). */
  readonly apis?: readonly string[]
  /** On Chat Completions, a call with tools needs `reasoning_effort: 'none'`. */
  readonly toolsNeedEffortNone?: boolean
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
 */
export function modelFromListing(raw: unknown): DiscoveredModel | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id.trim() : ''
  if (id === '') return undefined
  const caps = (o.capabilities !== null && typeof o.capabilities === 'object' ? o.capabilities : {}) as Record<string, unknown>
  const pick = (key: string): unknown => caps[key] ?? o[key]
  const model: { -readonly [K in keyof DiscoveredModel]: DiscoveredModel[K] } = { id }
  const name = typeof o.display_name === 'string' ? o.display_name : typeof o.name === 'string' ? o.name : undefined
  if (name !== undefined && name.trim() !== '') model.name = name.trim()
  const window = num(pick('context_length'), pick('context_window'), pick('contextWindow'))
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
  }
  const apis = pick('apis')
  if (Array.isArray(apis)) model.apis = apis.filter((a): a is string => typeof a === 'string').map(a => a.toLowerCase().replace(/_completions$/, ''))
  if (pick('chat_tools_require_effort_none') === true) model.toolsNeedEffortNone = true
  return model
}

/**
 * Whether a model cannot take tools on Chat Completions: it is not served there, or it needs `reasoning_effort: 'none'`
 * there and does not offer it.
 */
function toolsNeedResponses(m: DiscoveredModel): boolean {
  if (m.apis !== undefined && m.apis.includes('responses') && !m.apis.includes('chat')) return true
  if (m.toolsNeedEffortNone === true) {
    const efforts = m.reasoningEfforts
    return !(efforts !== undefined && efforts !== false && efforts.off === 'none')
  }
  return false
}

/** The listing's models as declarations; what the service should be spoken to with. Pure. */
export function discoveryFromListing(body: unknown): Discovery {
  const list = Array.isArray(body) ? body : body !== null && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : []
  const models = list.map(modelFromListing).filter((m): m is DiscoveredModel => m !== undefined)
  const answering = models.filter(m => m.apis === undefined || m.apis.includes('chat') || m.apis.includes('responses'))
  return { models, ...answering.length > 0 && answering.every(toolsNeedResponses) ? { api: 'responses' as const } : {} }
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
  const key = service.keyless === true ? KEYLESS : service.apiKey ?? (service.keyVar === undefined ? undefined : env[service.keyVar])
  const headers: Record<string, string> = { accept: 'application/json' }
  if (key !== undefined && key !== '') {
    const header = keyHeaderFor(service)
    if (service.provider === 'anthropic') { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01' }
    else if (header !== undefined) headers[header] = key
    else headers.authorization = `Bearer ${key}`
  }
  // a service that does not answer must not hold the application's start: 10 s unless the caller says otherwise
  const response = await (options.fetch ?? fetch)(url, { headers, signal: options.signal ?? AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`${url.origin}${url.pathname} answered ${response.status}`)
  return discoveryFromListing(await response.json())
}

/**
 * The services with the models their listings report declared, a model already declared winning; `api` set to
 * `responses` where nothing could take tools on Chat Completions. A service that does not answer is kept as it was
 * (and said in `warnings`).
 */
export async function withDiscoveredModels(services: readonly ServiceEntry[], options: DiscoverOptions = {}): Promise<{ services: ServiceEntry[]; warnings: string[] }> {
  const warnings: string[] = []
  const out = await Promise.all(services.map(async (s) => {
    if (s.baseUrl === undefined) return s
    try {
      const found = await discoverModels(s, options)
      const declared = new Set((s.models ?? []).map(m => m.id))
      const added = found.models.filter(m => !declared.has(m.id)).map(({ apis: _apis, toolsNeedEffortNone: _none, ...m }) => m)
      return {
        ...s,
        ...added.length > 0 ? { models: [...s.models ?? [], ...added] } : {},
        ...s.provider === 'openai' && s.api === undefined && found.api !== undefined ? { api: found.api } : {},
      }
    } catch (error) {
      warnings.push(`${s.name}: its models could not be read (${error instanceof Error ? error.message : String(error)}); declared ones only`)
      return s
    }
  }))
  return { services: out, warnings }
}
