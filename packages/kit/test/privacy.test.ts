import { readFileSync } from 'node:fs'
// @ts-expect-error js-yaml ships no types of its own
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const patch = load(readFileSync(new URL('../config/kit.patch.yml', import.meta.url), 'utf8')) as { id?: string; config?: Record<string, unknown> }[]

describe('what leaves this machine', () => {
  it('does not send the session log to DeepSeek (the harness does unless told not to)', () => {
    expect(patch.find(row => row.id === 'session-log-deepseek')?.config).toEqual({ enabled: false })
  })
})
