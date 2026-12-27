/**
 * The services the person has connected to (`<home>/services.json`), turned into provider routes of the runtime.
 *
 * Kept from the old reader: the file is data anyone could have edited, so every field is checked and a bad
 * entry is dropped, never repaired. An address that is not usable is not "no address" (the key would go to the
 * official one); plain http is only for this machine. An Anthropic service at another address (a company gateway's
 * Claude models) is spoken to over the Anthropic protocol at that address.
 */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { catalogModels } from '@deepseek-ai/dsh-llm-pi-ai'
import { identity } from './identity.ts'
import { readCertificate, trustCertificates } from './trust.ts'

export interface ServiceEntry {
  id: string
  name: string
  provider: 'openai' | 'anthropic'
  /** Absent = the provider's official address. For `anthropic`, the base the SDK adds `/v1/messages` to. */
  baseUrl?: string
  /** The key lives in this environment variable (its name, never its value). */
  keyVar?: string
  /** A key written into the file (the file is owner-only). */
  apiKey?: string
  keyless?: boolean
  /** The certificate (PEM) accepted for this address, where neither Node nor this computer trusts it. */
  certificate?: string
  /** Query parameters every request needs (an Azure-style `api-version`). */
  extraQuery?: Record<string, string>
  /** The header the key goes in instead of `Authorization: Bearer`; absent = Azure's own addresses use `api-key`, others the bearer header. */
  keyHeader?: string
  /** Which OpenAI protocol: `auto` (absent) moves a request to the Responses API when the model or the service needs
   *  it, `chat` keeps to Chat Completions, `responses` sends everything over the Responses API. */
  api?: 'auto' | 'chat' | 'responses'
  lastModel?: string
  /** ISO time it last worked. */
  lastOk?: string
  /** The route's wire-compatibility switches (the runtime's `compat`), such as `{ supportsStore: false }`. */
  compat?: Compat
  /** Models declared outright, beside the last one used: capacities, reasoning efforts, compat. */
  models?: ModelEntry[]
  /** The reasoning level requests start at. */
  reasoning?: ThinkingLevel
  /** How long a reply may go quiet before the request counts as stalled, in ms. */
  streamIdleTimeoutMs?: number
  /** An `anthropic` service at another address: `false` stops describing its models from Anthropic's own catalogue (declare them instead). */
  describedBy?: false
}

/** Every reasoning level, lowest first. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = typeof THINKING_LEVELS[number]

/** Wire-compatibility switches, by the runtime's names (`supportsStore`, `supportsReasoningEffort`, `supportsMidConvoEffort`, `forceAdaptiveThinking`, …). */
export type Compat = Readonly<Record<string, boolean | number | string | Readonly<Record<string, unknown>>>>

/** One model of a service, declared. */
export interface ModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: ('text' | 'image')[]
  /** Level → the value sent for it (`null`: `off` sends nothing); `false`: the model does not reason. */
  reasoningEfforts?: false | Partial<Record<ThinkingLevel, string | null>>
  compat?: Compat
}

/** What a keyless service is told in place of a key (the protocol client insists on one). */
export const KEYLESS = 'not-needed'
const MAX_SERVICES = 24
const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/
// eslint-disable-next-line no-control-regex
const clean = (v: unknown, max: number): string => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, ' ').trim().slice(0, max)

/** The application's home directory (see `configure`). */
export function kitHome(): string {
  return identity().home
}

export const servicesFile = (home: string = kitHome()): string => path.join(home, 'services.json')

/** Azure OpenAI's own hosts: they take the key in an `api-key` header. */
const AZURE_HOST = /\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i

/** The header a service's key goes in, when it is not the bearer header. */
export function keyHeaderFor(s: Pick<ServiceEntry, 'baseUrl' | 'keyHeader' | 'keyless'>): string | undefined {
  if (s.keyless === true) return undefined
  if (s.keyHeader !== undefined) return s.keyHeader
  try { return s.baseUrl !== undefined && AZURE_HOST.test(new URL(s.baseUrl).hostname) ? 'api-key' : undefined } catch { return undefined }
}

/** Whether a key sent to this address could be read on the way: plain http, to anywhere but this machine. */
export const sendsInClear = (baseUrl: string): boolean => /^http:\/\//i.test(baseUrl) && !/^http:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(baseUrl)

/** The deployment an address names (`…/deployments/<name>`, the Azure shape), if it does. */
export function deploymentIn(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined
  let path: string
  try { path = new URL(baseUrl).pathname } catch { return undefined }
  const m = /\/deployments\/([^/]+)\/?$/.exec(path)
  try { return m === null ? undefined : decodeURIComponent(m[1] as string) } catch { return undefined }
}

const normUrl = (u: string | undefined): string | undefined => (u === undefined ? undefined : u.replace(/\/+$/, ''))

/** Who a service is: the address and where its key comes from. The same address with another key is another service. */
export function serviceId(s: Pick<ServiceEntry, 'provider' | 'baseUrl' | 'keyVar' | 'apiKey' | 'keyless'>): string {
  const keyPart = s.keyless ? 'none' : s.keyVar !== undefined && s.apiKey === undefined ? `var:${s.keyVar}` : `key:${crypto.createHash('sha256').update(s.apiKey ?? '').digest('hex').slice(0, 12)}`
  return crypto.createHash('sha256').update(`${s.provider}|${normUrl(s.baseUrl) ?? ''}|${keyPart}`).digest('hex').slice(0, 10)
}

function defaultName(s: Pick<ServiceEntry, 'provider' | 'baseUrl'>): string {
  if (s.baseUrl === undefined) return s.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'
  try {
    // a gateway serving both families is two services at one host: the Claude one says so
    if (s.provider === 'anthropic') return `${new URL(s.baseUrl).host} · Anthropic`
    const host = new URL(s.baseUrl).host
    // an Azure resource is known by its name, not by the shared suffix of every resource's host
    const resource = AZURE_HOST.test(new URL(s.baseUrl).hostname) ? host.split('.')[0] : undefined
    return resource !== undefined && resource !== '' ? `azure-${resource}` : host
  } catch { return 'service' }
}

/** What reading the file found: the entries that are usable, and why each of the others was dropped (never their contents). */
export interface ParsedServices { services: ServiceEntry[]; dropped: string[] }

/** Stored data is a file anyone could have edited: every field is checked, a bad entry is dropped (and said so, never repaired). */
export function parseServicesReport(raw: unknown): ParsedServices {
  const list = raw !== null && typeof raw === 'object' && Array.isArray((raw as { services?: unknown }).services) ? (raw as { services: unknown[] }).services : []
  const out: ServiceEntry[] = []
  const dropped: string[] = []
  list.forEach((v, n) => {
    const drop = (why: string): void => { dropped.push(`services.json entry ${n + 1} ignored: ${why}`) }
    if (v === null || typeof v !== 'object') return drop('not an object')
    const o = v as Record<string, unknown>
    if (o.provider !== 'openai' && o.provider !== 'anthropic') return drop('provider must be "openai" or "anthropic"')
    const e: ServiceEntry = { id: '', name: '', provider: o.provider }
    if (o.baseUrl !== undefined) {
      if (typeof o.baseUrl !== 'string' || !/^https?:\/\//i.test(o.baseUrl) || /[@?#\s]/.test(o.baseUrl.replace(/^https?:\/\//i, ''))) return drop('baseUrl is not a plain http(s) address (no login, query or fragment)')
      if (sendsInClear(o.baseUrl) && !(o.keyless === true && o.apiKey === undefined && o.keyVar === undefined)) return drop('a key goes over plain http only to this machine; use https')
      e.baseUrl = o.baseUrl.replace(/\/+$/, '')
    }
    if (typeof o.keyVar === 'string' && VAR.test(o.keyVar)) e.keyVar = o.keyVar
    if (typeof o.apiKey === 'string' && o.apiKey.trim() !== '' && o.apiKey !== KEYLESS) e.apiKey = o.apiKey
    if (o.keyless === true) e.keyless = true
    if (readCertificate(o.certificate) !== undefined) e.certificate = o.certificate as string
    if (e.keyVar === undefined && e.apiKey === undefined && e.keyless !== true) return drop('no key: give keyVar, apiKey or keyless')
    if (o.extraQuery !== null && typeof o.extraQuery === 'object' && !Array.isArray(o.extraQuery)) {
      const q: Record<string, string> = {}
      for (const [k, val] of Object.entries(o.extraQuery as Record<string, unknown>)) if (typeof val === 'string') q[clean(k, 60)] = clean(val, 200)
      if (Object.keys(q).length > 0) e.extraQuery = q
    }
    if (o.keyHeader !== undefined) {
      if (typeof o.keyHeader !== 'string' || !/^[A-Za-z0-9-]{1,40}$/.test(o.keyHeader) || o.keyHeader.toLowerCase() === 'authorization') return drop('keyHeader must be a plain header name other than Authorization')
      e.keyHeader = o.keyHeader
    }
    if (o.api !== undefined && o.provider === 'openai') {
      if (o.api !== 'auto' && o.api !== 'chat' && o.api !== 'responses') return drop('api must be "auto", "chat" or "responses"')
      if (o.api !== 'auto') e.api = o.api
    }
    if (typeof o.lastModel === 'string' && clean(o.lastModel, 200) !== '') e.lastModel = clean(o.lastModel, 200)
    if (typeof o.lastOk === 'string' && !Number.isNaN(Date.parse(o.lastOk))) e.lastOk = o.lastOk
    const compat = compatOf(o.compat)
    if (compat === null) return drop('compat must be an object of switches')
    if (compat !== undefined) e.compat = compat
    if (o.models !== undefined) {
      if (!Array.isArray(o.models)) return drop('models must be a list')
      const models: ModelEntry[] = []
      for (const m of o.models.slice(0, 64)) {
        const model = modelOf(m)
        if (model === undefined) return drop('a model needs an id, and its fields their own types')
        models.push(model)
      }
      if (models.length > 0) e.models = models
    }
    if (o.reasoning !== undefined) {
      if (!(THINKING_LEVELS as readonly unknown[]).includes(o.reasoning)) return drop(`reasoning must be one of ${THINKING_LEVELS.join(', ')}`)
      e.reasoning = o.reasoning as ThinkingLevel
    }
    if (o.streamIdleTimeoutMs !== undefined) {
      if (typeof o.streamIdleTimeoutMs !== 'number' || !(o.streamIdleTimeoutMs > 0) || o.streamIdleTimeoutMs > 2_147_483_647) return drop('streamIdleTimeoutMs must be a positive number of milliseconds')
      e.streamIdleTimeoutMs = o.streamIdleTimeoutMs
    }
    if (o.describedBy === false && o.provider === 'anthropic') e.describedBy = false
    e.id = serviceId(e)
    e.name = clean(o.name, 60) || defaultName(e)
    if (out.some(x => x.id === e.id)) return drop('the same service is listed twice')
    out.push(e)
  })
  if (out.length > MAX_SERVICES) dropped.push(`services.json holds more than ${MAX_SERVICES} services; the rest are ignored`)
  return { services: out.slice(0, MAX_SERVICES), dropped }
}

/** The usable entries of a stored file's contents. */
export function parseServices(raw: unknown): ServiceEntry[] {
  return parseServicesReport(raw).services
}

/** The saved services; none when the file is missing or unreadable. */
export function readServices(home: string = kitHome()): ServiceEntry[] {
  return readServicesReport(home).services
}

/** The saved services and what was ignored in the file. A missing file is no news; one that cannot be read as JSON is. */
export function readServicesReport(home: string = kitHome()): ParsedServices {
  let text: string
  try { text = fs.readFileSync(servicesFile(home), 'utf8') } catch { return { services: [], dropped: [] } }
  try { return parseServicesReport(JSON.parse(text)) } catch { return { services: [], dropped: ['services.json is not valid JSON and was ignored (fix it, or connect the service again)'] } }
}

/** A service with the model it was used with before still among its models, now that it has another (an official address has its catalogue). */
export function keepModel(service: ServiceEntry, before: string | undefined): ServiceEntry {
  if (service.baseUrl === undefined || before === undefined || before === service.lastModel || service.models?.some(m => m.id === before) === true) return service
  return { ...service, models: [...service.models ?? [], { id: before }] }
}

/** Keep (or refresh) a service the person connected: written atomically, owner-only (it may hold a key). Never throws; false = not written.
 *  The same service (address and key source) is refreshed in place and moves to the front; a model it was last used with is kept
 *  when this call has none. */
export function rememberService(s: Omit<ServiceEntry, 'id' | 'name'> & { name?: string }, home: string = kitHome(), now: Date = new Date()): boolean {
  try {
    const entry: ServiceEntry = { ...s, id: '', name: clean(s.name, 60) || defaultName(s), lastOk: now.toISOString() }
    if (entry.provider === 'anthropic') delete entry.api
    if (entry.provider === 'anthropic' && isAnthropicOwn(entry.baseUrl)) delete entry.baseUrl
    else if (entry.baseUrl !== undefined) entry.baseUrl = normUrl(entry.baseUrl)
    entry.id = serviceId(entry)
    const file = servicesFile(home)
    // A file that exists but cannot be read is put aside before anything is written over it: a stray comma must not cost every saved service.
    let list: ServiceEntry[] = []
    try {
      const text = fs.readFileSync(file, 'utf8')
      try { list = parseServices(JSON.parse(text)) } catch { fs.writeFileSync(`${file}.bad-${Date.now()}`, text, { mode: 0o600 }) }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false }
    const old = list.find(x => x.id === entry.id)
    const lastModel = entry.lastModel ?? old?.lastModel
    const merged = keepModel({ ...old, ...entry, ...old === undefined ? {} : { name: old.name }, ...lastModel === undefined ? {} : { lastModel } }, old?.lastModel)
    // the parameters are the ones this connection was checked with: an earlier api-version is not kept beside them
    if (entry.extraQuery === undefined) delete merged.extraQuery
    if (entry.certificate === undefined) delete merged.certificate
    // …and so is the protocol it was checked over
    if (entry.api === undefined) delete merged.api
    const next = [merged, ...list.filter(x => x.id !== entry.id)].slice(0, MAX_SERVICES)
    fs.mkdirSync(home, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, services: next }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
    try { fs.chmodSync(file, 0o600) } catch { /* a filesystem without modes */ }
    return true
  } catch { return false }
}

/** One row of the runtime's composition: a provider route. */
export interface ProviderRow {
  readonly id: string
  readonly name: '@deepseek-ai/dsh-llm-pi-ai/provider'
  readonly config: {
    readonly provider: string
    readonly displayName: string
    readonly apiKeyEnv: string
    readonly api?: string
    readonly baseURL?: string
    readonly models?: readonly (ModelEntry & { readonly name: string })[]
    readonly modelOverrides?: Readonly<Record<string, Omit<ModelEntry, 'id'>>>
    readonly compat?: Compat
    readonly reasoning?: ThinkingLevel
    readonly streamIdleTimeoutMs?: number
    /** What a model the route knows nothing more about accepts (the runtime's own default is text alone). */
    readonly defaultInput?: readonly ('text' | 'image')[]
    readonly query?: Readonly<Record<string, string>>
    readonly apiKeyHeader?: string
    /** The service takes no key: none is sent, the placeholder neither. */
    readonly keyless?: boolean
    readonly deploymentFollowsModel?: boolean
    readonly openModels?: boolean
    /** On an OpenAI-protocol route: Chat Completions, the Responses API, or either as needed (llm-pi-ai protocol.ts). */
    readonly openaiApi?: 'auto' | 'chat' | 'responses'
    /** The catalogue that describes the route's models under their own ids (a gateway's Claude models: `anthropic`). */
    readonly describedBy?: string
  }
}

/** What the services mean for the runtime. */
export interface ServicePlan {
  readonly rows: readonly ProviderRow[]
  /** Keys that were written into the file: they exist only in the launch environment, under made-up names. */
  readonly secrets: Readonly<Record<string, string>>
  /** The route each service became, by service id. */
  readonly routes: ReadonlyMap<string, string>
  /** The services that are a company's own address, for web search. */
  readonly search: readonly { readonly vendor: 'deepseek' | 'anthropic' | 'openai'; readonly route: string; readonly keyEnv: string }[]
  /** Variables holding the key of some other address: search must not send them to the company they are named after. */
  readonly claimed: readonly string[]
  /** What was not carried over, and why. */
  readonly warnings: readonly string[]
  /** The service that last worked, as a model to start with. */
  readonly start?: { readonly provider: string; readonly model: string }
}

/** Switches as written: an object of plain values (one level of nesting, for the template kwargs). Null when it is something else. */
function compatOf(v: unknown): Compat | undefined | null {
  if (v === undefined) return undefined
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, boolean | number | string | Record<string, unknown>> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,60}$/.test(k)) return null
    if (typeof val === 'boolean' || typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val))) out[k] = val
    else if (val !== null && typeof val === 'object' && !Array.isArray(val)) out[k] = { ...val as Record<string, unknown> }
    else return null
  }
  return out
}

/** One declared model as written, or undefined when it is not one. */
function modelOf(v: unknown): ModelEntry | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  const id = typeof o.id === 'string' ? clean(o.id, 200) : ''
  if (id === '') return undefined
  const m: ModelEntry = { id }
  const count = (x: unknown): number | undefined | null => x === undefined ? undefined : typeof x === 'number' && Number.isSafeInteger(x) && x > 0 ? x : null
  if (typeof o.name === 'string' && clean(o.name, 200) !== '') m.name = clean(o.name, 200)
  const window = count(o.contextWindow); if (window === null) return undefined; if (window !== undefined) m.contextWindow = window
  const max = count(o.maxTokens); if (max === null) return undefined; if (max !== undefined) m.maxTokens = max
  if (o.input !== undefined) {
    if (!Array.isArray(o.input) || o.input.some(x => x !== 'text' && x !== 'image')) return undefined
    m.input = [...new Set(o.input as ('text' | 'image')[])]
  }
  if (o.reasoningEfforts === false) m.reasoningEfforts = false
  else if (o.reasoningEfforts !== undefined) {
    if (o.reasoningEfforts === null || typeof o.reasoningEfforts !== 'object' || Array.isArray(o.reasoningEfforts)) return undefined
    const efforts: Partial<Record<ThinkingLevel, string | null>> = {}
    for (const [level, wire] of Object.entries(o.reasoningEfforts as Record<string, unknown>)) {
      if (!(THINKING_LEVELS as readonly string[]).includes(level) || (wire !== null && (typeof wire !== 'string' || wire === ''))) return undefined
      efforts[level as ThinkingLevel] = wire as string | null
    }
    m.reasoningEfforts = efforts
  }
  const compat = compatOf(o.compat)
  if (compat === null) return undefined
  if (compat !== undefined) m.compat = compat
  return m
}

/** The company whose own address this is, if it is one (setup keeps an address as it was typed). */
/** Anthropic's own address: kept as no address at all, the runtime's `anthropic` route. */
function isAnthropicOwn(url: string | undefined): boolean {
  try { return url !== undefined && new URL(url).hostname.toLowerCase() === 'api.anthropic.com' } catch { return false }
}

function companyOf(url: string): 'deepseek' | 'openai' | undefined {
  const host = /^https:\/\/api\.(deepseek|openai)\.com(:443)?(\/|$)/i.exec(url)?.[1]
  return host?.toLowerCase() as 'deepseek' | 'openai' | undefined
}

/**
 * Models known to take text alone. Anything else at a service's own address is taken to read pictures: today's
 * chat models mostly do, and a model that does not says so on the request, while one wrongly marked text-only
 * refuses every picture before asking (read_image: MODEL_DOES_NOT_SUPPORT_IMAGES). Qwen reads them by itself from 3.5
 * on; before that only its VL and Omni models did.
 */
const TEXT_ONLY = /deepseek-(chat|reasoner|coder)|deepseek-v[23](?!.*vl)|deepseek-r1|gpt-3\.5|\bo[13]-mini|qwq|qwen-?[123](?![0-9])(?!(?<=3)\.[5-9])(?!.*(vl|omni))|coder|embed|whisper|tts|kimi-k2(?![.-]5)(?!.*vision)/i
export function guessInput(model: string): ('text' | 'image')[] {
  return TEXT_ONLY.test(model) ? ['text'] : ['text', 'image']
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'service'

/**
 * Turn services into provider routes. The official OpenAI and Anthropic addresses are the runtime's own
 * `openai` / `anthropic` routes (their model catalogues come with the runtime); any other address is a route of
 * its own: the OpenAI protocol, or the Anthropic one for an `anthropic` service (a gateway's Claude models).
 */
export interface PlanOptions {
  /** Change a service's row before it goes to the runtime: anything the runtime's provider row takes that `ServiceEntry` does not. */
  readonly amend?: (row: ProviderRow, service: ServiceEntry) => ProviderRow
}

export function planServices(services: readonly ServiceEntry[], options: PlanOptions = {}): ServicePlan {
  const rows: ProviderRow[] = []
  const secrets: Record<string, string> = {}
  const routes = new Map<string, string>()
  const warnings: string[] = []
  const search: ServicePlan['search'][number][] = []
  const claimed: string[] = []
  const officialTaken = new Set<string>()
  const ordered = [...services].sort((a, b) => (b.lastOk ?? '').localeCompare(a.lastOk ?? ''))
  for (const s of ordered) {
    const official = s.baseUrl === undefined
    if (official && officialTaken.has(s.provider)) {
      warnings.push(`${s.name}: another ${s.provider} service already uses the official address; this one is not offered`)
      continue
    }
    let apiKeyEnv: string
    if (s.keyVar !== undefined && s.apiKey === undefined) apiKeyEnv = s.keyVar
    else {
      apiKeyEnv = `${identity().envPrefix}_SERVICE_KEY_${s.id}`
      secrets[apiKeyEnv] = s.keyless === true ? KEYLESS : s.apiKey ?? KEYLESS
    }
    const route = official ? s.provider : `${slug(s.name)}-${s.id.slice(0, 4)}`
    if (official) officialTaken.add(s.provider)
    const claude = !official && s.provider === 'anthropic'
    // (search goes through a vendor's own protocol: a Claude gateway route is not one)
    const vendor = official ? s.provider : claude ? undefined : companyOf(s.baseUrl as string)
    if (s.keyless !== true) {
      if (vendor !== undefined) search.push({ vendor, route, keyEnv: apiKeyEnv })
      else if (s.keyVar !== undefined) claimed.push(s.keyVar)
    }
    routes.set(s.id, route)
    // the models declared outright, then the last one used when it is not among them. On an official address the
    // runtime's catalogue is the list: a declaration there changes a model it describes, and cannot add one.
    const declared: (ModelEntry & { name: string })[] = (official ? [] : s.models ?? []).map(m => ({ ...m, name: m.name ?? m.id, ...m.input === undefined && !claude ? { input: guessInput(m.id) } : {} }))
    const lastUndeclared = s.lastModel !== undefined && !declared.some(m => m.id === s.lastModel)
    const models = [...declared, ...!official && lastUndeclared ? [{ id: s.lastModel as string, name: s.lastModel as string, ...claude ? {} : { input: guessInput(s.lastModel as string) } }] : []]
    const known = official && s.models !== undefined ? catalogModels(route) : undefined
    const overrides = Object.fromEntries((official ? s.models ?? [] : []).filter(m => {
      if (known?.has(m.id) === true) return true
      warnings.push(`${s.name}: ${m.id} is not a model the official ${s.provider} catalogue knows; its declaration is ignored`)
      return false
    }).map(({ id, ...fields }) => [id, fields]))
    const row: ProviderRow = {
      id: `service-${route}`,
      name: '@deepseek-ai/dsh-llm-pi-ai/provider',
      config: {
        provider: route,
        displayName: s.name,
        apiKeyEnv,
        // A catalogue route keeps its own protocol and models; any other address is declared outright.
        // …and may move a request to the Responses API when the model or the service needs it (llm-pi-ai protocol.ts)
        ...official ? {} : claude
          // a gateway's Claude models: the Anthropic protocol at its address, each model described as Anthropic describes it
          ? { api: 'anthropic-messages', baseURL: s.baseUrl as string, ...s.describedBy === false ? {} : { describedBy: 'anthropic' } }
          : { api: 'openai-completions', baseURL: s.baseUrl as string, openaiApi: s.api ?? 'auto' },
        ...models.length > 0 ? { models } : {},
        ...Object.keys(overrides).length > 0 ? { modelOverrides: overrides } : {},
        // a model at this address that no catalogue describes reads pictures (the last one used: unless it is known not to;
        // a Claude route's known models keep the Anthropic catalogue's answer)
        ...official ? {} : { defaultInput: ['text', 'image'] as const },
        // a service's own address serves models it never listed to us (another deployment, a model added later)
        ...!official && models.length > 0 ? { openModels: true } : {},
        ...!official && s.extraQuery !== undefined ? { query: { ...s.extraQuery } } : {},
        ...!official && keyHeaderFor(s) !== undefined ? { apiKeyHeader: keyHeaderFor(s) as string } : {},
        ...!official && s.keyless === true ? { keyless: true } : {},
        // the address names the deployment of the model last used: another model is another deployment of the same name
        ...!official && !claude && s.lastModel !== undefined && deploymentIn(s.baseUrl) === s.lastModel ? { deploymentFollowsModel: true } : {},
        ...s.compat === undefined ? {} : { compat: { ...s.compat } },
        ...s.reasoning === undefined ? {} : { reasoning: s.reasoning },
        ...s.streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs: s.streamIdleTimeoutMs },
      },
    }
    rows.push(options.amend === undefined ? row : options.amend(row, s))
  }
  // two of one name (the same address with another key): the one used last keeps it, the others are numbered
  const named = new Map<string, number>()
  rows.forEach((row, i) => {
    const n = (named.get(row.config.displayName) ?? 0) + 1
    named.set(row.config.displayName, n)
    if (n > 1) rows[i] = { ...row, config: { ...row.config, displayName: `${row.config.displayName} (${n})` } }
  })
  const last = ordered.find(s => s.lastOk !== undefined && s.lastModel !== undefined && routes.has(s.id))
  return { rows, secrets, routes, search, claimed, warnings, ...last === undefined ? {} : { start: { provider: routes.get(last.id) as string, model: last.lastModel as string } } }
}

/** Trust the certificates accepted for saved services, for their addresses. */
export function trustSavedCertificates(services: readonly ServiceEntry[]): void {
  trustCertificates(services.flatMap(s => s.baseUrl === undefined || s.certificate === undefined ? [] : [{ address: s.baseUrl, certificate: s.certificate }]))
}

/** Read the saved services and plan them; the certificates accepted for them are trusted from here on. */
export function loadServicePlan(home: string = kitHome()): ServicePlan {
  const read = readServicesReport(home)
  trustSavedCertificates(read.services)
  const plan = planServices(read.services)
  return read.dropped.length === 0 ? plan : { ...plan, warnings: [...read.dropped, ...plan.warnings] }
}
