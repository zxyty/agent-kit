import { createServer, type IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { anthropicSearch, openaiSearch, tavilySearch } from '../src/backends.ts'
import { backends, choose, describeChoice, type SearchService } from '../src/choose.ts'

const sources = (env: Record<string, string>, services: SearchService[] = [], claimed: string[] = []) => backends({ env: n => env[n], services, claimed })
const vendors = (...args: Parameters<typeof sources>) => sources(...args).map(b => `${b.vendor}:${b.keyEnv}`)

describe('which search', () => {
  it('follows the company the conversation is on', () => {
    const all = sources({ DEEPSEEK_API_KEY: 'd', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', TAVILY_API_KEY: 't' })
    expect(choose(all, 'deepseek-official')?.vendor).toBe('deepseek')
    expect(choose(all, 'anthropic')?.vendor).toBe('anthropic')
    expect(choose(all, 'openai')?.vendor).toBe('openai')
    expect(choose(all, 'my-gateway-1a2b')?.vendor).toBe('tavily')
    expect(choose(all, 'anthropic', 'deepseek')?.vendor).toBe('deepseek')
    expect(choose(all, 'anthropic', 'off')).toBeUndefined()
  })

  it('uses the key of a saved service, under the route that service has', () => {
    const all = sources({ AGENT_KIT_SERVICE_KEY_x: 'k' }, [{ vendor: 'deepseek', route: 'deepseek-1a2b', keyEnv: 'AGENT_KIT_SERVICE_KEY_x' }])
    expect(choose(all, 'deepseek-1a2b')).toMatchObject({ vendor: 'deepseek', keyEnv: 'AGENT_KIT_SERVICE_KEY_x' })
    expect(describeChoice(all, 'deepseek-1a2b')).toBe('deepseek (key: the saved service)')
  })

  it("never reads a gateway's key as the company's", () => {
    expect(vendors({ OPENAI_API_KEY: 'gw', OPENAI_BASE_URL: 'https://gw.example/v1' })).toEqual([])
    expect(vendors({ OPENAI_API_KEY: 'gw' }, [], ['OPENAI_API_KEY'])).toEqual([])
    expect(vendors({ ANTHROPIC_API_KEY: 'p', ANTHROPIC_BASE_URL: 'https://proxy.example' })).toEqual([])
    expect(vendors({ DEEPSEEK_API_KEY: 'p', DEEPSEEK_BASE_URL: 'https://proxy.example' })).toEqual([])
    // a search address of the person's own says where the DeepSeek key should go
    expect(sources({ DEEPSEEK_API_KEY: 'p', DEEPSEEK_BASE_URL: 'x', DEEPSEEK_SEARCH_BASE_URL: 'https://s.example/v1' })[0]).toMatchObject({ vendor: 'deepseek', baseURL: 'https://s.example/v1' })
  })

  it('says why there is none', () => {
    expect(describeChoice([], 'x')).toContain('TAVILY_API_KEY')
    expect(describeChoice([], 'x', 'openai')).toContain('no key')
    expect(vendors({ DEEPSEEK_API_KEY: '  ' })).toEqual([])
    expect(describeChoice([], 'x', 'google')).toContain('is not one of')
    expect(choose(sources({ TAVILY_API_KEY: 't' }), 'x', ' Tavily ')?.vendor).toBe('tavily')
  })
})

const servers: { close: () => void }[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

/** A local stand-in for a company's address; records what arrived. */
async function standIn(reply: (n: number) => { status?: number; body: unknown }) {
  const seen: { url: string; headers: IncomingMessage['headers']; body: any }[] = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', c => { text += c })
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(text) })
      const { status = 200, body } = reply(seen.length)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  servers.push(server)
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

const message = (content: unknown[], stop = 'end_turn') => ({ body: { id: 'm', type: 'message', role: 'assistant', model: 'm', content, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } } })
const result = { type: 'web_search_tool_result', tool_use_id: 's', content: [{ type: 'web_search_result', url: 'https://a.example', title: 'A', encrypted_content: 'x', page_age: 'today' }] }

describe('Anthropic search', () => {
  it('sends the server tool, continues a paused turn, and returns sources with what was cited', async () => {
    const s = await standIn(n => n === 1 ? message([result], 'pause_turn')
      : message([{ type: 'text', text: 'A says so.', citations: [{ type: 'web_search_result_location', url: 'https://a.example', title: 'A', cited_text: 'so', encrypted_index: 'i' }] }]))
    const got = await anthropicSearch({ query: 'q', apiKey: 'k', model: 'claude-opus-5-5', baseURL: s.url })
    expect(got).toEqual({ content: 'A says so.', sources: [{ url: 'https://a.example', title: 'A', snippet: 'so', publishedAt: 'today' }], truncated: false })
    expect(s.seen).toHaveLength(2)
    expect(s.seen[0]!.headers['x-api-key']).toBe('k')
    expect(s.seen[0]!.headers.authorization).toBeUndefined()
    expect(s.seen[0]!.body).toMatchObject({ model: 'claude-opus-5-5', fallbacks: 'default', tools: [{ type: 'web_search_20250305', name: 'web_search' }] })
    expect(s.seen[1]!.body.messages).toHaveLength(2)
  })

  it('keeps the results of the searches that worked when a later one is refused', async () => {
    const s = await standIn(() => message([result, { type: 'web_search_tool_result', tool_use_id: 't', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }], 'max_tokens'))
    const got = await anthropicSearch({ query: 'q', apiKey: 'k', model: 'claude-opus-5-5', baseURL: s.url })
    expect(got.sources.map(x => x.url)).toEqual(['https://a.example'])
    expect(got.truncated).toBe(true)
  })

  it('reports an error result, and asks no fallback of a model without one', async () => {
    const s = await standIn(() => message([{ type: 'web_search_tool_result', tool_use_id: 's', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }]))
    await expect(anthropicSearch({ query: 'q', apiKey: 'k', model: 'claude-haiku-5-5', baseURL: s.url })).rejects.toThrow('unavailable')
    expect(s.seen[0]!.body.fallbacks).toBeUndefined()
  })
})

describe('OpenAI search', () => {
  it('requires a search and returns cited then consulted sources', async () => {
    const s = await standIn(() => ({ body: { id: 'r', object: 'response', output: [
      { type: 'web_search_call', id: 'w', status: 'completed', action: { type: 'search', query: 'q', sources: [{ type: 'url', url: 'https://b.example' }, { type: 'url', url: 'https://a.example' }] } },
      { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'found', annotations: [{ type: 'url_citation', url: 'https://a.example', title: 'A', start_index: 0, end_index: 1 }] }] },
    ] } }))
    const got = await openaiSearch({ query: 'q', apiKey: 'k', model: 'gpt-6.2-astra', baseURL: s.url })
    expect(got).toEqual({ content: 'found', sources: [{ url: 'https://a.example', title: 'A' }, { url: 'https://b.example' }], truncated: false })
    expect(s.seen[0]!.url).toBe('/responses')
    expect(s.seen[0]!.headers.authorization).toBe('Bearer k')
    expect(s.seen[0]!.body).toMatchObject({ tools: [{ type: 'web_search' }], tool_choice: 'required' })
  })
})

describe('OpenAI failure', () => {
  it('says why a failed turn failed', async () => {
    const s = await standIn(() => ({ body: { id: 'r', object: 'response', status: 'failed', error: { code: 'server_error', message: 'it broke' }, output: [] } }))
    await expect(openaiSearch({ query: 'q', apiKey: 'k', model: 'm', baseURL: s.url })).rejects.toThrow('it broke')
  })
})

describe('Tavily search', () => {
  it('maps results and reports a refusal by status', async () => {
    const s = await standIn(n => n === 1 ? { body: { results: [{ url: 'https://t.example', title: 'T', content: 'c' }, { title: 'no url' }] } } : { status: 401, body: {} })
    expect(await tavilySearch({ query: 'q', apiKey: 'k', maxResults: 50, baseURL: s.url })).toEqual({ sources: [{ url: 'https://t.example', title: 'T', snippet: 'c' }], truncated: false })
    expect(s.seen[0]!.body).toEqual({ query: 'q', max_results: 20 })
    await expect(tavilySearch({ query: 'q', apiKey: 'k', baseURL: s.url })).rejects.toThrow('401')
  })
})
