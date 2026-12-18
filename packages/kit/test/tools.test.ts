import { describe, expect, it } from 'vitest'
import { defineTool } from '../src/tools.ts'

describe('a tool of the application\'s own', () => {
  const seen: unknown[] = []
  const tool = defineTool({
    name: 'probe',
    description: 'Looks at its call.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute(_args, exec) {
      seen.push(exec.sessionId, 'sessionId' in exec, exec.callId)
      exec.concludeTurn()
      return { ok: true }
    },
  })
  const context = () => {
    const concluded = new Set<unknown>()
    const exec = { callId: 'c1', name: 'probe', arguments: {}, agent: { session: { id: 's-7' } }, signal: new AbortController().signal,
      concludeTurn(this: unknown) { concluded.add(this) }, deferContext() {} }
    return { exec, concluded }
  }
  it('knows its session, and ends the turn on the runtime\'s own context', async () => {
    seen.length = 0
    const { exec, concluded } = context()
    await tool.execute({}, exec as never)
    expect(seen).toEqual(['s-7', true, 'c1'])
    expect(concluded.has(exec)).toBe(true)
  })
  it('still runs on a context the runtime has frozen', async () => {
    seen.length = 0
    const { exec } = context()
    Object.freeze(exec)
    await expect(tool.execute({}, exec as never)).resolves.toEqual({ ok: true })
    expect(seen).toEqual(['s-7', false, 'c1'])
  })
})
