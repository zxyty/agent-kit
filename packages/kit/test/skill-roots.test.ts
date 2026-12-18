import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { foreignSkillDirs } from '../src/boot.ts'
import { configure } from '../src/identity.ts'

const made: string[] = []
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }) })

function skill(dir: string, name: string, description = name): void {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`)
}

describe('skills of the other tools', () => {
  it('reads Claude Code\'s and Cursor\'s folders as they are; the project wins, then the application, Claude Code, Cursor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kit-skills-')); made.push(root)
    const home = join(root, 'home'), project = join(root, 'proj')
    mkdirSync(join(project, '.git'), { recursive: true })
    skill(join(home, '.claude/skills'), 'shared', 'from claude')
    skill(join(home, '.cursor/skills'), 'shared', 'from cursor')
    skill(join(home, '.cursor/skills'), 'cur-only')
    skill(join(home, '.my-agent/skills'), 'mine')
    skill(join(home, '.cursor/skills-cursor'), 'cursor-product')
    skill(join(project, '.cursor/skills'), 'mine', 'project mine')
    skill(join(project, '.claude/skills'), 'proj-cc')
    // a link from Cursor's folder to Claude Code's: the same skill, named by its SKILL.md
    symlinkSync(join(home, '.claude/skills/shared'), join(home, '.cursor/skills/linked'))
    configure({ name: 'my-agent', home: join(home, '.my-agent') })
    try {
      const ctx = { get: () => undefined, logger: { warn() {} } } as never
      const control = { invalidate() {}, signal: new AbortController().signal } as never
      const provider = new FileSystemSkillProvider(ctx, control, {
        includeDefaultRoots: true, watch: false, dshHome: join(home, 'dsh'), agentsHome: join(home, 'agents'),
        extraSkillDirs: foreignSkillDirs(home),
      })
      const found = await provider.list({ cwd: join(project) }) as { name: string; source: string; rank: number; description: string }[]
      const best = new Map<string, { source: string; description: string }>()
      for (const c of [...found].sort((a, b) => a.rank - b.rank)) if (!best.has(c.name)) best.set(c.name, c)
      expect(Object.fromEntries([...best].map(([n, c]) => [n, c.source]))).toEqual({
        mine: 'project-cursor', 'proj-cc': 'project-claude', shared: 'user-claude', 'cur-only': 'user-cursor',
      })
      expect(best.get('shared')!.description).toBe('from claude')
      await provider.dispose()
    } finally {
      configure()
    }
  })
})
