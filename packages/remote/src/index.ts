/**
 * Work on another machine: the file and process services of the runtime, over one connection (`Machine`). The agent,
 * its model and its record stay on this computer; only files and commands are over there.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { SpillLocator, SpillStore, type SaveTextSpill, type SpillRef } from '@deepseek-ai/dsh-spill'
import { resolveRgPath } from '@deepseek-ai/dsh-util-ripgrep'
import { RemoteFileSystem } from './files.ts'
import type { Machine } from './machine.ts'
import { RemoteSubprocess } from './subprocess.ts'

export { Machine, MachineError, RemoteError, type MachineErrorCode, type MachineFacts, type MachineOptions, type MachineState } from './machine.ts'
export { RemoteFileSystem } from './files.ts'
export { RemoteSubprocess } from './subprocess.ts'
export { fromHost } from './paths.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The machine this process works on, connected before the composition starts. */
    machine: Machine
  }
}

/** What the change summaries need of the machine's files (see `WorkspaceFiles` of the workspace-changes package). */
const workspaceFiles = (machine: Machine, files: () => RemoteFileSystem): object => ({
  path: posix,
  home: machine.facts.home,
  temporaryRoots: ['/tmp', posix.dirname(machine.facts.tmp)],
  realpath: async (path: string) => {
    const real = await files().realPath(path)
    if (real === undefined) throw Object.assign(new Error(`${path} does not exist on ${machine.name}`), { code: 'ENOENT' })
    return real
  },
  read: async (path: string, limit: number) => {
    try {
      const { head, body } = await files().peek(path, limit)
      return head.refused === undefined ? body : undefined
    } catch (error) {
      const { code } = error as { code?: string }
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      if (code === 'EISDIR') return undefined
      throw error
    }
  },
  scratch: async () => (await machine.ask({ op: 'tmpdir' })).head.path as string,
  mkdir: async (path: string) => { await machine.ask({ op: 'tmpmake', path }) },
  copy: async (from: string, to: string) => { await machine.ask({ op: 'tmpcopy', from, to }) },
  // (nothing waits for it to be gone)
  remove: async (path: string) => { if (machine.connected) machine.ask({ op: 'tmpremove', path }).catch(() => {}) },
})

export interface Config {
  /** The folder there that work happens in. */
  readonly cwd: string
  /** Folders of this computer the file tools still reach, by their own paths. */
  readonly localRoots?: readonly string[]
  /** A file here that keeps which places of `cwd` were looked at first, so that next time they are asked for at once. */
  readonly placesFile?: string
}

export const name = 'kit-remote'
export const inject = ['machine']

/** Text too long for a reply, kept on the machine, where the shell and the file tools read it alike. */
class RemoteSpill extends SpillStore {
  constructor(ctx: Context, private readonly machine: Machine) { super(ctx) }
  override async saveText(input: SaveTextSpill): Promise<SpillRef> {
    const data = Buffer.from(input.content, 'utf8')
    const plain = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(-80)
    const { head } = await this.machine.ask({ op: 'tmpfile', folder: plain(String(input.owner.sessionId)), name: plain(input.suggestedName) }, data)
    return { locator: SpillLocator(head.path as string), bytes: data.length, retrievalHint: 'Use read with offset/limit, or grep this path to search within it.' }
  }
}

/** By folder, the ones used last at the end. */
function keepPlaces(ctx: Context, files: RemoteFileSystem, path: string, cwd: string): void {
  const read = (): Record<string, string[]> => { try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string[]> } catch { return {} } }
  const known = read()[cwd]
  if (Array.isArray(known)) files.expect(known)
  const save = (): void => {
    const now = files.lookedAt()
    if (now.length === 0 || JSON.stringify(now) === JSON.stringify(known)) return
    const { [cwd]: _, ...others } = read()
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(`${path}.${process.pid}`, JSON.stringify(Object.fromEntries([...Object.entries(others).slice(-19), [cwd, now]])), { mode: 0o600 })
      renameSync(`${path}.${process.pid}`, path)
    } catch { /* only costs time next time */ }
  }
  ctx.effect(() => { const timer = setTimeout(save, 15_000); timer.unref(); return () => { clearTimeout(timer); save() } }, 'remembered places')
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const { machine } = ctx
  const facts = await machine.connect()
  const programs = new Map<string, string>()
  if (facts.rg !== null) programs.set(await resolveRgPath(), facts.rg)
  const roots = [...config.localRoots ?? []]
  ctx.provide('workspaceFiles', workspaceFiles(machine, () => files))
  // this computer's own files, in a scope of their own: `ctx.fs` everywhere else is the machine's
  const scope = ctx.isolate('fs')
  await scope.plugin(LocalFileSystem, {} as never)
  const fs = scope.get('fs')!
  const files = new RemoteFileSystem(ctx, machine, config.cwd, { fs, roots })
  if (config.placesFile !== undefined) keepPlaces(ctx, files, config.placesFile, config.cwd)
  new RemoteSubprocess(ctx, machine, programs)
  new RemoteSpill(ctx, machine)
  await ctx.inject(['systemPrompt'], (c: Context) => {
    c.systemPrompt.context({
      name: 'kit:machine',
      order: c.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 1,
      text: () => `The project is on another machine, ${machine.name} (${[facts.system, facts.kernel, facts.arch].filter(x => x !== '').join(', ')}; user ${facts.user}, home ${facts.home}): the shell and the file tools work there.`
        + (roots.length === 0 ? '' : ` These folders are on this computer instead, and only the file tools reach them: ${roots.join(', ')}.`),
      interpolate: false,
    })
  })
}
