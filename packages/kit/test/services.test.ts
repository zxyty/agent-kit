import { describe, expect, it } from 'vitest'
import { KEYLESS, parseServices, parseServicesReport, planServices, guessInput } from '../src/services.ts'

const file = (...services: unknown[]) => ({ version: 1, services })
const plan = (...services: unknown[]) => planServices(parseServices(file(...services)))

describe('reading the file', () => {
  it('drops what cannot be used instead of repairing it', () => {
    const got = parseServices(file(
      { provider: 'openai', keyVar: 'OK' },
      { provider: 'openai' },                                               // no key at all
      { provider: 'gemini', keyVar: 'X' },                                  // not a provider this file knows
      { provider: 'openai', baseUrl: 'ftp://x', keyVar: 'X' },              // unusable address: not "no address"
      { provider: 'openai', baseUrl: 'http://example.com/v1', keyVar: 'X' },// a key in clear over the network
      { provider: 'openai', baseUrl: 'https://u:p@h/v1', keyVar: 'X' },
      'junk', null,
    ))
    expect(got.map(s => s.keyVar)).toEqual(['OK'])
  })
  it('allows plain http to this machine, and keeps an Anthropic gateway\'s address under the same rules', () => {
    const got = parseServices(file({ provider: 'openai', baseUrl: 'http://localhost:8000/v1/', keyless: true }, { provider: 'anthropic', baseUrl: 'https://gw.example/ai/anthropic/default/', keyVar: 'A', api: 'responses' }, { provider: 'anthropic', baseUrl: 'http://gw.example/x', keyVar: 'B' }))
    expect(got[0]?.baseUrl).toBe('http://localhost:8000/v1')
    expect(got[1]).toMatchObject({ baseUrl: 'https://gw.example/ai/anthropic/default' })
    expect(got[1]?.api).toBeUndefined()
    expect(got).toHaveLength(2)
  })
  it('derives the id and tells the same address with another key apart', () => {
    const [a, b] = parseServices(file({ provider: 'openai', baseUrl: 'https://h/v1', keyVar: 'A' }, { provider: 'openai', baseUrl: 'https://h/v1/', keyVar: 'B' }))
    expect(a?.id).not.toBe(b?.id)
    expect(parseServices(file({ provider: 'openai', baseUrl: 'https://h/v1', keyVar: 'A', id: 'forged' }))[0]?.id).toBe(a?.id)
  })
})

describe('planning routes', () => {
  it('a gateway\'s Claude models: the Anthropic protocol at its address, described as Anthropic describes them', () => {
    const p = plan({ provider: 'anthropic', baseUrl: 'https://gw.example/ai/anthropic/default', apiKey: 'k', lastModel: 'claude-sonnet-5-5', lastOk: '2026-12-14T00:00:00Z' },
      { provider: 'openai', baseUrl: 'https://gw.example/ai/openai/default/v1', apiKey: 'k', lastModel: 'gpt-5.6-luna' })
    const claude = p.rows.find(r => r.config.api === 'anthropic-messages')!
    expect(claude.config).toMatchObject({ baseURL: 'https://gw.example/ai/anthropic/default', describedBy: 'anthropic', models: [{ id: 'claude-sonnet-5-5' }], openModels: true, displayName: 'gw.example · Anthropic' })
    expect(claude.config.openaiApi).toBeUndefined()
    expect(p.rows.find(r => r.config.api === 'openai-completions')!.config).toMatchObject({ openaiApi: 'auto', displayName: 'gw.example' })
    expect(p.start).toEqual({ provider: claude.config.provider, model: 'claude-sonnet-5-5' })
    expect(p.search).toEqual([])
  })
  it('a gateway\'s models read pictures unless known to take text alone; official routes keep their catalogue', () => {
    const p = plan({ provider: 'openai', baseUrl: 'https://gw.example/ai/openai/default/v1', apiKey: 'k', lastModel: 'gpt-6-luna' },
      { provider: 'openai', name: 'Proxy', baseUrl: 'https://proxy.example/v1', apiKey: 'k', lastModel: 'deepseek-chat' },
      { provider: 'openai', keyVar: 'OPENAI_API_KEY' })
    const by = (m: string) => p.rows.find(r => r.config.models?.[0]?.id === m)!.config
    expect(by('gpt-6-luna')).toMatchObject({ defaultInput: ['text', 'image'], models: [{ input: ['text', 'image'] }] })
    expect(by('deepseek-chat').models![0]!.input).toEqual(['text'])
    expect(p.rows.find(r => r.config.provider === 'openai')!.config.defaultInput).toBeUndefined()
    expect(guessInput('qwen2.5-vl-72b')).toEqual(['text', 'image'])
    expect(guessInput('qwen3-coder')).toEqual(['text'])
    // (Qwen itself, from 3.5 on)
    for (const id of ['qwen2.5-72b-instruct', 'qwen3-32b', 'Qwen/Qwen3-8B', 'qwen1.5-7b']) expect(guessInput(id), id).toEqual(['text'])
    for (const id of ['qwen3.5-plus', 'qwen4-35b-a3b', 'Qwen/Qwen4-35B-A3B', 'local-qwen', 'qwen3-vl-8b']) expect(guessInput(id), id).toEqual(['text', 'image'])
    // DeepSeek's older API models refuse a picture; flash reads one, and v4 takes one without failing
    expect(guessInput('deepseek-reasoner')).toEqual(['text'])
    expect(guessInput('deepseek-v3')).toEqual(['text'])
    expect(guessInput('deepseek-flash')).toEqual(['text', 'image'])
    expect(guessInput('deepseek-v4-pro')).toEqual(['text', 'image'])
  })
  it('the official addresses are the runtime\'s own routes, reading the key from its variable', () => {
    const p = plan({ provider: 'openai', keyVar: 'OPENAI_API_KEY' }, { provider: 'anthropic', keyVar: 'ANTHROPIC_API_KEY' })
    expect(p.rows.map(r => [r.config.provider, r.config.apiKeyEnv, r.config.baseURL])).toEqual([['openai', 'OPENAI_API_KEY', undefined], ['anthropic', 'ANTHROPIC_API_KEY', undefined]])
    expect(Object.keys(p.secrets)).toEqual([])
  })
  it('another address is a route of its own that speaks the OpenAI protocol', () => {
    const p = plan({ provider: 'openai', name: 'Acme Gateway', baseUrl: 'https://gw.acme.example/v1', keyVar: 'ACME_KEY', lastModel: 'acme-large' })
    const row = p.rows[0]!
    expect(row.config).toMatchObject({ displayName: 'Acme Gateway', apiKeyEnv: 'ACME_KEY', api: 'openai-completions', baseURL: 'https://gw.acme.example/v1', models: [{ id: 'acme-large' }] })
    expect(row.config.provider).toMatch(/^acme-gateway-[0-9a-f]{4}$/)
  })
  it('a key written in the file never becomes a row value; it travels as a made-up variable', () => {
    const p = plan({ provider: 'openai', baseUrl: 'https://h/v1', apiKey: 'sk-secret-123' })
    expect(JSON.stringify(p.rows)).not.toContain('sk-secret-123')
    const [name, value] = Object.entries(p.secrets)[0]!
    expect(p.rows[0]!.config.apiKeyEnv).toBe(name)
    expect(name).toMatch(/^AGENT_KIT_SERVICE_KEY_/)
    expect(value).toBe('sk-secret-123')
  })
  it('a keyless service is told a placeholder', () => {
    expect(Object.values(plan({ provider: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', keyless: true }).secrets)).toEqual([KEYLESS])
  })
  it('a second service on the same official address is not offered, with a reason', () => {
    const p = plan({ provider: 'openai', keyVar: 'A', lastOk: '2026-01-02T00:00:00Z' }, { provider: 'openai', keyVar: 'B', lastOk: '2026-01-01T00:00:00Z' })
    expect(p.rows).toHaveLength(1)
    expect(p.rows[0]!.config.apiKeyEnv).toBe('A')
    expect(p.warnings[0]).toMatch(/already uses the official address/)
  })
  it('carries query parameters to the route', () => {
    const p = plan({ provider: 'openai', baseUrl: 'https://h/v1', keyVar: 'K', extraQuery: { 'api-version': '1' } })
    expect(p.warnings).toEqual([])
    expect(p.rows[0]!.config.query).toEqual({ 'api-version': '1' })
    expect(p.rows[0]!.config.apiKeyHeader).toBeUndefined()
  })
  it('an Azure address: the key goes in api-key, and a deployment named after the model follows it', () => {
    const p = plan({ provider: 'openai', baseUrl: 'https://r.openai.azure.com/openai/deployments/gpt-6-luna', keyVar: 'K', extraQuery: { 'api-version': '2026-portal-version' }, lastModel: 'gpt-6-luna' })
    expect(p.rows[0]!.config).toMatchObject({ query: { 'api-version': '2026-portal-version' }, apiKeyHeader: 'api-key', deploymentFollowsModel: true, openModels: true })
    // a deployment named otherwise is the person's own naming: every model goes to it
    expect(plan({ provider: 'openai', baseUrl: 'https://r.openai.azure.com/openai/deployments/prod', keyVar: 'K', lastModel: 'gpt-6-luna' }).rows[0]!.config.deploymentFollowsModel).toBeUndefined()
    // a gateway keeps the bearer header unless the file says otherwise
    expect(plan({ provider: 'openai', baseUrl: 'https://gw.example.com/openai/deployments/gpt-6-luna', keyVar: 'K' }).rows[0]!.config.apiKeyHeader).toBeUndefined()
    expect(plan({ provider: 'openai', baseUrl: 'https://gw.example.com/v1', keyVar: 'K', keyHeader: 'x-api-key' }).rows[0]!.config.apiKeyHeader).toBe('x-api-key')
    expect(plan({ provider: 'openai', baseUrl: 'https://r.openai.azure.com/openai/v1', keyless: true }).rows[0]!.config.apiKeyHeader).toBeUndefined()
  })
  it('a key header that is not a plain name is refused', () => {
    expect(parseServicesReport({ services: [{ provider: 'openai', baseUrl: 'https://h/v1', keyVar: 'K', keyHeader: 'Authorization' }] }).dropped[0]).toMatch(/keyHeader/)
    expect(parseServicesReport({ services: [{ provider: 'openai', baseUrl: 'https://h/v1', keyVar: 'K', keyHeader: 'a b' }] }).dropped[0]).toMatch(/keyHeader/)
  })
})

describe('where to start', () => {
  it('starts on the service that worked last, with the model it used', () => {
    const p = plan(
      { provider: 'openai', baseUrl: 'https://old/v1', keyVar: 'A', lastModel: 'm-old', lastOk: '2026-01-01T00:00:00Z' },
      { provider: 'openai', baseUrl: 'https://new/v1', keyVar: 'B', lastModel: 'm-new', lastOk: '2026-03-01T00:00:00Z' },
      { provider: 'openai', baseUrl: 'https://never/v1', keyVar: 'C', lastModel: 'm-never' },
    )
    expect(p.start?.model).toBe('m-new')
    expect(p.rows.some(r => r.config.provider === p.start?.provider)).toBe(true)
  })
  it('has no opinion without a history', () => {
    expect(plan({ provider: 'openai', keyVar: 'A' }).start).toBeUndefined()
  })
})
