import { describe, expect, it } from 'vitest'
import { adaptForParamError, adaptMessagesForError, adaptResponsesForError, deploymentOf, forgetParamChanges, routeFetch } from '../../../runtime/packages/llm/llm-pi-ai/src/route-fetch.ts'
import { forgetProtocols, moveOnAfter, plannedWires, responsesBaseOf } from '../../../runtime/packages/llm/llm-pi-ai/src/protocol.ts'

import { whenTooLarge } from '../../../runtime/packages/llm/llm-pi-ai/src/stream.ts'

const seen: { url: string; auth: string | null; apiKey: string | null; body: string | null }[] = []
const base = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const req = input instanceof Request ? input : new Request(input, init)
  seen.push({ url: req.url, auth: req.headers.get('authorization'), apiKey: req.headers.get('api-key'), body: req.body === null ? null : await req.text() })
  return new Response('{}')
}
const AZ = 'https://r.openai.azure.com/openai/deployments/gpt-6-luna'

describe('a route that addresses its service beyond a base URL', () => {
  it('changes nothing when the route says nothing', async () => {
    seen.length = 0
    await routeFetch({}, { id: 'm', baseUrl: 'https://gw/v1' }, base)('https://gw/v1/models', { headers: { authorization: 'Bearer k' } })
    expect(seen[0]).toEqual({ url: 'https://gw/v1/models', auth: 'Bearer k', apiKey: null, body: null })
  })
  it('sends no key to a service that takes none, the placeholder neither', async () => {
    seen.length = 0
    await routeFetch({ keyless: true }, { id: 'm', baseUrl: 'https://gw/v1' }, base)('https://gw/v1/models', { headers: { authorization: 'Bearer not-needed' } })
    expect(seen[0]).toMatchObject({ url: 'https://gw/v1/models', auth: null })
  })
  it('adds the query, moves the key to its header, and sends the model to its own deployment', async () => {
    seen.length = 0
    const f = routeFetch({ query: { 'api-version': '2026-portal-version' }, apiKeyHeader: 'api-key', deploymentFollowsModel: true }, { id: 'gpt-6-astra', baseUrl: AZ }, base)
    await f(`${AZ}/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k1', 'content-type': 'application/json' }, body: '{"model":"gpt-6-astra"}' })
    expect(seen[0]).toEqual({ url: 'https://r.openai.azure.com/openai/deployments/gpt-6-astra/chat/completions?api-version=2026-portal-version', auth: null, apiKey: 'k1', body: '{"model":"gpt-6-astra"}' })
  })
  it('keeps the deployment for the model it names, and a parameter the request already has', async () => {
    seen.length = 0
    const f = routeFetch({ query: { 'api-version': 'a' }, deploymentFollowsModel: true }, { id: 'gpt-6-luna', baseUrl: AZ }, base)
    await f(`${AZ}/chat/completions?api-version=b`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{}' })
    expect(seen[0]).toMatchObject({ url: `${AZ}/chat/completions?api-version=b`, auth: 'Bearer k' })
  })
  it('does not touch a deployment whose name only starts the same', async () => {
    seen.length = 0
    const f = routeFetch({ deploymentFollowsModel: true }, { id: 'x', baseUrl: AZ }, base)
    await f('https://r.openai.azure.com/openai/deployments/gpt-6-luna-x/chat/completions', { method: 'POST', body: '{}' })
    expect(seen[0]!.url).toBe('https://r.openai.azure.com/openai/deployments/gpt-6-luna-x/chat/completions')
  })
  it('handles a Request object as input', async () => {
    seen.length = 0
    const f = routeFetch({ query: { v: '1' }, apiKeyHeader: 'api-key' }, { id: 'm', baseUrl: 'https://gw/v1' }, base)
    await f(new Request('https://gw/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer z' }, body: 'hello' }))
    expect(seen[0]).toEqual({ url: 'https://gw/v1/chat/completions?v=1', auth: null, apiKey: 'z', body: 'hello' })
  })
  it('a key moved into its own header is never carried along a redirect', async () => {
    let redirect: RequestRedirect | undefined
    const spy = async (_i: string | URL | Request, init?: RequestInit): Promise<Response> => { redirect = init?.redirect; return new Response('{}') }
    await routeFetch({ apiKeyHeader: 'api-key' }, { id: 'm', baseUrl: 'https://gw/v1' }, spy)('https://gw/v1/x', { headers: { authorization: 'Bearer k' } })
    expect(redirect).toBe('error')
    await routeFetch({ query: { v: '1' } }, { id: 'm', baseUrl: 'https://gw/v1' }, spy)('https://gw/v1/x', { headers: { authorization: 'Bearer k' } })
    expect(redirect).toBeUndefined()
  })
  it('reads the deployment an address names', () => {
    expect(deploymentOf(AZ)).toBe('gpt-6-luna')
    expect(deploymentOf(`${AZ}/`)).toBe('gpt-6-luna')
    expect(deploymentOf('https://gw/v1')).toBeUndefined()
  })
})

const LUNA_TOOLS = "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'."
const err = (message: string): Response => new Response(JSON.stringify({ error: { message } }), { status: 400 })

describe('a Chat Completions request a service refuses for one parameter', () => {
  it('is repaired and sent again, and the repair is remembered for that address and model', async () => {
    forgetParamChanges()
    const bodies: Record<string, unknown>[] = []
    const service = async (_i: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(b)
      if ('max_tokens' in b) return err("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.")
      if ('temperature' in b) return err("Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.")
      if (b.reasoning_effort !== 'none') return err(LUNA_TOOLS)
      return new Response('{"ok":true}')
    }
    const f = routeFetch({ query: { 'api-version': '2024-10-21' } }, { id: 'gpt-6-luna', baseUrl: AZ }, service)
    const first = { model: 'gpt-6-luna', max_tokens: 100, temperature: 0.2, tools: [{ type: 'function' }], messages: [] }
    const r = await f(`${AZ}/chat/completions`, { method: 'POST', body: JSON.stringify(first) })
    expect(await r.text()).toBe('{"ok":true}')
    // Luna's tools need reasoning off on this API: known up front, so only the two parameters cost a refusal each
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'none' })
    expect(bodies).toHaveLength(3)
    expect(bodies[2]).toEqual({ model: 'gpt-6-luna', max_completion_tokens: 100, tools: [{ type: 'function' }], messages: [], reasoning_effort: 'none' })
    bodies.length = 0
    await f(`${AZ}/chat/completions`, { method: 'POST', body: JSON.stringify(first) })
    expect(bodies).toHaveLength(1)                                   // sent already repaired
    bodies.length = 0
    await routeFetch({}, { id: 'gpt-6-astra', baseUrl: AZ }, service)(`${AZ}/chat/completions`, { method: 'POST', body: JSON.stringify({ ...first, model: 'gpt-6-astra' }) })
    expect(bodies.length).toBeGreaterThan(1)                         // another model learns for itself
  })
  it('hands back an error it cannot repair as the service sent it', async () => {
    forgetParamChanges()
    let calls = 0
    const f = routeFetch({}, { id: 'm', baseUrl: 'https://gw/v1' }, async () => { calls++; return err('model not found') })
    const r = await f('https://gw/v1/chat/completions', { method: 'POST', body: '{"model":"m","max_tokens":5}' })
    expect(r.status).toBe(400)
    expect(await r.text()).toContain('model not found')
    expect(calls).toBe(1)
  })
  it('leaves other paths and bodies alone', async () => {
    forgetParamChanges()
    let calls = 0
    const f = routeFetch({}, { id: 'm', baseUrl: 'https://gw/v1' }, async () => { calls++; return err("'max_tokens' unsupported, use 'max_completion_tokens'") })
    await f('https://gw/v1/responses', { method: 'POST', body: '{"max_tokens":5}' })
    expect(calls).toBe(1)
  })
  it('knows each repair and when not to make one', () => {
    expect(adaptForParamError({ max_completion_tokens: 5 }, 'Unrecognized request argument supplied: max_completion_tokens')).toEqual({ body: { max_tokens: 5 }, change: 'max_tokens' })
    expect(adaptForParamError({ response_format: {}, x: 1 }, 'response_format json_schema is not supported')).toEqual({ body: { x: 1 }, change: 'drop-response-format' })
    expect(adaptForParamError({ reasoning_effort: 'low' }, "Unsupported parameter: 'reasoning_effort'")).toEqual({ body: {}, change: 'drop-reasoning-effort' })
    expect(adaptForParamError({ tools: [{}], reasoning_effort: 'none' }, LUNA_TOOLS)).toBeNull()
    expect(adaptForParamError({ tools: [{}], reasoning_effort: 'none' }, "reasoning_effort does not support 'none' with this model")).toBeNull()
    expect(adaptForParamError({ max_tokens: 5 }, 'rate limited')).toBeNull()
  })
})

describe('which OpenAI protocol a request goes over', () => {
  const GW = 'https://gw.example/v1'
  it('plans Chat Completions first, the Responses API where the model needs it', () => {
    forgetProtocols()
    expect(plannedWires('auto', GW, 'deepseek-v4-pro', true)).toEqual(['openai-completions', 'openai-responses'])
    expect(plannedWires('auto', GW, 'gpt-6-astra', true)).toEqual(['openai-responses'])
    expect(plannedWires('auto', GW, 'gpt-6.1-sol', true)).toEqual(['openai-responses'])
    expect(plannedWires('auto', GW, 'gpt-6-astra', false)).toEqual(['openai-completions', 'openai-responses'])
    // Luna keeps its reasoning on Responses; a deployment address is known to serve Chat Completions
    expect(plannedWires('auto', GW, 'gpt-6-luna', true)).toEqual(['openai-responses', 'openai-completions'])
    expect(plannedWires('auto', AZ, 'gpt-6-luna', true)).toEqual(['openai-completions', 'openai-responses'])
    expect(plannedWires('chat', GW, 'gpt-6-astra', true)).toEqual(['openai-completions'])
    expect(plannedWires('responses', GW, 'm', false)).toEqual(['openai-responses'])
  })
  it('reaches the Responses API beside an Azure deployment', () => {
    expect(responsesBaseOf(AZ)).toBe('https://r.openai.azure.com/openai')
    expect(responsesBaseOf(`${GW}/`)).toBe(GW)
  })
  it('moves on only for a refusal that says so, and learns only when told the next protocol answered', () => {
    forgetProtocols()
    const demand = { status: 400, text: "Function tools are not supported for gpt-6-x in /v1/chat/completions. Use /v1/responses." }
    expect(moveOnAfter('openai-completions', { status: 400, text: 'model not found' }, GW, 'm', true)).toBeUndefined()
    expect(moveOnAfter('openai-completions', { status: 401, text: 'bad key' }, GW, 'm', true)).toBeUndefined()
    expect(moveOnAfter('openai-completions', demand, GW, 'gpt-6-x', false)).toBeUndefined()   // no tools: not this
    const lesson = moveOnAfter('openai-completions', demand, GW, 'gpt-6-x', true)
    expect(lesson).toBeTypeOf('function')
    expect(plannedWires('auto', GW, 'gpt-6-x', true)[0]).toBe('openai-completions')        // not yet: nothing answered
    lesson!()
    expect(plannedWires('auto', GW, 'gpt-6-x', true)).toEqual(['openai-responses'])
    // a service without the Responses route: Luna stays on Chat Completions from then on
    moveOnAfter('openai-responses', { status: 404, text: 'Not Found' }, GW, 'gpt-6-luna', true)!()
    expect(plannedWires('auto', GW, 'gpt-6-luna', true)).toEqual(['openai-completions'])
    // Chat Completions not served for a model: everything over Responses (here refused already, so it stays put)
    forgetProtocols()
    moveOnAfter('openai-completions', { status: 404, text: 'no route' }, GW, 'm', false)!()
    expect(plannedWires('auto', GW, 'm', false)).toEqual(['openai-responses'])
  })
  it('repairs a Responses request the way the old provider did', () => {
    const body = { model: 'm', input: [{ role: 'developer', content: [{ type: 'input_text', text: 'be brief' }] }, { role: 'user', content: 'hi' }], instructions: 'sys', reasoning: { effort: 'high', summary: 'auto' }, include: ['reasoning.encrypted_content'], store: false, prompt_cache_key: 'k', max_output_tokens: 9 }
    expect(adaptResponsesForError(body, "Invalid value: 'developer'. Supported values are: 'user', 'assistant', 'system'.")).toMatchObject({ change: 'developer-to-instructions', body: { instructions: 'sys\n\nbe brief', input: [{ role: 'user', content: 'hi' }] } })
    expect(adaptResponsesForError(body, 'Unsupported parameter: include (encrypted_content)')?.change).toBe('drop-stateless')
    expect(adaptResponsesForError({ reasoning: { effort: 'high', summary: 'auto' } }, 'Your organization must be verified to generate reasoning summaries')).toEqual({ body: { reasoning: { effort: 'high' } }, change: 'drop-reasoning-summary' })
    expect(adaptResponsesForError({ prompt_cache_key: 'k' }, 'Unrecognized request argument supplied: prompt_cache_key')?.change).toBe('drop-prompt-cache-key')
    expect(adaptResponsesForError({ max_output_tokens: 9 }, 'unknown parameter max_output_tokens')?.change).toBe('drop-max-output-tokens')
    expect(adaptResponsesForError(body, 'rate limited')).toBeNull()
  })
  it('keeps the Responses API in view when the repair it offered alongside is refused too', async () => {
    forgetParamChanges()
    forgetProtocols()
    const said: string[] = []
    const service = async (_i: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>
      return b.reasoning_effort === 'none'
        ? err("Unsupported value: 'reasoning_effort' does not support 'none' with this model.")
        : err("Function tools with reasoning_effort are not supported for gpt-5.6-astra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.")
    }
    const f = routeFetch({}, { id: 'gpt-5.6-astra', baseUrl: GW }, service, r => { said.push(r.text) })
    const r = await f(`${GW}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'gpt-5.6-astra', tools: [{ type: 'function' }], messages: [] }) })
    expect(await r.text()).toContain("does not support 'none'")          // the caller sees the last answer
    expect(moveOnAfter('openai-completions', { status: 400, text: said[0]! }, GW, 'gpt-5.6-astra', true)).toBeTypeOf('function')
  })
  it('tells the plan what a refusal said, after any repair', async () => {
    const seenRefusals: { status: number; text: string }[] = []
    const f = routeFetch({}, { id: 'm', baseUrl: GW }, async () => new Response('{"error":{"message":"Not Found"}}', { status: 404 }), r => { seenRefusals.push(r) })
    const r = await f(`${GW}/responses`, { method: 'POST', body: '{"model":"m"}' })
    expect(r.status).toBe(404)
    expect(await r.text()).toContain('Not Found')                      // still readable by whoever made the request
    expect(seenRefusals).toEqual([{ status: 404, text: '{"error":{"message":"Not Found"}}' }])
  })
})

describe('a gateway in front of Claude that does not take every beta', () => {
  const body = {
    model: 'claude-sonnet-5-5', max_tokens: 64000, stream: true,
    thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: { effort: 'high' },
    tools: [{ name: 'read', input_schema: {}, eager_input_streaming: true }, { name: 'web', input_schema: {}, defer_loading: true }],
    messages: [{ role: 'user', content: 'hi' }],
  }
  it('drops the one field a refusal names, then the betas when a beta is refused', () => {
    const a = adaptMessagesForError(body, '{"error":{"message":"tools.0.eager_input_streaming: Extra inputs are not permitted"}}', true)!
    expect(a.change).toBe('drop-eager-input-streaming')
    expect((a.body.tools as object[])[0]).toEqual({ name: 'read', input_schema: {} })
    expect((a.body.tools as object[])[1]).toEqual(body.tools[1])
    const b = adaptMessagesForError(body, 'thinking.block_binding: Extra inputs are not permitted', true)!
    expect(b).toMatchObject({ change: 'drop-block-binding', body: { thinking: { type: 'adaptive', display: 'summarized' } } })
    expect(adaptMessagesForError(body, 'invalid beta flag', true)).toEqual({ body, change: 'drop-betas' })
    expect(adaptMessagesForError(body, 'invalid beta flag', false)).toBeNull()
    expect(adaptMessagesForError(body, 'messages: roles must alternate', true)).toBeNull()
    expect(adaptMessagesForError(body, 'output_config: Extra inputs are not permitted', true)!.change).toBe('drop-output-config')
    expect(adaptMessagesForError(body, 'tools.1.defer_loading: unexpected field', true)!.change).toBe('drop-defer-loading')
  })
  it('sends again without the header and ?beta=true, and the next request goes out without them', async () => {
    forgetParamChanges()
    const seen: Array<{ url: string; beta: string | null; binding: boolean }> = []
    const base = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const b = JSON.parse(String(init?.body)) as { thinking?: { block_binding?: unknown } }
      const beta = new Headers(init?.headers).get('anthropic-beta')
      seen.push({ url: String(input), beta, binding: b.thinking?.block_binding !== undefined })
      if (beta !== null) return new Response('{"message":"Unsupported anthropic-beta header: thinking-binding-controls-2026-08-01"}', { status: 400 })
      if (b.thinking?.block_binding !== undefined) return new Response('{"message":"thinking.block_binding: Extra inputs are not permitted"}', { status: 400 })
      return new Response('{}', { status: 200 })
    }
    const f = routeFetch({}, { id: 'claude-sonnet-5-5', baseUrl: 'https://gw.example/ai/anthropic/default' }, base)
    const url = 'https://gw.example/ai/anthropic/default/v1/messages?beta=true'
    const init = { method: 'POST', headers: { 'anthropic-beta': 'thinking-binding-controls-2026-08-01', 'x-api-key': 'k' }, body: JSON.stringify(body) }
    expect((await f(url, init)).status).toBe(200)
    expect(seen).toEqual([
      { url, beta: 'thinking-binding-controls-2026-08-01', binding: true },
      { url: 'https://gw.example/ai/anthropic/default/v1/messages', beta: null, binding: true },
      { url: 'https://gw.example/ai/anthropic/default/v1/messages', beta: null, binding: false },
    ])
    seen.length = 0
    expect((await f(url, init)).status).toBe(200)
    expect(seen).toEqual([{ url: 'https://gw.example/ai/anthropic/default/v1/messages', beta: null, binding: false }])
    forgetParamChanges()
  })
})

describe('what a model declares decides the repairs', () => {
  const toolsBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', function: { name: 'x' } }], reasoning_effort: 'high' }
  const refusal = "Function tools with reasoning_effort are not supported for gpt-6.2-sol in /v1/chat/completions. Please use /v1/responses instead, or set reasoning_effort to 'none'."
  it('sends reasoning_effort none only to a model that offers it', () => {
    expect(adaptForParamError(toolsBody, refusal)?.change).toBe('reasoning-effort-none')
    expect(adaptForParamError(toolsBody, refusal, false)).toBeNull()
  })
  it('a model declared without none is refused once, and the refusal is left to name the Responses API', async () => {
    forgetParamChanges()
    const sent: string[] = []
    const refuse = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => { sent.push(String(init?.body)); return new Response(refusal, { status: 400 }) }
    let told = ''
    const model = { id: 'gpt-6.2-sol', baseUrl: 'https://gw/v1', thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' } }
    const response = await routeFetch({}, model, refuse, r => { told = r.text })('https://gw/v1/chat/completions', { method: 'POST', body: JSON.stringify(toolsBody) })
    expect(response.status).toBe(400)
    expect(sent).toHaveLength(1)
    expect(sent.some(b => b.includes('"none"'))).toBe(false)
    expect(told).toContain('/v1/responses')
  })
  it('does not presume none for a model named like one that needs it but declared without it', async () => {
    forgetParamChanges()
    const sent: string[] = []
    const ok = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => { sent.push(String(init?.body)); return new Response('{}') }
    const body = JSON.stringify({ ...toolsBody, model: 'gpt-6-luna' })
    await routeFetch({}, { id: 'gpt-6-luna', baseUrl: 'https://gw/v1' }, ok)('https://gw/v1/chat/completions', { method: 'POST', body })
    await routeFetch({}, { id: 'gpt-6-luna', baseUrl: 'https://gw/v1', thinkingLevelMap: { high: 'high' } }, ok)('https://gw/v1/chat/completions', { method: 'POST', body })
    expect(JSON.parse(sent[0]!).reasoning_effort).toBe('none')
    expect(JSON.parse(sent[1]!).reasoning_effort).toBe('high')
  })
})

describe('a Claude gateway that refuses the effort in the conversation, or thinking turned off the old way', () => {
  const withEffort = {
    model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [], output_config: { effort: 'low' } }, { role: 'assistant', content: 'a' }, { role: 'system', content: [], output_config: { effort: 'medium' } }],
  }
  it('moves the effort to the top of the request', () => {
    const fix = adaptMessagesForError(withEffort, 'messages.1.output_config: Extra inputs are not permitted', false)
    expect(fix?.change).toBe('effort-to-top-level')
    expect(fix!.body.messages).toEqual([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'a' }])
    expect(fix!.body.output_config).toEqual({ effort: 'medium' })
  })
  it('leaves the effort where it is when the refusal is about another message', () => {
    expect(adaptMessagesForError(withEffort, 'messages.0.content: Input should be a valid list', false)).toBeNull()
    expect(adaptMessagesForError(withEffort, 'messages.3: Extra inputs are not permitted', false)?.change).toBe('effort-to-top-level')
  })
  it('turns thinking off the way the model asks', () => {
    const fix = adaptMessagesForError({ model: 'claude-opus-5-5', thinking: { type: 'disabled' }, messages: [] }, 'To turn thinking off on this model, send thinking: {type: between_tools}', false)
    expect(fix).toEqual({ body: { model: 'claude-opus-5-5', thinking: { type: 'between_tools' }, messages: [] }, change: 'thinking-off-between-tools' })
  })
  it('learns both, so the next request goes out right the first time', async () => {
    forgetParamChanges()
    const sent: any[] = []
    let n = 0
    const gw = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)); sent.push(body); n++
      if (body.messages.some((m: any) => m.output_config !== undefined)) return new Response('messages.1.output_config: Extra inputs are not permitted', { status: 400 })
      return new Response('{}')
    }
    const f = routeFetch({}, { id: 'claude-opus-5-5', baseUrl: 'https://gw/ai/anthropic' }, gw)
    await f('https://gw/ai/anthropic/v1/messages', { method: 'POST', body: JSON.stringify(withEffort) })
    expect(n).toBe(2)
    await f('https://gw/ai/anthropic/v1/messages', { method: 'POST', body: JSON.stringify(withEffort) })
    expect(n).toBe(3)
    expect(sent[2].output_config).toEqual({ effort: 'medium' })
  })
})

describe('a request refused for its size', () => {
  const refused = (message: string) => ({ kind: 'error', failure: { message, code: 'INVALID_REQUEST' } }) as never
  it('goes again with the older half of its pictures left out, down to none; without any the conversation is compacted', () => {
    const next = (images: number) => (whenTooLarge(refused('413 "内容太长了"'), images) as { failure: { code: string; offloadImages?: number } }).failure
    expect([5, 2, 1].map(n => [next(n).code, next(n).offloadImages])).toEqual([['IMAGE_OFFLOAD_REQUIRED', 3], ['IMAGE_OFFLOAD_REQUIRED', 1], ['IMAGE_OFFLOAD_REQUIRED', 1]])
    expect(next(0)).toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '413 "内容太长了"' })
    expect(whenTooLarge(refused('<html>413 Request Entity Too Large</html>'), 1)).toMatchObject({ failure: { code: 'IMAGE_OFFLOAD_REQUIRED' } })
  })
  it('any other end stays what it is', () => {
    for (const r of [refused('400 bad parameter 413'), { kind: 'stop' } as never]) expect(whenTooLarge(r, 3)).toBe(r)
  })
})
