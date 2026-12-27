/** Services connected, changed and removed while the application runs. */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { configure, planServices, plannedModels, start, useServices, type ServiceEntry } from '../src/index.ts'

const asked: { model: string; key: string | undefined }[] = []
let server: Server, base = '', home = '', ctx: any
const before = { ...process.env }

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => { body += c })
    req.on('end', () => {
      const { model } = JSON.parse(body)
      asked.push({ model, key: req.headers.authorization })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const [delta, finish] of [[{ role: 'assistant', content: `from ${model}` }, null], [{}, 'stop']] as const) {
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  home = mkdtempSync(join(tmpdir(), 'kit-live-'))
  for (const k of Object.keys(process.env)) if (/_API_KEY$|AUTH_TOKEN$|^DSH_HOME$/.test(k)) delete process.env[k]
  configure({ name: 'live', envPrefix: 'LIVE', home })
  ctx = await start({ services: planServices([one]), foreignSkills: false })
}, 60_000)

afterAll(async () => {
  await ctx?.fiber.dispose()
  configure()
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
  Object.assign(process.env, before)
  await new Promise(resolve => server.close(resolve))
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const one: ServiceEntry = { id: 'aaaa11', name: 'One', provider: 'openai', get baseUrl() { return base }, keyless: true, lastModel: 'one-large', lastOk: '2026-01-01T00:00:00Z' } as ServiceEntry
const two = (more: Partial<ServiceEntry> = {}): ServiceEntry => ({ id: 'bbbb22', name: 'Two', provider: 'openai', baseUrl: base, apiKey: 'key-one', lastModel: 'two-large', models: [{ id: 'two-large' }, { id: 'two-small' }], lastOk: '2026-01-02T00:00:00Z', ...more })
const listed = async (): Promise<string[]> => {
  const llm = ctx.get('llm'), out: string[] = []
  for (const p of llm.listProviders()) if (/^(one|two|openai)/.test(p.id)) for (const m of await llm.listModels(p.id)) out.push(`${p.id}/${m.id}`)
  return out.sort()
}
const ask = async (provider: string, model: string): Promise<string> => {
  let said = ''
  for await (const c of ctx.get('llm').stream({ provider, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) if (c.type === 'text-delta') said += c.text ?? c.delta ?? ''
  return said
}
const planned = (plan: ReturnType<typeof planServices>): string[] => plannedModels(plan).map(m => `${m.provider}/${m.id}`).sort()

it('one connected is there at once, with its key', async () => {
  expect(await listed()).toEqual(['one-aaaa/one-large'])
  const plan = planServices([one, two()])
  expect(await useServices(ctx, plan)).toBe(true)
  expect(await listed()).toEqual(['one-aaaa/one-large', 'two-bbbb/two-large', 'two-bbbb/two-small'])
  // what is said before anything runs is what the running application lists
  expect(planned(plan)).toEqual(await listed())
  expect(await ask('two-bbbb', 'two-small')).toBe('from two-small')
  expect(asked.at(-1)).toEqual({ model: 'two-small', key: 'Bearer key-one' })
  // the same again changes nothing
  expect(await useServices(ctx, planServices([one, two()]))).toBe(false)
})

it('a new key and other models of one take the place of what it had', async () => {
  await useServices(ctx, planServices([one, two({ apiKey: 'key-two', models: [{ id: 'two-large' }, { id: 'two-new' }] })]))
  expect(await listed()).toEqual(['one-aaaa/one-large', 'two-bbbb/two-large', 'two-bbbb/two-new'])
  await ask('two-bbbb', 'two-new')
  expect(asked.at(-1)).toEqual({ model: 'two-new', key: 'Bearer key-two' })
})

it('one removed is gone, the others stay; two changes at once end as the last', async () => {
  await Promise.all([useServices(ctx, planServices([two()])), useServices(ctx, planServices([one]))])
  expect(await listed()).toEqual(['one-aaaa/one-large'])
  expect(await ask('one-aaaa', 'one-large')).toBe('from one-large')
})

it('one that cannot be taken is left out and said; the others are there, and it is tried again', async () => {
  const good = planServices([one, two()]), bad = { ...good.rows[0]!, id: 'not-a-row', name: undefined as never }
  const plan = { ...good, rows: [bad, ...good.rows] }
  await expect(useServices(ctx, plan)).rejects.toThrow('not-a-row')
  expect(await listed()).toEqual(['one-aaaa/one-large', 'two-bbbb/two-large', 'two-bbbb/two-small'])
  await expect(useServices(ctx, plan)).rejects.toThrow('not-a-row')
  expect(await useServices(ctx, good)).toBe(false)
  await useServices(ctx, planServices([one]))
})

it('two of one name are told apart, the one used last without a number', () => {
  const names = plannedModels(planServices([two({ id: 'dddd44', apiKey: 'old', lastOk: '2025-01-01T00:00:00Z' }), two(), one])).map(m => m.service)
  expect([...new Set(names)]).toEqual(['Two', 'One', 'Two (2)'])
})

it('an official address brings its catalogue, the same before and after', async () => {
  const plan = planServices([one, { id: 'cccc33', name: 'OpenAI', provider: 'openai', apiKey: 'k', lastModel: 'gpt-5', lastOk: '2026-01-03T00:00:00Z' }])
  await useServices(ctx, plan)
  const now = await listed()
  expect(now.length).toBeGreaterThan(5)
  expect(planned(plan)).toEqual(now)
})
