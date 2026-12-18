/**
 * Where a project's notes live, and the little the host itself reads of them.
 * `<home>/projects/<hash of the project>/memory/` holds one markdown file per note and `MEMORY.md`, the index.
 * The model writes, edits and deletes these files with its ordinary tools; nothing here decides what is kept.
 * Machine-local: never inside the repository.
 */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** The index is shown whole up to this size; past it, the model is told to tidy it. */
export const INDEX_LINES = 200
export const INDEX_BYTES = 25 * 1024
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

/** Where the notes of all projects are kept, and which environment variable can name one directory outright. */
export interface MemoryPlace {
  /** The application's home directory; notes go under `<home>/projects`. Default `~/.agent-kit`. */
  readonly home?: string
  /** Prefix of the environment variable `<PREFIX>_MEMORY_DIR` that names the notes directory directly (tests, sandboxes). Default `AGENT_KIT`. */
  readonly envPrefix?: string
}

/** The directory of a project's notes. `<PREFIX>_MEMORY_DIR` names one directly (tests, sandboxes). */
export function memoryDir(workDir: string, place: MemoryPlace = {}, env: NodeJS.ProcessEnv = process.env): string {
  const named = env[`${place.envPrefix ?? 'AGENT_KIT'}_MEMORY_DIR`]
  if (named) return named
  const real = (() => { try { return fs.realpathSync(workDir) } catch { return path.resolve(workDir) } })()
  const hash = crypto.createHash('sha1').update(real).digest('hex').slice(0, 16)
  return path.join(place.home ?? path.join(os.homedir(), '.agent-kit'), 'projects', hash, 'memory')
}

/** `MEMORY.md` as the model is shown it: bounded, with a note when it was cut. Empty when there is none. */
export function readIndex(dir: string): string {
  let text: string
  try { text = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8').trim() } catch { return '' }
  const lines = text.split('\n')
  let cut = lines.length > INDEX_LINES ? lines.slice(0, INDEX_LINES).join('\n') : text
  if (Buffer.byteLength(cut) > INDEX_BYTES) cut = Buffer.from(cut).subarray(0, INDEX_BYTES).toString('utf-8').replace(/\n[^\n]*$/, '')
  return cut === text ? text : `${cut}\n[MEMORY.md is longer than ${INDEX_LINES} lines / ${INDEX_BYTES / 1024} KB and was cut here: merge or drop entries so it fits]`
}

export interface Note { readonly name: string; readonly description: string; readonly updatedAt: number }

/** The note files, newest first, with their frontmatter description (or first line). For `/memory`, not the model. */
export function listNotes(dir: string): Note[] {
  let files: string[] = []
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md') && f !== 'MEMORY.md') } catch { return [] }
  const notes: Note[] = []
  for (const f of files) {
    try {
      const file = path.join(dir, f)
      const text = fs.readFileSync(file, 'utf-8')
      const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1]
      const described = front === undefined ? undefined : /^description:\s*(.+)$/m.exec(front)?.[1]
      const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/^#.*\n/, '').trim()
      notes.push({ name: f.slice(0, -3), description: (described ?? body.split('\n')[0] ?? '').trim(), updatedAt: fs.statSync(file).mtimeMs })
    } catch { /* unreadable: skip */ }
  }
  return notes.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Delete one note and its index line. The person's escape hatch; the model edits the files itself. */
export function forgetNote(dir: string, name: string): boolean {
  if (!NAME.test(name)) return false
  try { fs.unlinkSync(path.join(dir, `${name}.md`)) } catch { return false }
  const index = path.join(dir, 'MEMORY.md')
  try {
    const text = fs.readFileSync(index, 'utf-8')
    const kept = text.split('\n').filter(l => !l.includes(`(${name}.md)`)).join('\n')
    if (kept !== text) fs.writeFileSync(index, kept, { encoding: 'utf-8', mode: 0o600 })
  } catch { /* no index */ }
  return true
}
