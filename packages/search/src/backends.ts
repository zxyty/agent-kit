/**
 * The searches themselves. DeepSeek's is the harness's own; these are the ones it does not ship.
 * Each takes the address to dial so the wire format is testable against a local server.
 */
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'

export interface Call {
  readonly query: string
  readonly apiKey: string
  readonly model: string
  readonly signal?: AbortSignal
  /** The company's own address unless a test says otherwise. */
  readonly baseURL?: string
}

/** Searches one query may spend. */
const MAX_USES = 3
/** Models whose requests can ask the service to hand a refusal to a fallback model. */
const FALLBACKS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'])

function failure(vendor: string, error: unknown, signal: AbortSignal | undefined): WebError {
  if (error instanceof WebError) return error
  if (signal?.aborted === true) return new WebError(`${vendor} search aborted`, 'WEB_ABORTED', { cause: error })
  return new WebError(`${vendor} search failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
}

/** Sources by address, the first mention winning, later ones filling in what it lacked. */
function merged(sources: readonly WebSearchSource[]): WebSearchSource[] {
  const byUrl = new Map<string, WebSearchSource>()
  for (const s of sources) byUrl.set(s.url, { ...s, ...byUrl.get(s.url) })
  return [...byUrl.values()]
}

/** Anthropic: a Messages turn with the web search server tool. */
export async function anthropicSearch(call: Call): Promise<WebSearchResult> {
  try {
    const client = new Anthropic({ apiKey: call.apiKey, authToken: null, baseURL: call.baseURL ?? 'https://api.anthropic.com' })
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: `Search the web for: ${call.query}\nReply with a short summary of what the results say.` }]
    const cited: WebSearchSource[] = []
    const found: WebSearchSource[] = []
    let text = ''
    let searched = false
    let refused: string | undefined
    let unfinished = false
    // a long search turn is paused by the service and continued by sending it back
    for (let round = 0; round < 3; round++) {
      const response = await client.beta.messages.create({
        model: call.model,
        max_tokens: 4096,
        messages,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_USES }],
        ...FALLBACKS.has(call.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as never } : {},
      }, call.signal === undefined ? {} : { signal: call.signal })
      if (response.stop_reason === 'refusal') throw new WebError('Anthropic declined this search', 'WEB_PROVIDER_ERROR')
      for (const block of response.content) {
        if (block.type === 'web_search_tool_result') {
          // an error arrives as one object where the results would be; the other searches of the turn still count
          if (!Array.isArray(block.content)) { refused = block.content.error_code; continue }
          searched = true
          for (const r of block.content) found.push({ url: r.url, ...r.title ? { title: r.title } : {}, ...r.page_age ? { publishedAt: r.page_age } : {} })
        } else if (block.type === 'text') {
          text += block.text
          for (const c of block.citations ?? []) if (c.type === 'web_search_result_location') cited.push({ url: c.url, ...c.title ? { title: c.title } : {}, snippet: c.cited_text })
        }
      }
      unfinished = response.stop_reason === 'pause_turn' || response.stop_reason === 'max_tokens'
      if (response.stop_reason !== 'pause_turn') break
      messages.push({ role: 'assistant', content: response.content as Anthropic.Beta.BetaContentBlockParam[] })
    }
    if (!searched) throw new WebError(refused === undefined ? 'Anthropic returned no search results (the model did not search)' : `Anthropic search failed: ${refused}`, 'WEB_PROVIDER_ERROR')
    return { ...text.trim() === '' ? {} : { content: text.trim() }, sources: merged([...cited, ...found]), truncated: unfinished }
  } catch (error) {
    throw failure('Anthropic', error, call.signal)
  }
}

/** OpenAI: a Responses turn that has to search. */
export async function openaiSearch(call: Call): Promise<WebSearchResult> {
  try {
    const client = new OpenAI({ apiKey: call.apiKey, organization: null, project: null, baseURL: call.baseURL ?? 'https://api.openai.com/v1' })
    const response = await client.responses.create({
      model: call.model,
      input: `Search the web for: ${call.query}\nReply with a short summary of what the results say.`,
      tools: [{ type: 'web_search' }],
      tool_choice: 'required',
      include: ['web_search_call.action.sources'],
    }, call.signal === undefined ? {} : { signal: call.signal })
    if (response.status === 'failed') throw new WebError(`OpenAI search failed: ${response.error?.message ?? 'no reason given'}`, 'WEB_PROVIDER_ERROR')
    const cited: WebSearchSource[] = []
    const consulted: WebSearchSource[] = []
    let text = ''
    for (const item of response.output) {
      if (item.type === 'web_search_call') {
        const action = item.action as { sources?: readonly { url?: string }[] } | undefined
        for (const s of action?.sources ?? []) if (typeof s.url === 'string' && /^https?:/.test(s.url)) consulted.push({ url: s.url })
      } else if (item.type === 'message') {
        for (const part of item.content) {
          if (part.type !== 'output_text') continue
          text += part.text
          for (const a of part.annotations) if (a.type === 'url_citation') cited.push({ url: a.url, ...a.title ? { title: a.title } : {} })
        }
      }
    }
    const sources = merged([...cited, ...consulted])
    if (sources.length === 0) throw new WebError('OpenAI returned no sources', 'WEB_PROVIDER_ERROR')
    return { ...text.trim() === '' ? {} : { content: text.trim() }, sources, truncated: response.status === 'incomplete' }
  } catch (error) {
    throw failure('OpenAI', error, call.signal)
  }
}

/** Tavily: a plain search API, for conversations whose own service has none. */
export async function tavilySearch(call: Omit<Call, 'model'> & { readonly maxResults?: number }): Promise<WebSearchResult> {
  try {
    const response = await fetch(`${call.baseURL ?? 'https://api.tavily.com'}/search`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'authorization': `Bearer ${call.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: call.query, max_results: Math.min(20, call.maxResults ?? 8) }),
      ...call.signal === undefined ? {} : { signal: call.signal },
    })
    if (!response.ok) throw new WebError(`Tavily search failed: HTTP ${response.status}`, 'WEB_PROVIDER_ERROR')
    const body = await response.json() as { results?: readonly { url?: unknown; title?: unknown; content?: unknown; published_date?: unknown }[] }
    const sources = (body.results ?? []).flatMap(r => typeof r.url !== 'string' ? [] : [{
      url: r.url,
      ...typeof r.title === 'string' && r.title !== '' ? { title: r.title } : {},
      ...typeof r.content === 'string' && r.content !== '' ? { snippet: r.content } : {},
      ...typeof r.published_date === 'string' && r.published_date !== '' ? { publishedAt: r.published_date } : {},
    }])
    return { sources: merged(sources), truncated: false }
  } catch (error) {
    throw failure('Tavily', error, call.signal)
  }
}
