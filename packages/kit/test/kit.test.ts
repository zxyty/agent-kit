/**
 * The kit as an application uses it: started with a name, a persona and a tool of its own, against a scripted
 * model on this machine (no network, no key). Round one calls the tool; round two answers with what it returned.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { configure, createKit, defineTool, planServices } from '../src/index.ts'

const requests: any[] = []
let server: Server
let base = ''
const made: string[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => { body += c })
    req.on('end', () => {
      if (!req.url?.includes('/chat/completions')) { res.writeHead(404); res.end(); return }
      const asked = JSON.parse(body)
      requests.push(asked)
      const tool = [...asked.messages ?? []].reverse().find((m: { role: string }) => m.role === 'tool')
      const chunk = (delta: object, finish: string | null = null): string =>
        `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (tool === undefined) {
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'echo_back', arguments: '{"word":"lantern"}' } }] }))
        res.write(chunk({}, 'tool_calls'))
      } else {
        res.write(chunk({ role: 'assistant', content: `the tool said: ${typeof tool.content === 'string' ? tool.content : JSON.stringify(tool.content)}` }))
        res.write(chunk({}, 'stop'))
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

afterAll(async () => {
  configure()
  await new Promise(resolve => server.close(resolve))
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

const home = (): string => { const dir = mkdtempSync(join(tmpdir(), 'kit-test-')); made.push(dir); return dir }
const services = () => planServices([{ id: 'stub01', name: 'stub', provider: 'openai', baseUrl: base, keyless: true, lastModel: 'stub-model', lastOk: '2026-01-01T00:00:00Z' }])

const echo = defineTool({
  name: 'echo_back',
  description: 'Says a word back, upside down.',
  parameters: { word: { type: 'string', required: true, description: 'Any word.' } },
  output: {
    schema: { type: 'object', additionalProperties: false, properties: { said: { type: 'string', required: true } } },
    render: (_args, value) => [{ type: 'text', text: value.said }],
  },
  async execute(args) { return { said: String((args as { word: string }).word).split('').reverse().join('') } },
})

describe('an application on the kit', () => {
  it('runs a turn with its own tool, persona and home, and the kit\'s search and memory', async () => {
    const dir = home()
    process.env.DSH_HOME = join(dir, 'runtime')
    const kit = await createKit({
      identity: { name: 'test-agent', home: dir },
      persona: 'You are test-agent, a scripted helper on {{model}}.',
      services: services(),
      tools: [echo],
    })
    try {
      const session = await kit.session({ cwd: dir })
      const seen: string[] = []
      session.on(event => { seen.push(event.type) })
      const reply = await session.ask('say lantern back')
      expect(reply).toMatchObject({ status: 'completed', toolCalls: 1, toolErrors: 0 })
      expect(reply.text).toContain('nretnal')
      expect(seen).toContain('tool/call')
      await expect(Promise.all([session.ask('a'), session.ask('b')])).rejects.toThrow(/still answering/)

      const first = requests[0]
      const system = String(first.messages.find((m: { role: string }) => m.role === 'system')?.content ?? '')
      expect(system.startsWith('You are test-agent, a scripted helper on')).toBe(true)
      expect(JSON.stringify(first.messages)).toContain(join(dir, 'projects'))      // memory notes live in the application's home
      expect(first.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('echo_back')
      expect(kit.ctx.get('web').listProviders().search.map((p: { id: string }) => p.id)).toEqual(['kit'])
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('leaves out the plugins it is told to, and the runtime\'s own search comes back', async () => {
    const dir = home()
    process.env.DSH_HOME = join(dir, 'runtime')
    requests.length = 0
    const kit = await createKit({ identity: { name: 'bare-agent', home: dir }, services: services(), plugins: { search: false, memory: false } })
    try {
      expect(kit.ctx.get('web').listProviders().search.map((p: { id: string }) => p.id)).not.toContain('kit')
      expect(kit.ctx.get('web').listProviders().search.length).toBeGreaterThan(0)
      const session = await kit.session({ cwd: dir })
      await session.ask('hello')
      expect(JSON.stringify(requests[0].messages)).not.toContain(join(dir, 'projects'))
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('refuses to start without any way to a model', async () => {
    const dir = home()
    const saved = { ...process.env }
    for (const k of ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete process.env[k]
    try {
      await expect(createKit({ identity: { name: 'no-key', home: dir } })).rejects.toThrow(/no model service/)
    } finally {
      Object.assign(process.env, saved)
    }
  })
})
