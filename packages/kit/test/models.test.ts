import { describe, expect, it } from 'vitest'
import { resolveProfiles } from '../../../runtime/packages/llm/llm-pi-ai/src/config.ts'
import { discoveryFromListing, modelFromListing, withDiscoveredModels } from '../src/discover.ts'
import { parseServicesReport, planServices, type ServiceEntry } from '../src/services.ts'

const gateway = (more: Partial<ServiceEntry> = {}): ServiceEntry => ({ id: 'gw000001', name: 'gw', provider: 'anthropic', baseUrl: 'https://gw.example/ai/anthropic', apiKey: 'uat-test-key-0001', lastModel: 'claude-opus-5-5', ...more })
const profile = (s: ServiceEntry) => {
  const { provider, ...rest } = planServices([s]).rows[0]!.config
  return resolveProfiles({ [provider]: rest as never }).get(provider)!
}

describe('a service declared in full', () => {
  it('carries compat, declared models, the reasoning level and the idle timeout to its route', () => {
    const row = planServices([{
      id: 'x1', name: 'gw', provider: 'openai', baseUrl: 'https://gw.example/v1', apiKey: 'k', lastModel: 'gpt-6.2-sol',
      compat: { supportsStore: false }, reasoning: 'low', streamIdleTimeoutMs: 90_000,
      models: [{ id: 'gpt-6.2-sol', contextWindow: 400_000, maxTokens: 64_000, reasoningEfforts: { low: 'low', high: 'high' } }, { id: 'qwen3-coder' }],
    }]).rows[0]!
    expect(row.config).toMatchObject({ compat: { supportsStore: false }, reasoning: 'low', streamIdleTimeoutMs: 90_000, openModels: true })
    // the last model is declared already, so it is not listed twice; an undeclared one's input is guessed as before
    expect(row.config.models).toEqual([
      { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', contextWindow: 400_000, maxTokens: 64_000, reasoningEfforts: { low: 'low', high: 'high' }, input: ['text', 'image'] },
      { id: 'qwen3-coder', name: 'qwen3-coder', input: ['text'] },
    ])
  })
  it('the runtime takes it, and a declared model reasons only at the levels it offers', () => {
    const p = profile({ id: 'x2', name: 'gw', provider: 'openai', baseUrl: 'https://gw.example/v1', apiKey: 'k', models: [{ id: 'gpt-6.2-sol', reasoningEfforts: { low: 'low', high: 'high' } }] } as ServiceEntry)
    const model = p.piProvider!.getModels().find(m => m.id === 'gpt-6.2-sol')!
    expect(model.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high', medium: null })
  })
  it('a Claude gateway can stop the effort messages and Anthropic\'s descriptions', () => {
    expect(planServices([gateway()]).rows[0]!.config.describedBy).toBe('anthropic')
    expect(planServices([gateway({ describedBy: false })]).rows[0]!.config.describedBy).toBeUndefined()
    const p = profile(gateway({ compat: { supportsMidConvoEffort: false } }))
    const opus = p.piProvider!.getModels().find(m => m.id === 'claude-opus-5-5')!
    expect((opus.compat as Record<string, unknown>).supportsMidConvoEffort).toBe(false)
  })
  it('on an official address, changes a model the catalogue knows and cannot add one', () => {
    const plan = planServices([{ id: 'o1', name: 'OpenAI', provider: 'openai', keyVar: 'OPENAI_API_KEY', models: [{ id: 'gpt-6-luna', contextWindow: 200_000 }, { id: 'my-finetune' }] }])
    const config = plan.rows[0]!.config
    expect(config.models).toBeUndefined()                               // the catalogue stays the list
    expect(config.modelOverrides).toEqual({ 'gpt-6-luna': { contextWindow: 200_000 } })
    expect(plan.warnings).toEqual([expect.stringContaining('my-finetune')])
    const { provider, ...rest } = config
    const p = resolveProfiles({ [provider]: rest as never }).get(provider)!
    expect(p.piProvider!.getModels().find(m => m.id === 'gpt-6-luna')!.contextWindow).toBe(200_000)
    expect(p.piProvider!.getModels().length).toBeGreaterThan(1)
  })
  it('anything else through amend', () => {
    const plan = planServices([gateway()], { amend: (row, s) => ({ ...row, config: { ...row.config, headers: { 'x-team': s.name } } as never }) })
    expect((plan.rows[0]!.config as unknown as { headers: unknown }).headers).toEqual({ 'x-team': 'gw' })
  })
  it('reads the same fields from services.json, and drops an entry that gets them wrong', () => {
    const read = parseServicesReport({ services: [
      { provider: 'openai', baseUrl: 'https://a.example/v1', keyVar: 'A_KEY', compat: { supportsStore: false }, reasoning: 'medium', streamIdleTimeoutMs: 1000, models: [{ id: 'm1', reasoningEfforts: { off: 'none', high: 'high' }, input: ['text'] }] },
      { provider: 'openai', baseUrl: 'https://b.example/v1', keyVar: 'B_KEY', models: [{ id: 'm2', reasoningEfforts: { turbo: 'x' } }] },
      { provider: 'openai', baseUrl: 'https://c.example/v1', keyVar: 'C_KEY', reasoning: 'loud' },
      { provider: 'anthropic', baseUrl: 'https://d.example', keyVar: 'D_KEY', describedBy: false },
    ] })
    expect(read.services.map(s => s.baseUrl)).toEqual(['https://a.example/v1', 'https://d.example'])
    expect(read.services[0]).toMatchObject({ compat: { supportsStore: false }, reasoning: 'medium', streamIdleTimeoutMs: 1000, models: [{ id: 'm1', reasoningEfforts: { off: 'none', high: 'high' }, input: ['text'] }] })
    expect(read.services[1]!.describedBy).toBe(false)
    expect(read.dropped).toHaveLength(2)
  })
})

describe('models a gateway reports about itself', () => {
  const listing = { data: [
    { id: 'gpt-6.2-sol', capabilities: { context_length: 400000, max_output_tokens: 64000, vision: true, apis: ['chat', 'responses'], tools: true, reasoning: { efforts: ['low', 'medium', 'high'] }, chat_tools_require_effort_none: true } },
    { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', capabilities: { context_length: 1000000, vision: true, apis: ['messages'], reasoning: { efforts: ['none', 'low', 'high', 'max'] } } },
    { id: 'embed-1', capabilities: { reasoning: false, input_modalities: ['text'] } },
    { object: 'model' },
  ] }
  it('become declarations', () => {
    const [sol, opus, embed] = discoveryFromListing(listing).models
    expect(sol).toMatchObject({ id: 'gpt-6.2-sol', contextWindow: 400000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' }, apis: ['chat', 'responses'], toolsNeedEffortNone: true })
    expect(opus).toMatchObject({ name: 'Claude Opus 5.5', contextWindow: 1000000, reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' } })
    expect(embed).toMatchObject({ id: 'embed-1', reasoningEfforts: false, input: ['text'] })
    expect(modelFromListing({ object: 'model' })).toBeUndefined()
    // as programs that run a model on one's own machine say it
    expect(modelFromListing({ id: 'q', max_model_len: 65536, input_modalities: ['text', 'image'] })).toEqual({ id: 'q', contextWindow: 65536, input: ['text', 'image'] })
    expect(modelFromListing({ id: 'l', meta: { n_ctx: 32768, n_ctx_train: 262144 } })).toEqual({ id: 'l', contextWindow: 32768 })
  })
  it('say when the service is to be spoken to over the Responses API', () => {
    expect(discoveryFromListing(listing).api).toBeUndefined()                       // a Claude model is not one of them
    expect(discoveryFromListing({ data: [listing.data[0]] }).api).toBe('responses')  // needs none, and does not offer it
    const offersNone = { ...listing.data[0], capabilities: { ...listing.data[0]!.capabilities, reasoning: { efforts: ['none', 'high'] } } }
    expect(discoveryFromListing({ data: [offersNone] }).api).toBeUndefined()
  })
  it('declare an adaptive Claude as one, on the Anthropic protocol', () => {
    const claude = { id: 'claude-opus-5-5', capabilities: { reasoning: { adaptive: true, efforts: ['low', 'high', 'max'] } } }
    expect(modelFromListing(claude, 'anthropic')).toMatchObject({ compat: { forceAdaptiveThinking: true }, reasoningEfforts: { low: 'low', high: 'high', max: 'max' } })
    expect(modelFromListing(claude, 'openai')!.compat).toBeUndefined()
    expect(modelFromListing({ id: 'claude-haiku-5-5', capabilities: { reasoning: { adaptive: false, efforts: ['high'] } } }, 'anthropic')!.compat).toBeUndefined()
    // and the runtime then sends it adaptive thinking
    const p = profile(gateway({ describedBy: false, models: [modelFromListing(claude, 'anthropic')!] }))
    expect((p.piProvider!.getModels().find(m => m.id === 'claude-opus-5-5')!.compat as Record<string, unknown>).forceAdaptiveThinking).toBe(true)
  })
  it('an adaptive Claude with no efforts listed still reasons, and a hand-written compat adds to the listing\'s', async () => {
    expect(modelFromListing({ id: 'claude-sonnet-5-5', capabilities: { reasoning: { adaptive: true } } }, 'anthropic')).toMatchObject({
      compat: { forceAdaptiveThinking: true }, reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
    })
    const fetch = (async () => Response.json({ data: [{ id: 'claude-opus-5-5', capabilities: { reasoning: { adaptive: true, efforts: ['high'] } } }] })) as unknown as typeof globalThis.fetch
    const { services } = await withDiscoveredModels([gateway({ models: [{ id: 'claude-opus-5-5', compat: { supportsMidConvoEffort: false } }] })], { fetch })
    expect(services[0]!.models![0]!.compat).toEqual({ forceAdaptiveThinking: true, supportsMidConvoEffort: false })
  })
  it('send a model that needs the Responses API for tools there', () => {
    const sol = { id: 'gpt-6.2-sol', capabilities: { apis: ['chat', 'responses'], responses_required_for_tools: true } }
    expect(modelFromListing(sol)).toMatchObject({ toolsNeedResponses: true })
    expect(discoveryFromListing({ data: [sol] }).api).toBe('responses')
  })
  it('fill a service\'s declarations, the ones written by hand winning; a service that does not answer is kept as it was', async () => {
    const asked: { url: string; auth: string | null }[] = []
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      asked.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') })
      return String(input).includes('down') ? new Response('no', { status: 502 }) : Response.json({ data: [listing.data[0]] })
    }) as typeof globalThis.fetch
    const { services, warnings } = await withDiscoveredModels([
      { id: 'a', name: 'up', provider: 'openai', baseUrl: 'https://up.example/v1', keyVar: 'UP_KEY', models: [{ id: 'gpt-6.2-sol', contextWindow: 1000 }] },
      { id: 'b', name: 'up2', provider: 'openai', baseUrl: 'https://up2.example/v1', keyVar: 'UP_KEY' },
      { id: 'c', name: 'down', provider: 'openai', baseUrl: 'https://down.example/v1', keyVar: 'UP_KEY' },
    ], { fetch, env: { UP_KEY: 'k-1' } })
    expect(asked[0]).toEqual({ url: 'https://up.example/v1/models', auth: 'Bearer k-1' })
    // what is written by hand wins field by field; the rest comes from the listing
    expect(services[0]!.models).toEqual([{ id: 'gpt-6.2-sol', contextWindow: 1000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } }])
    expect(services[1]).toMatchObject({ api: 'responses', models: [{ id: 'gpt-6.2-sol', contextWindow: 400000 }] })
    expect(services[1]!.models![0]).not.toHaveProperty('apis')
    expect(services[2]!.models).toBeUndefined()
    expect(warnings).toEqual([expect.stringContaining('down')])
  })
})
