/**
 * The one web search provider the harness is given. It picks per request, because the harness itself can only
 * choose between its own two DeepSeek searches and calls anything more ambiguous.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web'
import { DEEPSEEK_DEFAULT_API_VERSION, DEEPSEEK_DEFAULT_BASE_URL, DEEPSEEK_DEFAULT_MAX_TOKENS, DEEPSEEK_DEFAULT_MAX_USES, DEEPSEEK_DEFAULT_MODEL, DeepSeekSearchProvider } from '@deepseek-ai/dsh-web-search-deepseek'
import { anthropicSearch, openaiSearch, tavilySearch } from './backends.ts'
import { backends, choose, describeChoice, type Backend, type SearchService } from './choose.ts'

export type { SearchService } from './choose.ts'

export const name = 'kit-search'
export const inject = ['web']

export interface Config {
  readonly services?: readonly SearchService[]
  readonly claimed?: readonly string[]
  /** `<PREFIX>_SEARCH` picks the search (`off`, or a vendor) and `<PREFIX>_SEARCH_MODEL` its model. Default `AGENT_KIT`. */
  readonly envPrefix?: string
}

/** What a search model defaults to when the conversation is on another company's model. */
const MODELS = { anthropic: 'claude-opus-5-5', openai: 'gpt-6.2-astra' } as const

export function apply(ctx: Context, config: Config = {}): void {
  const env = (key: string): string | undefined => launchEnvironmentOf(ctx).get(key)?.value
  // (the services change while the application runs: one connected or removed in its settings)
  let now: Pick<Config, 'services' | 'claimed'> = config
  const all = (): Backend[] => backends({ services: now.services ?? [], claimed: now.claimed ?? [], env })
  const prefix = config.envPrefix ?? 'AGENT_KIT'
  const wanted = (): string | undefined => env(`${prefix}_SEARCH`)

  const run = async (backend: Backend, request: WebSearchRequest, signal: AbortSignal | undefined): Promise<WebSearchResult> => {
    const apiKey = (env(backend.keyEnv) ?? '').trim()
    const base = { query: request.query, apiKey, ...signal === undefined ? {} : { signal } }
    if (backend.vendor === 'tavily') return tavilySearch({ ...base, ...request.maxResults === undefined ? {} : { maxResults: request.maxResults } })
    if (backend.vendor === 'deepseek') {
      return new DeepSeekSearchProvider(() => ({
        apiKey,
        baseURL: backend.baseURL ?? DEEPSEEK_DEFAULT_BASE_URL,
        model: DEEPSEEK_DEFAULT_MODEL,
        apiVersion: DEEPSEEK_DEFAULT_API_VERSION,
        maxTokens: DEEPSEEK_DEFAULT_MAX_TOKENS,
        maxUses: DEEPSEEK_DEFAULT_MAX_USES,
        // what the model-visible side request said is kept with the session, as the harness does
        recordRequest: sent => { ctx.get('agents')?.currentInitiator()?.session.append('web/deepseek-search-llm-request', sent) },
      })).search(request, signal)
    }
    // on the same company's route the conversation's own model searches; otherwise a default, unless told one
    const talking = ctx.get('agents')?.currentInitiator()?.session.requestContext()
    const own = talking !== undefined && backend.routes.includes(talking.provider) ? talking.model : undefined
    const model = env(`${prefix}_SEARCH_MODEL`) || own || MODELS[backend.vendor]
    return backend.vendor === 'anthropic' ? anthropicSearch({ ...base, model }) : openaiSearch({ ...base, model })
  }

  ctx.web.registerSearchProvider({
    id: 'kit',
    // always selectable, so that with no key the tool is withheld (ready) rather than offered and failing
    available: () => true,
    ready: async route => choose(all(), route, wanted()) !== undefined,
    search: async (request, signal) => {
      const backend = choose(all(), request.llmProvider, wanted())
      if (backend === undefined) throw new WebError(`web search is ${describeChoice(all(), request.llmProvider, wanted())}`, 'WEB_PROVIDER_CREDENTIAL_MISSING')
      return run(backend, request, signal)
    },
  })
  // for /status, and for the services there are from now on
  ctx.provide('kitSearch', {
    describe: (route: string) => describeChoice(all(), route, wanted(), `${prefix}_SEARCH`),
    use: (next: Pick<Config, 'services' | 'claimed'>) => { now = next },
  })
}
