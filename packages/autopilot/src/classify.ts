/**
 * Local risk rules for approval requests. Pure functions: no model call, no I/O,
 * so an answer takes microseconds and every rule has a unit test.
 */
import { homedir, tmpdir } from 'node:os'
import nativePath, { posix } from 'node:path'

let { dirname, isAbsolute, relative, resolve, sep } = nativePath
/** Judge paths as a POSIX machine has them, whatever this computer writes them like: for work on another machine. */
export function usePosixPaths(): void { ({ dirname, isAbsolute, relative, resolve, sep } = posix) }

/** What to do with one pending operation. */
export type Verdict =
  | { readonly kind: 'allow'; readonly why: string }
  | { readonly kind: 'deny'; readonly why: string }
  | { readonly kind: 'ask'; readonly why: string }

/** Where a request runs. */
export interface Place {
  /** Working directory of the session. */
  readonly cwd: string
  /** The user's home directory. */
  readonly home?: string
  /** The application's own home directory (its notes and settings). Default `~/.agent-kit`. */
  readonly appHome?: string
}

/** Tools that ordinary development work runs; a command made only of these is allowed. */
const SAFE_TOOLS = new Set([
  'git', 'gh', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno', 'tsc', 'tsx', 'vitest', 'jest', 'eslint', 'prettier',
  'pip', 'pip3', 'uv', 'python', 'python3', 'pytest', 'ruff', 'poetry', 'cargo', 'rustc', 'rustup', 'go', 'make', 'cmake',
  'mvn', 'gradle', 'java', 'docker', 'docker-compose', 'kubectl', 'helm', 'terraform',
  'curl', 'wget', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'fd', 'sed', 'awk', 'sort', 'uniq', 'wc', 'diff', 'tee',
  'echo', 'printf', 'pwd', 'cd', 'mkdir', 'touch', 'cp', 'mv', 'ln', 'which', 'env', 'export', 'true', 'false', 'test', '[',
  'tar', 'unzip', 'zip', 'gzip', 'gunzip', 'jq', 'yq', 'xargs', 'sleep', 'date', 'basename', 'dirname', 'realpath', 'stat', 'du', 'df',
  'rm', 'rmdir', 'ps', 'lsof', 'kill', 'tree', 'file', 'chmod', 'bash', 'sh', 'zsh', 'time', 'timeout', 'set', 'source', '.',
])

/** Directories no automated answer may write to or run `rm` against. */
const SYSTEM_DIRS = ['/etc', '/usr', '/bin', '/sbin', '/boot', '/lib', '/lib64', '/sys', '/proc', '/dev', '/var', '/opt', '/root', '/home', '/Users', '/System', '/Library', '/private']

/** Home sub-paths holding credentials. */
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.config/gcloud', '.azure', '.kube', '.docker/config.json', '.netrc', '.npmrc', '.pypirc']

/** One simple command as the shell would see it. */
interface Simple {
  /** Its words, quotes removed. */
  readonly words: string[]
  /** Files its output is redirected to. */
  readonly writes: string[]
  /** Whether its output is piped into the next command. */
  piped: boolean
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])
/** Words that only say how to run what follows. */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'timeout', 'command', 'exec', 'nice', 'setsid', 'stdbuf', 'xargs', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{'])

/** Options of a wrapper whose value is the next word. */
const TAKES_VALUE: Record<string, readonly string[]> = {
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  env: ['-u', '-C', '--unset', '--chdir'],
  nice: ['-n', '--adjustment'],
  stdbuf: ['-i', '-o', '-e'],
  xargs: ['-I', '-n', '-P', '-d', '-a', '-L', '-s', '-E'],
}

/**
 * Read a command line far enough to know what runs: quotes, escapes, comments, separators, redirections,
 * here-documents (text, unless a shell reads them), `$( )` and backticks, `-c` strings and `eval`.
 */
function parse(command: string, depth = 0): Simple[] {
  const out: Simple[] = []
  const nested: string[] = []
  let words: string[] = []
  let writes: string[] = []
  let word = ''
  let has = false
  let redirect: 'out' | 'in' | 'string' | undefined
  let parens = 0
  const heredocs: { end: string; shell: boolean }[] = []
  const endWord = (): void => {
    if (!has) return
    if (redirect === 'out') writes.push(word)
    else if (redirect === 'string') { if (SHELLS.has(program(words))) nested.push(word) }
    else if (redirect === undefined) words.push(word)
    redirect = undefined
    word = ''
    has = false
  }
  const endCommand = (piped = false): void => {
    endWord()
    if (words.length > 0 || writes.length > 0) out.push({ words, writes, piped })
    words = []
    writes = []
    redirect = undefined
  }
  /** The text inside the parentheses opening at `from`. */
  const group = (from: number): number => {
    let level = 1
    let i = from
    const ends: string[] = []
    for (; i < command.length && level > 0; i++) {
      const c = command[i]
      if (c === '\\') i++
      else if (c === "'" || c === '"') {
        for (i++; i < command.length && command[i] !== c; i++) if (c === '"' && command[i] === '\\') i++
      } else if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
        const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1/.exec(command.slice(i))
        if (m !== null) { ends.push(m[2] as string); i += m[0].length - 1 }
      } else if (c === '\n') {
        for (const end of ends.splice(0)) {
          // to the line that closes it
          while (i < command.length) {
            const next = command.indexOf('\n', i + 1)
            const line = command.slice(i + 1, next < 0 ? undefined : next)
            i = next < 0 ? command.length : next
            if (line.trim() === end) break
          }
        }
      } else level += c === '(' ? 1 : c === ')' ? -1 : 0
    }
    nested.push(command.slice(from, level === 0 ? i - 1 : i))
    return i - 1
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (ch === '\\') { const next = command[++i]; if (next !== undefined && next !== '\n') { word += next; has = true } continue }
    if (ch === "'") { const end = command.indexOf("'", i + 1); word += command.slice(i + 1, end < 0 ? undefined : end); has = true; i = end < 0 ? command.length : end; continue }
    if (ch === '"') {
      has = true
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === '\\') word += command[++i] ?? ''
        else if (command[i] === '$' && command[i + 1] === '(') i = group(i + 2)
        else if (command[i] === '`') { const end = command.indexOf('`', i + 1); nested.push(command.slice(i + 1, end < 0 ? undefined : end)); i = end < 0 ? command.length : end }
        else word += command[i]
      }
      continue
    }
    if (ch === '$' && command[i + 1] === '(') { i = group(i + 2); has = true; continue }
    if (ch === '`') { const end = command.indexOf('`', i + 1); nested.push(command.slice(i + 1, end < 0 ? undefined : end)); i = end < 0 ? command.length : end; has = true; continue }
    if (ch === '#' && !has) { const end = command.indexOf('\n', i); i = (end < 0 ? command.length : end) - 1; continue }
    if (ch === ' ' || ch === '\t') { endWord(); continue }
    if (ch === '\n') {
      const shell = SHELLS.has(program(words))
      endCommand()
      // the bodies of the here-documents opened on this line follow it
      for (const doc of heredocs.splice(0)) {
        const lines: string[] = []
        while (i < command.length) {
          const end = command.indexOf('\n', i + 1)
          const line = command.slice(i + 1, end < 0 ? undefined : end)
          i = end < 0 ? command.length : end
          if (line.trim() === doc.end) break
          lines.push(line)
        }
        if (doc.shell || shell) nested.push(lines.join('\n'))
      }
      continue
    }
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      endWord()
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1/.exec(command.slice(i))
      if (m !== null) { heredocs.push({ end: m[2] as string, shell: SHELLS.has(program(words)) }); i += m[0].length - 1; continue }
    }
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') { endWord(); redirect = 'string'; i += 2; continue }
    if (ch === '>' || ch === '<') {
      if (has && /^\d+$/.test(word)) { word = ''; has = false }
      endWord()
      if (ch === '>' && command[i + 1] === '&') { i++; const m = /^\d+|^-/.exec(command.slice(i + 1)); if (m !== null) { i += m[0].length; continue } }
      if (command[i + 1] === ch || command[i + 1] === '|') i++
      redirect = ch === '>' ? 'out' : 'in'
      continue
    }
    if (ch === '&' && command[i + 1] === '>') continue
    if (ch === '|') { const or = command[i + 1] === '|'; if (or) i++; else if (command[i + 1] === '&') i++; endCommand(!or); continue }
    if (ch === '(') parens++
    if (ch === ')') {
      if (parens > 0) parens--
      else if (/(^|[\s;])case\s/.test(command)) { words = []; word = ''; has = false }
    }
    if (ch === ';' || ch === '&' || ch === '(' || ch === ')') { if (command[i + 1] === ch && ch !== '(' && ch !== ')') i++; endCommand(); continue }
    word += ch
    has = true
  }
  endCommand()
  if (depth < 4) {
    for (const simple of [...out]) {
      const prog = program(simple.words)
      const args = operandsOf(simple.words)
      const dashC = args.findIndex(a => /^-\w*c$/.test(a))
      if (SHELLS.has(prog) && dashC >= 0 && args[dashC + 1] !== undefined) nested.push(args[dashC + 1] as string)
      if (prog === 'eval') nested.push(args.join(' '))
    }
    for (const text of nested) out.push(...parse(text, depth + 1))
  }
  return out
}

/** Where the program's own word is: after assignments, wrappers and their options. */
function programAt(words: readonly string[]): number {
  let wrapped = false
  let wrapper = ''
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue
    if (WRAPPERS.has(w)) { wrapped = true; wrapper = w; continue }
    if (wrapped && w.startsWith('-')) { if (TAKES_VALUE[wrapper]?.includes(w) === true) i++; continue }
    if (wrapped && /^\d+(\.\d+)?[smhd]?$/.test(w)) continue
    return i
  }
  return words.length
}

/** The program a simple command runs. */
function program(words: readonly string[]): string {
  const first = words[programAt(words)] ?? ''
  return first.includes('/') && !first.startsWith('./') && !first.startsWith('../') ? (first.split('/').pop() as string) : first
}

/** Words after the program. */
function operandsOf(words: readonly string[]): string[] {
  return words.slice(programAt(words) + 1)
}

/** Split a shell command into the simple commands that would run. */
export function simpleCommands(command: string): string[] {
  return parse(command).map(s => s.words.join(' ')).filter(s => s !== '')
}

/** Sinks that are not files. */
const NOT_A_FILE = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/zero'])
const isSink = (path: string): boolean => NOT_A_FILE.has(path) || path.startsWith('/dev/fd/')

/** Temporary places, on Linux and on macOS. */
const scratchRoots = (): string[] => ['/tmp', '/var/tmp', '/dev/shm', '/private/tmp', '/var/folders', '/private/var/folders', tmpdir()]

/** Why a command is never worth running, if it is one of those. */
function dangerOf(simple: Simple, next: Simple | undefined): string | undefined {
  const prog = program(simple.words)
  const args = operandsOf(simple.words)
  if (prog === 'sudo') return 'sudo changes the machine outside the project'
  if (prog === 'su' || prog === 'doas') return 'switching user is not allowed'
  if (/^mkfs(\.\w+)?$/.test(prog)) return 'formatting a disk'
  if (prog === 'dd' && args.some(a => a.startsWith('of=/dev/') && !NOT_A_FILE.has(a.slice(3)))) return 'writing to a device'
  if (simple.writes.some(t => /^\/dev\/(sd|nvme|hd|disk|vd|mmcblk)/.test(t))) return 'writing to a device'
  if (['shutdown', 'reboot', 'halt', 'poweroff'].includes(prog) || (prog === 'systemctl' && args.some(a => ['reboot', 'poweroff', 'halt'].includes(a)))) return 'stopping the machine'
  if ((prog === 'curl' || prog === 'wget') && simple.piped && next !== undefined) {
    const into = program(next.words)
    // a shell with a script of its own takes the download as data; without one, it runs it
    if (into === 'sudo' || (SHELLS.has(into) && operandsOf(next.words).every(a => a.startsWith('-')))) return 'piping a download into a shell'
  }
  if (prog === 'chmod' && args.some(a => /^[0-7]*777$/.test(a)) && args.includes('/')) return 'opening permissions on the root'
  if (prog === 'chown' && args.some(a => /^-\w*R/.test(a)) && args.includes('/')) return 'changing ownership of the root'
  return undefined
}

/** The files a command would create or change. */
function writtenBy(simple: Simple): string[] {
  const prog = program(simple.words)
  const args = operandsOf(simple.words)
  const plain = args.filter(a => !a.startsWith('-'))
  const out = simple.writes.filter(t => !isSink(t))
  if (['tee', 'touch', 'mkdir', 'mv'].includes(prog)) out.push(...plain.filter(t => !isSink(t)))
  else if (['cp', 'ln', 'install', 'rsync'].includes(prog)) { if (plain.length > 1) out.push(plain.at(-1) as string) }
  else if (prog === 'chmod' || prog === 'chown') out.push(...plain.slice(1))
  else if (prog === 'sed' && args.some(a => /^(-i|--in-place)/.test(a))) out.push(...plain.slice(args.includes('-e') ? 0 : 1))
  else if (prog === 'dd') out.push(...args.filter(a => a.startsWith('of=')).map(a => a.slice(3)).filter(t => !isSink(t)))
  return out
}

/** Whether a path lies under a directory. */
function under(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Expand `~` and `$HOME`, then resolve against the working directory. */
export function resolvePath(raw: string, place: Place): string {
  const home = place.home ?? homedir()
  const expanded = raw.replace(/^~(?=$|\/)/, home).replace(/^\$HOME(?=$|\/)/, home).replace(/^\$\{HOME\}(?=$|\/)/, home)
  return resolve(place.cwd, expanded)
}

/** Whether a resolved path is a protected location. */
function protectedPath(path: string, place: Place): string | undefined {
  const home = place.home ?? homedir()
  if (path === '/' || path === home) return 'the root or home directory'
  for (const s of SECRET_DIRS) if (under(path, resolve(home, s))) return `credentials in ~/${s}`
  for (const d of SYSTEM_DIRS) {
    if (path === d || (path.startsWith(d + sep) && !under(path, place.cwd) && !under(path, home))) return `system location ${d}`
  }
  return undefined
}

/** Inside a temporary directory (not the directory itself). */
function scratch(path: string): boolean {
  return scratchRoots().some(dir => path !== dir && under(path, dir))
}

/** Locations an automated answer may write to without asking. */
function workPlace(path: string, place: Place): boolean {
  const home = place.home ?? homedir()
  return under(path, place.cwd) || scratchRoots().some(dir => under(path, dir)) || under(path, place.appHome ?? resolve(home, '.agent-kit'))
    || under(path, resolve(home, '.cache')) || under(path, resolve(home, '.npm')) || under(path, resolve(home, '.pnpm-store'))
    || under(path, resolve(home, '.local/share/pnpm'))
}

/**
 * Judge a shell command.
 * @param command - the command line the model wants to run outside the sandbox.
 * @param place - working directory and home.
 * @returns `deny` for a rule that is never worth running, `allow` when every simple command is an ordinary tool, else `ask`.
 */
export function classifyCommand(command: string, place: Place): Verdict {
  if (/:\(\)\s*\{[^}]*:\s*\|\s*:/.test(command)) return { kind: 'deny', why: 'fork bomb' }
  const parts = parse(command)
  if (parts.length === 0) return { kind: 'allow', why: 'empty command' }
  let ask: string | undefined
  for (const [at, simple] of parts.entries()) {
    const danger = dangerOf(simple, parts[at + 1])
    if (danger !== undefined) return { kind: 'deny', why: danger }
    const prog = program(simple.words)
    const args = operandsOf(simple.words)
    if (prog === 'rm' || prog === 'rmdir' || prog === 'shred') {
      for (const a of args) {
        if (a.startsWith('-')) continue
        if (a === '*' || a === '/*' || a === '~/*') return { kind: 'deny', why: 'removing everything in a directory' }
        const target = resolvePath(a, place)
        // `dir/*` empties dir
        const bad = protectedPath(target, place) ?? (a.endsWith('/*') ? protectedPath(dirname(target), place) : undefined)
        if (bad !== undefined && !scratch(target)) return { kind: 'deny', why: `removing ${bad}` }
      }
    }
    for (const written of writtenBy(simple)) {
      const target = resolvePath(written, place)
      const bad = protectedPath(target, place)
      if (bad !== undefined && !workPlace(target, place)) return { kind: 'deny', why: `writing to ${bad}` }
    }
    if (prog === 'git' && args.includes('push') && args.some(a => a === '--force' || a === '-f')) ask ??= 'a forced push rewrites shared history'
    if (args.some(a => /(^|\/)\.(ssh|aws|gnupg)(\/|$)/.test(a) || /\/etc\/(passwd|shadow|sudoers)/.test(a))) ask ??= 'touches credentials'
    if (prog !== '' && !prog.startsWith('./') && !prog.startsWith('../') && !SAFE_TOOLS.has(prog) && !['for', 'done', 'fi', 'case', 'esac', '}', 'eval'].includes(prog)) ask ??= `unfamiliar program ${prog}`
  }
  return ask === undefined ? { kind: 'allow', why: 'ordinary development commands' } : { kind: 'ask', why: ask }
}

/**
 * Judge a file operation.
 * @param path - the path the tool wants to touch.
 * @param place - working directory and home.
 * @returns the verdict for writing there.
 */
export function classifyPath(path: string, place: Place): Verdict {
  const resolved = resolvePath(path, place)
  const bad = protectedPath(resolved, place)
  if (bad !== undefined && !workPlace(resolved, place)) return { kind: 'deny', why: `writing to ${bad}` }
  if (workPlace(resolved, place)) return { kind: 'allow', why: 'inside the project or a scratch location' }
  return { kind: 'ask', why: 'outside the project' }
}
