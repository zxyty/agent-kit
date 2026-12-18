/**
 * Memory between conversations, the way Claude Code does it: no memory tools.
 * The model is told where the project's notes live and how they are laid out, is shown `MEMORY.md`,
 * and keeps the notes itself with the ordinary write / edit / bash tools. What to add, change or
 * delete is its judgement. This plugin only grants the directory as writable for each session.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { memoryDir, readIndex, type MemoryPlace } from './store.ts'

export { memoryDir, readIndex, listNotes, forgetNote, type Note, type MemoryPlace } from './store.ts'

export const name = 'kit-memory'
export const inject = ['systemPrompt']

const GUIDE = `# Memory
You keep a file-based memory for this project in the memory directory named in the context, with your ordinary file tools. One fact per markdown file:
\`\`\`markdown
---
name: short-kebab-case-name
description: one line, to judge relevance later
type: user | feedback | project | reference
---
The fact. For feedback and project, add **Why:** and **How to apply:** lines.
\`\`\`
user = who the person is and what they prefer; feedback = how they want you to work, corrections and approvals alike; project = goals, decisions and constraints the code and git history do not show (absolute dates); reference = where to look elsewhere.
Then add one line to MEMORY.md there, \`- [Title](file.md) — hook\`: the index you are shown each conversation, never the memory itself, under 200 lines.
- Update the file that already covers a fact instead of adding another; delete a wrong one with its index line.
- Do not save what the repository already says, what matters only to this conversation, or secrets.
- Remember or forget at once when asked; otherwise save what is durable without announcing it. Read a memory when its index line looks relevant; it was true when written: check a file or flag it names still exists before relying on it.`

/** Plugin configuration: where the notes are kept, and the application's name (its prompt sections are named after it). */
export interface Config extends MemoryPlace {
  /** Default `kit`. */
  readonly name?: string
}

export function apply(ctx: Context, config: Config = {}): void {
  const owner = config.name ?? 'kit'
  ctx.systemPrompt.section({
    name: `${owner}:memory`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 1,
    text: GUIDE,
    retirement: 'The memory directory is no longer kept. The memory guidance no longer applies.',
  })
  // The directory and index are context, not part of the cached prompt: the index changes whenever a note is written.
  ctx.systemPrompt.context({
    name: `${owner}:memory-index`,
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 5,
    text: ({ session }) => {
      const dir = shownDir((session as { header?: { cwd?: string } } | undefined)?.header?.cwd, config)
      const index = readIndex(dir)
      return `Memory directory: ${dir}\n${index === '' ? 'MEMORY.md is empty: nothing has been remembered for this project yet.' : `Contents of MEMORY.md:\n${index}`}`
    },
    interpolate: false,
  })

  // The sandbox only lets tools write inside the workspace; the memory directory is outside it, so grant it per agent.
  const grants = new Map<unknown, () => void>()
  const release = (agent: unknown): void => { grants.get(agent)?.(); grants.delete(agent) }
  ctx.on('agent/created', ({ agent }) => {
    release(agent)                                                  // created again (resume, clear): one grant, not two
    const policy = ctx.get('sandboxPolicy')
    if (policy === undefined) return
    try {
      const dir = memoryDir(agent.session.header.cwd ?? process.cwd(), config)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      grants.set(agent, policy.registerWritableRoot(agent.session, fs.realpathSync(dir)))
    } catch { /* no home to write to: the model is simply refused, as for any path outside the workspace */ }
  })
  ctx.on('agent/disposed', ({ agent }) => { release(agent) })
  ctx.effect(() => () => { for (const agent of [...grants.keys()]) release(agent) }, 'kitMemory.grants')   // the plugin going away takes its grants
}

/** The directory as the model should write to it: the real path the grant names (a symlinked home would not match), absolute. */
function shownDir(cwd: string | undefined, place: MemoryPlace): string {
  const dir = path.resolve(memoryDir(cwd ?? process.cwd(), place))
  try { return fs.realpathSync(dir) } catch { return dir }
}
