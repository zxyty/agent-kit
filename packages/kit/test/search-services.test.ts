import { describe, expect, it } from 'vitest'
import { parseServices, planServices } from '../src/services.ts'

const plan = (...services: object[]) => planServices(parseServices({ services }))

describe('which saved services can search', () => {
  it("knows a company's own address however it was saved", () => {
    const got = plan(
      { provider: 'openai', baseUrl: 'https://api.openai.com/v1', keyVar: 'OPENAI_API_KEY' },
      { provider: 'openai', baseUrl: 'https://api.deepseek.com', keyVar: 'DEEPSEEK_API_KEY' },
      { provider: 'anthropic', keyVar: 'ANTHROPIC_API_KEY' },
    )
    expect(got.search.map(s => s.vendor).sort()).toEqual(['anthropic', 'deepseek', 'openai'])
    expect(got.claimed).toEqual([])
  })

  it("claims a gateway's variable, look-alike addresses included", () => {
    const got = plan(
      { provider: 'openai', baseUrl: 'https://gw.example/v1', keyVar: 'OPENAI_API_KEY' },
      { provider: 'openai', baseUrl: 'https://api.openai.com.evil.example/v1', keyVar: 'OTHER_KEY' },
    )
    expect(got.search).toEqual([])
    expect([...got.claimed].sort()).toEqual(['OPENAI_API_KEY', 'OTHER_KEY'])
  })
})
