/**
 * Which search a conversation uses, and with which key.
 *
 * A key goes only to the official address of the company that issued it: a key that belongs to a gateway or a
 * proxy (a service with an address of its own, or a variable next to a `*_BASE_URL`) is never sent to the company
 * whose name the variable carries.
 */

export type Vendor = 'deepseek' | 'anthropic' | 'openai' | 'tavily'

/** A service the person connected that is a company's own address. */
export interface SearchService {
  readonly vendor: Exclude<Vendor, 'tavily'>
  /** The provider route conversations use it under. */
  readonly route: string
  /** The environment variable holding its key. */
  readonly keyEnv: string
}

export interface Backend {
  readonly vendor: Vendor
  readonly keyEnv: string
  /** Conversation routes this backend is the natural search of. */
  readonly routes: readonly string[]
  /** Only for DeepSeek, when the person set a search address of their own. */
  readonly baseURL?: string
}

export interface Sources {
  readonly services: readonly SearchService[]
  /** Variables that hold the key of some other address (a gateway): never read as a company's key. */
  readonly claimed: readonly string[]
  readonly env: (name: string) => string | undefined
}

const VENDORS: readonly { vendor: Vendor; keyEnv: string; proxy?: string; route?: string }[] = [
  // the order is the fallback order for a conversation whose own service has no search
  { vendor: 'tavily', keyEnv: 'TAVILY_API_KEY' },
  { vendor: 'deepseek', keyEnv: 'DEEPSEEK_API_KEY', proxy: 'DEEPSEEK_BASE_URL', route: 'deepseek-official' },
  { vendor: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY', proxy: 'ANTHROPIC_BASE_URL', route: 'anthropic' },
  { vendor: 'openai', keyEnv: 'OPENAI_API_KEY', proxy: 'OPENAI_BASE_URL', route: 'openai' },
]

/** Every search that could run here. */
export function backends(sources: Sources): Backend[] {
  const has = (name: string): boolean => (sources.env(name) ?? '').trim() !== ''
  const out: Backend[] = []
  for (const v of VENDORS) {
    const services = sources.services.filter(s => s.vendor === v.vendor && has(s.keyEnv))
    const searchURL = v.vendor === 'deepseek' ? sources.env('DEEPSEEK_SEARCH_BASE_URL') : undefined
    // the variable is the company's key unless something says it is another address's
    const ownVariable = has(v.keyEnv) && !sources.claimed.includes(v.keyEnv) && (searchURL !== undefined || v.proxy === undefined || !has(v.proxy))
    const keyEnv = ownVariable ? v.keyEnv : services[0]?.keyEnv
    if (keyEnv === undefined) continue
    const routes = [...v.route === undefined ? [] : [v.route], ...sources.services.filter(s => s.vendor === v.vendor).map(s => s.route)]
    out.push({ vendor: v.vendor, keyEnv, routes: [...new Set(routes)], ...searchURL === undefined || searchURL === '' ? {} : { baseURL: searchURL } })
  }
  return out
}

/**
 * The search for a conversation on `route`: the person's choice (`<PREFIX>_SEARCH`) if they made one, else the
 * search of the conversation's own company, else the first one there is a key for.
 * @returns undefined when there is none, or the choice was `off` or has no key.
 */
export function choose(all: readonly Backend[], route: string | undefined, wanted?: string): Backend | undefined {
  const asked = wanted?.trim().toLowerCase()
  if (asked !== undefined && asked !== '') return all.find(b => b.vendor === asked)
  return all.find(b => route !== undefined && b.routes.includes(route)) ?? all[0]
}

/** One line for `/status`. */
export function describeChoice(all: readonly Backend[], route: string | undefined, wanted?: string, variable = 'AGENT_KIT_SEARCH'): string {
  const b = choose(all, route, wanted)
  if (b !== undefined) return `${b.vendor} (key: ${/^[A-Z0-9_]*_SERVICE_KEY_/.test(b.keyEnv) ? 'the saved service' : b.keyEnv})`
  const asked = wanted?.trim().toLowerCase()
  if (asked === 'off') return `off (${variable}=off)`
  if (asked !== undefined && asked !== '') {
    return VENDORS.some(v => v.vendor === asked)
      ? `off — ${variable}=${asked} but there is no key for it`
      : `off — ${variable}=${asked} is not one of ${VENDORS.map(v => v.vendor).join(', ')}, off`
  }
  return 'off — needs a DeepSeek, Anthropic or OpenAI key, or TAVILY_API_KEY'
}
