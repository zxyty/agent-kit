/**
 * The kit as an application uses it, against a scripted model on this machine (no network, no key). What the model
 * does is chosen by a word in the person's last message; a request without tools (the session title) gets a title.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { configure, createKit, defineTool, planServices, type KitOptions, type SessionEvent } from '../src/index.ts'

const requests: any[] = []
const titleRequests: any[] = []
let server: Server
let base = ''
const made: string[] = []

type Step = { text?: string; call?: { name: string; args: object } }
/** marker in the last user message → what the model does on its first and second request for it */
const SCRIPT: Record<string, Step[]> = {
  'say lantern back': [{ call: { name: 'echo_back', args: { word: 'lantern' } } }, { text: 'the tool said: {tool}' }],
  'two parts': [{ text: 'The answer is 42.', call: { name: 'echo_back', args: { word: 'card' } } }, { text: 'Card placed.' }],
  'stay silent': [{}, {}],
  'in words': [{ text: 'Now in words.' }],
  'ask me': [{ call: { name: 'ask_user_question', args: { questions: [{ id: 'color', question: 'Which color?', options: [{ label: 'red' }, { label: 'blue' }] }] } } }, { text: 'you chose {tool}' }],
  'finish here': [{ call: { name: 'stop_here', args: {} } }, { text: 'this should never be asked for' }],
}

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b: { text?: string }) => b?.text ?? '').join('') : ''

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => { body += c })
    req.on('end', () => {
      if (!req.url?.includes('/chat/completions')) { res.writeHead(404); res.end(); return }
      const asked = JSON.parse(body)
      const messages: any[] = asked.messages ?? []
      const chunk = (delta: object, finish: string | null = null): string =>
        `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (step: Step): void => {
        if (step.text !== undefined) {
          // in two pieces, so a listener sees it stream
          const half = Math.ceil(step.text.length / 2)
          res.write(chunk({ role: 'assistant', content: step.text.slice(0, half) }))
          res.write(chunk({ content: step.text.slice(half) }))
        }
        if (step.call !== undefined) res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: step.call.name, arguments: JSON.stringify(step.call.args) } }] }))
        res.write(chunk({}, step.call !== undefined ? 'tool_calls' : 'stop'))
        res.write('data: [DONE]\n\n')
        res.end()
      }
      if (!Array.isArray(asked.tools) || asked.tools.length === 0) { titleRequests.push(asked); send({ text: 'Stub Title' }); return }
      requests.push(asked)
      const lastUser = [...messages].reverse().find(m => m.role === 'user' && !textOf(m.content).includes('<system-reminder>'))
      const said = textOf(lastUser?.content)
      const after = messages.slice(messages.lastIndexOf(lastUser) + 1)
      const tools = after.filter(m => m.role === 'tool')
      const marker = Object.keys(SCRIPT).find(k => said.includes(k))
      const steps = marker === undefined ? [{ text: 'ok' }] : SCRIPT[marker]!
      const step = steps[Math.min(tools.length, steps.length - 1)]!
      const tool = tools.at(-1)
      send({ ...step, ...step.text === undefined ? {} : { text: step.text.replace('{tool}', textOf(tool?.content)) } })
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

const calledFrom: (string | undefined)[] = []
const echo = defineTool({
  name: 'echo_back',
  description: 'Says a word back, upside down.',
  parameters: { word: { type: 'string', required: true, description: 'Any word.' } },
  output: {
    schema: { type: 'object', additionalProperties: false, properties: { said: { type: 'string', required: true } } },
    render: (_args, value) => [{ type: 'text', text: value.said }],
  },
  async execute(args, exec) {
    calledFrom.push(exec.sessionId)
    return { said: String(args.word).split('').reverse().join('') }
  },
})
const stopHere = defineTool({
  name: 'stop_here',
  description: 'Puts choices in front of the person; the turn ends.',
  parameters: {},
  output: { schema: { type: 'object', additionalProperties: false, properties: { shown: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'shown' }] },
  async execute(_args, exec) { exec.concludeTurn(); return { shown: true } },
})

/** A kit in a fresh home; `requests` emptied. */
async function kitWith(options: KitOptions = {}) {
  const dir = home()
  process.env.DSH_HOME = join(dir, 'runtime')
  requests.length = 0
  titleRequests.length = 0
  const kit = await createKit({ identity: { name: 'test-agent', home: dir }, services: services(), tools: [echo, stopHere], ...options })
  return { kit, dir }
}

const systemOf = (request: any): string => String(request.messages.find((m: { role: string }) => m.role === 'system')?.content ?? '')

describe('an application on the kit', () => {
  it('runs a turn with its own tool, persona and home, the kit\'s search and memory, and streams it', async () => {
    const { kit, dir } = await kitWith({ persona: 'You are test-agent, a scripted helper on {{model}}.' })
    try {
      const session = await kit.session({ cwd: dir })
      const seen: SessionEvent[] = []
      session.on(event => { seen.push(event) })
      const reply = await session.ask('say lantern back')
      expect(reply).toMatchObject({ status: 'completed', toolCalls: 1, toolErrors: 0, messages: ['the tool said: nretnal'] })
      expect(calledFrom.at(-1)).toBe(session.id)                               // the tool knew whose call it was
      const deltas = seen.filter(e => e.type === 'assistant/delta' && e.data.kind === 'text')
      expect(deltas.length).toBeGreaterThan(1)
      expect(deltas.map(e => e.data.text).join('')).toContain('the tool said: nretnal')
      expect(seen.some(e => e.type === 'assistant/start' && typeof e.data.turn === 'number')).toBe(true)
      await expect(Promise.all([session.ask('a'), session.ask('b')])).rejects.toThrow(/still answering/)

      const first = requests[0]
      expect(systemOf(first).startsWith('You are test-agent, a scripted helper on')).toBe(true)
      expect(JSON.stringify(first.messages)).toContain(JSON.stringify(join(dir, 'projects')).slice(1, -1))      // memory notes live in the application's home
      expect(JSON.stringify(first.messages)).toContain('Current working directory')  // it has file tools, so it is told where it is
      expect(first.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('echo_back')
      expect(kit.ctx.get('web').listProviders().search.map((p: { id: string }) => p.id)).toEqual(['kit'])
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('keeps everything the model said, not only its last words', async () => {
    const { kit, dir } = await kitWith()
    try {
      const reply = await (await kit.session({ cwd: dir })).ask('two parts')
      expect(reply.messages).toEqual(['The answer is 42.', 'Card placed.'])
      expect(reply.text).toBe('The answer is 42.\n\nCard placed.')
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('says when the answer is empty, and asks once more when told to', async () => {
    const plain = await kitWith()
    try {
      const reply = await (await plain.kit.session({ cwd: plain.dir })).ask('stay silent')
      expect(reply).toMatchObject({ status: 'empty', text: '', messages: [] })
    } finally {
      await plain.kit.close()
    }
    const retrying = await kitWith({ retryEmpty: true })
    try {
      const reply = await (await retrying.kit.session({ cwd: retrying.dir })).ask('stay silent')
      expect(reply).toMatchObject({ status: 'completed', text: 'Now in words.' })
      expect(requests.some(r => JSON.stringify(r.messages).includes('Answer my previous message in words'))).toBe(true)
    } finally {
      await retrying.kit.close()
    }
  }, 120_000)

  it('puts the model\'s questions to the application, and without a handler the model goes on', async () => {
    const { kit, dir } = await kitWith()
    try {
      const session = await kit.session({ cwd: dir })
      const asked: string[] = []
      session.on(e => { if (e.type === 'question') asked.push(e.data.questions[0].question) })
      const stop = session.onQuestion(question => {
        expect(question.questions[0]).toMatchObject({ id: 'color', question: 'Which color?' })
        setTimeout(() => { expect(session.answer(question.id, [{ id: 'color', selected: ['blue'] }])).toBe(true) }, 50)
      })
      const reply = await session.ask('ask me')
      expect(asked).toEqual(['Which color?'])
      expect(reply.text).toContain('blue')
      stop()
      const unanswered = await session.ask('ask me again')
      expect(unanswered).toMatchObject({ status: 'completed', toolErrors: 1 })
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('lets a tool end the turn, which is not an empty answer to ask again about', async () => {
    const { kit, dir } = await kitWith({ retryEmpty: true })
    try {
      const reply = await (await kit.session({ cwd: dir })).ask('finish here')
      expect(reply).toMatchObject({ status: 'completed', toolCalls: 1, messages: [] })
      expect(requests).toHaveLength(1)                                       // the model was not asked again
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('a question handler that fails ends the question, and the model goes on', async () => {
    const { kit, dir } = await kitWith()
    try {
      const session = await kit.session({ cwd: dir })
      session.onQuestion(() => { throw new Error('no screen to ask on') })
      const reply = await session.ask('ask me')
      expect(reply).toMatchObject({ status: 'completed', toolErrors: 1 })
      expect(session.answer('q1', [{ id: 'color', selected: ['red'] }])).toBe(false)
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('titles a session from what the application lets through, or as it is told', async () => {
    const { kit, dir } = await kitWith({ titleText: text => text.replace(/<page>[\s\S]*?<\/page>/g, '').trim() })
    try {
      const session = await kit.session({ cwd: dir })
      await session.ask('<page>{"space":"releases"}</page> plan the spring release')
      for (let i = 0; i < 50 && session.title() === undefined; i++) await new Promise(r => setTimeout(r, 20))
      expect(session.title() ?? '').not.toContain('<page>')
      for (const request of titleRequests) {
        expect(JSON.stringify(request.messages)).not.toContain('releases')
        expect(JSON.stringify(request.messages)).toContain('plan the spring release')
      }
      session.setTitle('Spring release')
      expect(session.title()).toBe('Spring release')
    } finally {
      await kit.close()
    }
  }, 120_000)

  it('leaves out the plugins and tools it is told to, and what only matters to them', async () => {
    const dir0 = home()
    const patch = join(dir0, 'no-workspace.yml')
    writeFileSync(patch, ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search'].map(id => `- id: ${id}\n  disabled: true\n`).join(''))
    const { kit, dir } = await kitWith({ plugins: { search: false, memory: false }, patches: [patch] })
    try {
      expect(kit.ctx.get('web').listProviders().search.map((p: { id: string }) => p.id)).not.toContain('kit')
      expect(kit.ctx.get('web').listProviders().search.length).toBeGreaterThan(0)
      await (await kit.session({ cwd: dir })).ask('hello')
      const sent = JSON.stringify(requests[0].messages)
      expect(sent).not.toContain(join(dir, 'projects'))
      expect(sent).not.toContain('Current working directory')
      expect(sent).not.toContain('file policy')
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
