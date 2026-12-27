/**
 * What a PowerShell command would delete: a whole drive, a home folder or Windows itself never goes, however it is
 * written (a variable, forward slashes, through a pipe, cmd, bash or .NET). It reads the command roughly, as the other
 * rules do: it stops slips, not someone set on getting past it. Pure functions, no I/O.
 */
import { homedir } from 'node:os'
import type { Place, Verdict } from './classify.ts'

const DELETES = /^(remove-item|rm|del|erase|rd|rmdir|ri)$/i
/** Stages that hand on files, for a deletion further down the pipe. */
const LISTS = /^(get-childitem|gci|ls|dir|get-item|gi|resolve-path|rvpa|write-output|echo)$/i
const MOVES_TO = /^(set-location|sl|cd|chdir|push-location|pushd)$/i

const BROAD = 'deletes a whole drive or a system or home folder'

const homeOf = (place: Place): string => place.home ?? homedir()

/** The variables that name well-known folders, filled in; anything else is left as written. */
export function expandPwsh(word: string, place: Place): string {
  const home = homeOf(place)
  const drive = /^[a-z]:/i.exec(home)?.[0] ?? 'C:'
  const known: Record<string, string> = {
    home, userprofile: home, homepath: home, homedrive: drive, systemdrive: drive, systemroot: `${drive}\\Windows`, windir: `${drive}\\Windows`,
    programfiles: `${drive}\\Program Files`, 'programfiles(x86)': `${drive}\\Program Files (x86)`, programdata: `${drive}\\ProgramData`, allusersprofile: `${drive}\\ProgramData`,
    appdata: `${home}\\AppData\\Roaming`, localappdata: `${home}\\AppData\\Local`, public: `${drive}\\Users\\Public`, onedrive: `${home}\\OneDrive`,
  }
  return word
    // %HOMEDRIVE%%HOMEPATH% is one folder, not two
    .replace(/%homedrive%%homepath%|\$env:homedrive\$env:homepath/gi, () => home)
    .replace(/^~(?=$|[\\/])/, () => home)
    .replace(/\$\{env:([^}]+)\}|\$env:(\w+)|%([\w()]+)%/gi, (all, a?: string, b?: string, c?: string) => known[(a ?? b ?? c ?? '').toLowerCase()] ?? all)
    .replace(/\$\{home\}|\$home\b/gi, () => home)
}

/** A path in full, in one spelling: forward slashes, lower case, no `.` or `..`, no slash at its end. */
function full(raw: string, cwd: string): string {
  let p = raw.replace(/\\/g, '/').replace(/^(microsoft\.powershell\.core\/)?filesystem::/i, '').replace(/^\/\/[?.]\//, '')
  if (!/^[a-z]:|^\/\//i.test(p)) {
    const at = cwd.replace(/\\/g, '/')
    p = p.startsWith('/') ? `${/^[a-z]:/i.exec(at)?.[0] ?? ''}${p}` : `${at}/${p}`
  }
  const share = p.startsWith('//')
  const drive = /^[a-z]:/i.exec(p)?.[0] ?? ''
  const parts: string[] = []
  for (const part of p.slice(drive.length).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  // everything in a folder is as good as the folder
  while (/^\*+(\.\*)?$/.test(parts.at(-1) ?? '')) parts.pop()
  return `${share ? '/' : ''}${drive}${parts.length === 0 ? '' : `/${parts.join('/')}`}`.toLowerCase()
}

/** Whether a path is a drive, somebody's home (or what holds it), or part of Windows. */
function broad(raw: string, cwd: string, place: Place): boolean {
  const path = full(expandPwsh(raw, place), cwd)
  const home = full(homeOf(place), cwd)
  if (/^([a-z]:)?$/.test(path) || home === path || home.startsWith(`${path}/`)) return true
  if (/^[a-z]:\/users(\/[^/]+)?$/.test(path)) return true
  if (['/appdata', '/appdata/roaming', '/appdata/local', '/appdata/locallow', '/onedrive'].some(d => path === home + d)) return true
  return /^[a-z]:\/(windows|program files( \(x86\))?|programdata)(\/|$)/.test(path)
}

/** The command as pipelines of stages, split outside quotes; the blocks of a script (`{ … }`) stand on their own. */
function pipelines(text: string): string[][] {
  const out: string[][] = [['']]
  let quote = ''
  const add = (c: string): void => { const p = out.at(-1)!; p[p.length - 1] += c }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quote !== '') { add(c); if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") { quote = c; add(c); continue }
    // ${env:NAME} is a word, not a block
    if (c === '$' && text[i + 1] === '{') { const end = text.indexOf('}', i); if (end > 0) { add(text.slice(i, end + 1)); i = end; continue } }
    if (c === '|' && text[i + 1] !== '|') { out.at(-1)!.push(''); continue }
    if (c === '|' || c === '&' || c === ';' || c === '\n' || c === '\r') { out.push(['']); continue }
    // a block in a stage (% { rm $_ }) belongs to its pipe
    if (c === '{') { out.at(-1)!.push(''); continue }
    if (c === '}') { add(' '); continue }
    add(c === '(' || c === ')' ? ' ' : c)
  }
  return out.map(p => p.map(s => s.trim()).filter(s => s !== '')).filter(p => p.length > 0)
}

const bare = (w: string): string => w.replace(/^["']|["']$/g, '')

/** The words of a stage; a list (a,b) is several, a parameter's value after a colon is one. */
function wordsOf(stage: string): string[] {
  return (stage.match(/(?:"[^"]*"|'[^']*'|[^\s"',])+/g) ?? []).map(w => bare(w.replace(/^-(literal)?path:/i, ''))).filter(w => w !== '')
}

/** A stage from the command in it: `$x = rm …`, `if … rm …` and `. rm …` begin with something else. */
function fromVerb(words: string[], verbs: RegExp): string[] | undefined {
  const name = (w: string): string => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
  if (words.length > 0 && verbs.test(name(words[0]!))) return words
  const lead = /^(\$|\.|\$[\w:]+|@|=|if|else|elseif|try|finally|catch|do|while|foreach|for|in|begin|process|end)$/i
  let i = 0
  while (i < words.length && lead.test(words[i]!)) i++
  return i > 0 && i < words.length && verbs.test(name(words[i]!)) ? words.slice(i) : undefined
}

/** Another shell's command line, given to it as words: judged as its own. */
function inner(words: string[], stage: string): { text: string; bash: boolean } | undefined {
  const prog = (words[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
  const after = (flag: RegExp): string | undefined => {
    const i = words.findIndex(w => flag.test(w))
    if (i < 0 || i + 1 >= words.length) return undefined
    const m = new RegExp(`\\s${words[i]!.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')}\\s+([\\s\\S]*)$`).exec(stage)
    return m === null ? words.slice(i + 1).join(' ') : bare(m[1]!.trim())
  }
  if (prog === 'cmd') { const t = after(/^\/[ck]$/i); return t === undefined ? undefined : { text: t, bash: false } }
  if (prog === 'powershell' || prog === 'pwsh') {
    const coded = words[words.findIndex(w => /^-e(c|nc|ncodedcommand)?$/i.test(w)) + 1]
    if (words.some(w => /^-e(c|nc|ncodedcommand)?$/i.test(w)) && coded !== undefined) return { text: Buffer.from(coded, 'base64').toString('utf16le'), bash: false }
    const t = after(/^-c(ommand)?$/i)
    return t === undefined ? undefined : { text: t, bash: false }
  }
  if (prog === 'iex' || prog === 'invoke-expression') return words.length < 2 ? undefined : { text: bare(stage.replace(/^\S+\s+/, '').replace(/^-command\s+/i, '')), bash: false }
  if (['bash', 'sh', 'wsl', 'zsh'].includes(prog)) { const t = after(/^-\w*c$/); return t === undefined ? undefined : { text: t, bash: true } }
  return undefined
}

/**
 * Judge what a command line deletes.
 * @param command - the command line.
 * @param place - working directory and home.
 * @returns a refusal, a question, or nothing to say about it.
 */
export function deletionVerdict(command: string, place: Place, depth = 0): Verdict | undefined {
  const deny: Verdict = { kind: 'deny', why: BROAD }
  let ask: Verdict | undefined
  let cwd = place.cwd
  const values = new Map<string, string>()
  const valued = (w: string): string => w.replace(/^\$(\w+)(?=$|[\\/])/, (all, name: string) => values.get(name.toLowerCase()) ?? all)

  // .NET's own way, whose path is an argument in brackets
  for (const m of command.matchAll(/\[(?:system\.)?io\.(?:directory|file)\]::delete\(\s*("[^"]*"|'[^']*'|[^,)]+)/gi)) {
    if (broad(bare(m[1]!.trim()), cwd, place)) return deny
    ask ??= { kind: 'ask', why: 'deletes through .NET' }
  }
  for (const m of command.matchAll(/\b(?:get-item|gi)\s+("[^"]*"|'[^']*'|[^)\s]+)\s*\)\s*\.delete\(/gi)) if (broad(bare(m[1]!), cwd, place)) return deny

  for (const stages of pipelines(command)) {
    // what the pipe hands on: a whole folder, or a choice from it
    let handed: string[] = []
    let chosen = false
    for (const stage of stages) {
      const words = wordsOf(stage)
      const set = /^\$(\w+)$/.exec(words[0] ?? '')
      if (set !== null && words[1] === '=' && words.length === 3) { values.set(set[1]!.toLowerCase(), valued(words[2]!)); continue }
      if (words.length === 1 && stages.length > 1) handed.push(valued(words[0]!))

      const other = inner(words[0] === '&' || words[0] === '.' ? words.slice(1) : words, stage)
      if (other !== undefined && depth < 4) {
        // (bash writes C:\ as /c/, or /mnt/c/ in WSL)
        const text = other.bash ? other.text.replace(/(^|[\s"'])(?:\/mnt)?\/([a-z])(?=$|[\s"'/])/gi, '$1$2:/') : other.text
        const v = deletionVerdict(text, { ...place, cwd }, depth + 1)
        if (v?.kind === 'deny') return v
        ask ??= v
        continue
      }
      const go = fromVerb(words, MOVES_TO)
      if (go !== undefined) { const to = go.slice(1).find(w => !w.startsWith('-') && !/^\/d$/i.test(w)); if (to !== undefined) cwd = full(expandPwsh(valued(to), place), cwd) || '/'; continue }
      if (/^format(\.com)?$/i.test(words[0] ?? '') && words.some(w => /^[a-z]:\\?$/i.test(w))) return { kind: 'deny', why: 'changes disks or partitions' }
      // an empty folder mirrored over another empties it
      if (/^robocopy(\.exe)?$/i.test(words[0] ?? '') && words.some(w => /^\/(mir|purge)$/i.test(w)) && words[2] !== undefined && broad(valued(words[2]), cwd, place)) return deny

      const removes = fromVerb(words, DELETES)
      if (removes !== undefined) {
        const named = removes.slice(1).map(valued).filter(w => !w.startsWith('-'))
        if (named.some(w => broad(w, cwd, place))) return deny
        if (handed.some(w => broad(w, cwd, place))) {
          if (!chosen) return deny
          ask ??= { kind: 'ask', why: 'deletes files chosen from a whole drive or home folder' }
        }
        continue
      }
      const lists = fromVerb(words, LISTS)
      if (lists !== undefined) {
        const named = lists.slice(1).map(valued).filter(w => !w.startsWith('-'))
        handed = named.length > 0 ? named : [cwd]
        chosen = lists.some(w => /^-(filter|include|exclude)$/i.test(w))
      } else if (/^(where-object|where|\?|select-object|select)$/i.test(words[0] ?? '')) chosen = true
    }
  }
  return ask
}
