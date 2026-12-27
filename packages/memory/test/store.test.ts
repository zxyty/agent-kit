import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INDEX_LINES, forgetNote, listNotes, memoryDir, readIndex } from '../src/store.ts'
import { apply } from '../src/index.ts'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })
const write = (name: string, text: string): void => { fs.writeFileSync(path.join(dir, name), text) }

describe('the index the model is shown', () => {
  it('is MEMORY.md as written, or nothing', () => {
    expect(readIndex(dir)).toBe('')
    write('MEMORY.md', '- [Deploy](deploy.md) — staging first\n')
    expect(readIndex(dir)).toBe('- [Deploy](deploy.md) — staging first')
  })
  it('is cut when too long, and says so', () => {
    write('MEMORY.md', Array.from({ length: INDEX_LINES + 50 }, (_, i) => `- [n${i}](n${i}.md) — x`).join('\n'))
    const shown = readIndex(dir).split('\n')
    expect(shown).toHaveLength(INDEX_LINES + 1)
    expect(shown.at(-1)).toContain('was cut here')
  })
})

describe('the notes, for /memory', () => {
  it('lists files with their description, the old layout too, and forgets one with its index line', () => {
    write('deploy.md', '---\nname: deploy\ndescription: staging goes first\ntype: project\n---\nNo rollback in production.\n')
    write('old.md', '# old\n\nsomething the old version kept\n')
    write('MEMORY.md', '- [Deploy](deploy.md) — staging\n- [Old](old.md) — old\n')
    expect(listNotes(dir).map(n => [n.name, n.description]).sort()).toEqual([['deploy', 'staging goes first'], ['old', 'something the old version kept']])
    expect(forgetNote(dir, 'deploy')).toBe(true)
    expect(forgetNote(dir, 'deploy')).toBe(false)
    expect(forgetNote(dir, '../escape')).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8')).toBe('- [Old](old.md) — old\n')
  })
})

describe('where they live', () => {
  it('per project under the application home, or where the environment says', () => {
    expect(memoryDir('/work/a', { home: '/h' }, {}).replaceAll('\\', '/')).toMatch(/^\/h\/projects\/[0-9a-f]{16}\/memory$/)
    expect(memoryDir('/work/a', { home: '/h' }, {})).not.toBe(memoryDir('/work/b', { home: '/h' }, {}))
    expect(memoryDir('/x', {}, { AGENT_KIT_MEMORY_DIR: '/m' })).toBe('/m')
    expect(memoryDir('/x', { envPrefix: 'MY_AGENT' }, { MY_AGENT_MEMORY_DIR: '/n' })).toBe('/n')
  })
})

describe('the plugin', () => {
  it('adds no tools: guidance, the directory and the index in context, and a write grant per session', () => {
    const sections: { text: string }[] = []
    const contexts: { text: (a: { session: unknown }) => string }[] = []
    const handlers = new Map<string, (p: { agent: unknown }) => void>()
    const granted: string[] = []
    let released = 0
    const effects: (() => void)[] = []
    const ctx = {
      systemPrompt: { section: (s: { text: string }) => sections.push(s), context: (c: never) => contexts.push(c), getSectionOrder: () => 0, getContextOrder: () => 0 },
      effect: (fn: () => () => void) => { effects.push(fn()) },
      on: (name: string, fn: (p: { agent: unknown }) => void) => { handlers.set(name, fn) },
      get: (name: string) => name === 'sandboxPolicy' ? { registerWritableRoot: (_s: unknown, d: string) => { granted.push(d); return () => { released++ } } } : undefined,
    }
    const prior = process.env.AGENT_KIT_MEMORY_DIR
    process.env.AGENT_KIT_MEMORY_DIR = path.join(dir, 'm')
    try {
      apply(ctx as never)
      expect(sections[0]!.text).toContain('MEMORY.md')
      expect(contexts[0]!.text({ session: { header: { cwd: dir } } })).toContain('nothing has been remembered')
      const agent = { session: { header: { cwd: dir } } }
      handlers.get('agent/created')!({ agent })
      expect(granted).toEqual([fs.realpathSync(path.join(dir, 'm'))])
      fs.writeFileSync(path.join(dir, 'm', 'MEMORY.md'), '- [A](a.md) — a\n')
      expect(contexts[0]!.text({ session: { header: { cwd: dir } } })).toContain('- [A](a.md) — a')
      handlers.get('agent/created')!({ agent })                   // created again: the first grant goes
      expect(released).toBe(1)
      handlers.get('agent/disposed')!({ agent })
      expect(released).toBe(2)
      handlers.get('agent/created')!({ agent })
      for (const off of effects) off()                              // the plugin going away takes its grants with it
      expect(released).toBe(3)
      const link = path.join(dir, 'link')
      fs.symlinkSync(path.join(dir, 'm'), link)
      process.env.AGENT_KIT_MEMORY_DIR = link
      expect(contexts[0]!.text({ session: { header: { cwd: dir } } })).toContain(`Memory directory: ${fs.realpathSync(path.join(dir, 'm'))}\n`)
    } finally {
      if (prior === undefined) delete process.env.AGENT_KIT_MEMORY_DIR
      else process.env.AGENT_KIT_MEMORY_DIR = prior
    }
  })
})
