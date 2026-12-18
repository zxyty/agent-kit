import { describe, expect, it } from 'vitest'
import { describedModel, resolveRouteModels } from '../../../runtime/packages/llm/llm-pi-ai/src/catalog.ts'
import { openModel } from '../../../runtime/packages/llm/llm-pi-ai/src/adapter.ts'
import { resolveProfiles } from '../../../runtime/packages/llm/llm-pi-ai/src/config.ts'
import { planServices } from '../src/services.ts'

const route = (models: { id: string }[], describedBy?: string) => resolveRouteModels({
  provider: 'gw-anthropic', api: 'anthropic-messages', baseURL: 'https://gw.example/ai/anthropic/default', models,
  ...describedBy === undefined ? {} : { describedBy },
  defaultContextWindow: 1_000_000, defaultMaxTokens: 128_000, defaultInput: ['text'],
})

describe('a gateway\'s Claude models, described as Anthropic describes them', () => {
  it('takes capacities and reasoning from the Anthropic catalogue, and where they are served from the route', () => {
    const [haiku] = route([{ id: 'claude-haiku-5-5' }], 'anthropic').models
    const official = describedModel('anthropic', 'claude-haiku-5-5', 'anthropic-messages')!
    expect(haiku).toMatchObject({ provider: 'gw-anthropic', baseUrl: 'https://gw.example/ai/anthropic/default', api: 'anthropic-messages', maxTokens: official.maxTokens, contextWindow: official.contextWindow, reasoning: official.reasoning })
    expect(haiku!.input).toEqual(official.input)
    // without it, a model the route only names is a guess: the route's defaults, no reasoning
    const [guessed] = route([{ id: 'claude-haiku-5-5' }]).models
    expect(guessed).toMatchObject({ maxTokens: 128_000, input: ['text'] })
  })
  it('leaves out the server-side fallbacks, which name the official service\'s models', () => {
    const fable = describedModel('anthropic', 'claude-fable-5', 'anthropic-messages')
    expect(fable).toBeDefined()
    expect((fable!.compat as Record<string, unknown>).allowedFallbackModels).toBeUndefined()
    expect((route([{ id: 'claude-fable-5' }], 'anthropic').models[0]!.compat as Record<string, unknown>).allowedFallbackModels).toBeUndefined()
  })
  it('borrows nothing for a model the catalogue does not know, or over another protocol', () => {
    expect(describedModel('anthropic', 'claude-unknown-9', 'anthropic-messages')).toBeUndefined()
    expect(describedModel('anthropic', 'claude-opus-5-5', 'openai-completions')).toBeUndefined()
    expect(describedModel(undefined, 'claude-opus-5-5', 'anthropic-messages')).toBeUndefined()
  })
})

describe('what a gateway model reads', () => {
  const profileFor = (lastModel: string) => {
    const { provider, ...rest } = planServices([{ id: 'abcd1234', name: 'gw', provider: 'openai', baseUrl: 'https://gw.example/v1', apiKey: 'uat-test-key-0001', lastModel } as never]).rows[0]!.config
    return resolveProfiles({ [provider]: rest as never }).get(provider)!
  }
  it('the last model by its name; another model the route never listed by the route, not by the last one', () => {
    const viaDeepseek = profileFor('deepseek-chat')
    expect(viaDeepseek.piProvider!.getModels()[0]!.input).toEqual(['text'])
    expect(openModel(viaDeepseek, 'gpt-6-luna')!.input).toEqual(['text', 'image'])
    expect(profileFor('gpt-6-luna').piProvider!.getModels()[0]!.input).toEqual(['text', 'image'])
  })
})
