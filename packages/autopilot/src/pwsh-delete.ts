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

/**
 * The command with what is not run taken out, and what only says a path another way made plain: comments, the text of
 * here-strings, backticks (a line that goes on; a letter that needs none), Join-Path, $(…) around a variable.
 */
export function plainPwsh(text: string): string {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, next = text[i + 1] ?? ''
    if (quote === "'") { out += c; if (c === "'") quote = ''; continue }
    if (c === '`') {
      // (the end of a line inside a word or between two; any other character stands for itself, and never opens or ends a quote)
      if (next === '\r' || next === '\n') { out += ' '; i += next === '\r' && text[i + 2] === '\n' ? 2 : 1 } else { out += /["'{}();|&#]/.test(next) ? '_' : next; i++ }
      continue
    }
    if (quote === '"') { out += c; if (c === '"') quote = ''; continue }
    if (c === '@' && (next === "'" || next === '"')) {
      const body = /^[ \t]*\r?\n/.exec(text.slice(i + 2, i + 200))
      if (body !== null) {
        const end = text.indexOf(`\n${next}@`, i + 1 + body[0].length)
        out += "''"
        i = end < 0 ? text.length : end + 2
        continue
      }
    }
    if (c === '"' || c === "'") { quote = c; out += c; continue }
    if (c === '<' && next === '#') { const end = text.indexOf('#>', i + 2); i = end < 0 ? text.length : end + 1; out += ' '; continue }
    if (c === '#' && (i === 0 || /[\s;|&(){}]/.test(text[i - 1]!))) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue }
    out += c
  }
  const part = String.raw`("[^"]*"|'[^']*'|[^\s()|;,'"]+)`
  const join = new RegExp(String.raw`\(?\bJoin-Path\s+(?:-Path\s+)?${part}\s+(?:-ChildPath\s+)?${part}\s*\)?`, 'gi')
  out = out.replace(/\$\(\s*(\$\{?[\w:]+\}?)\s*\)/g, '$1').replace(/\$?\(\s*(?:get-location|gl|pwd)\s*\)/gi, '$PWD')
  // (one in another: from the inside)
  for (let n = 0, was = ''; n < 6 && was !== out; n++) { was = out; out = out.replace(join, (_all, a: string, b: string) => `"${bare(a).replace(/[\\/]+$/, '')}\\${bare(b)}"`) }
  return out
}

/** One command between pipes, brackets left out, with the blocks ({ … }) given to it. */
interface Stage { text: string; readonly blocks: Stage[][][] }

/** A script as its pipelines of stages, outside quotes. */
function parse(text: string): Stage[][] {
  let i = 0
  const script = (depth: number): Stage[][] => {
    const out: Stage[][] = []
    let line: Stage[] = [{ text: '', blocks: [] }]
    const end = (): void => { const full = line.filter(s => s.text.trim() !== '' || s.blocks.length > 0); if (full.length > 0) out.push(full); line = [{ text: '', blocks: [] }] }
    let quote = ''
    for (; i < text.length; i++) {
      const c = text[i]!, now = line.at(-1)!
      if (quote !== '') { now.text += c; if (c === quote) quote = ''; continue }
      if (c === '"' || c === "'") { quote = c; now.text += c; continue }
      // ${env:NAME} is a word, not a block
      if (c === '$' && text[i + 1] === '{') { const e = text.indexOf('}', i); if (e > 0) { now.text += text.slice(i, e + 1); i = e; continue } }
      if (c === '{' && depth < 40) { i++; now.blocks.push(script(depth + 1)); now.text += ' '; continue }
      if (c === '}') { if (depth > 0) { end(); return out } continue }
      if (c === '|' && text[i + 1] !== '|') { line.push({ text: '', blocks: [] }); continue }
      if (c === '|' || c === '&' || c === ';' || c === '\n' || c === '\r') { end(); continue }
      now.text += c === '(' || c === ')' ? ' ' : c
    }
    end()
    return out
  }
  return script(0)
}

/** A word without the quotes that hold it together ("$HOME"/* is $HOME/*). */
const bare = (w: string): string => w.replace(/"([^"]*)"|'([^']*)'/g, (_all, a?: string, b?: string) => a ?? b ?? '')

interface Word { readonly w: string; readonly at: number }
/** The words of a stage and where each begins; a list (a,b) is several, a parameter's value after a colon is one. */
function wordsOf(stage: string): Word[] {
  return [...stage.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"',])+/g)].map(m => ({ w: bare(m[0].replace(/^-(literal)?path:/i, '')), at: m.index })).filter(x => x.w !== '')
}

const nameOf = (w: string | undefined): string => (w ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()

/** A stage from the command in it: `$x = rm …`, `if (rm …)` and `. rm …` begin with something else. */
function fromVerb(words: readonly string[], verbs: RegExp): string[] | undefined {
  const lead = /^(\$|\.|\$[\w:]+|@|=|if|else|elseif|try|finally|catch|do|while|return)$/i
  let i = 0
  while (i < words.length && !verbs.test(nameOf(words[i])) && lead.test(words[i]!)) i++
  return i < words.length && verbs.test(nameOf(words[i])) ? words.slice(i) : undefined
}

/** What a cmdlet is told to work on: its words without the switches, nor the values that say how. */
function targets(words: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 1; i < words.length; i++) {
    if (/^-(ea|erroraction|wa|warningaction|filter|include|exclude|depth|stream|credential|errorvariable|ev)$/i.test(words[i]!)) { i++; continue }
    if (!words[i]!.startsWith('-')) out.push(words[i]!)
  }
  return out
}

/** Another shell's command line, given to it as words: judged as its own. */
function inner(all: readonly Word[], stage: string): { text: string; bash: boolean } | undefined {
  const words = all[0]?.w === '&' || all[0]?.w === '.' ? all.slice(1) : all
  const prog = nameOf(words[0]?.w)
  // the rest of the line from a word on, as written; one quoted word is the line inside the quotes
  const rest = (n: number): string | undefined => (n >= words.length ? undefined : n === words.length - 1 ? words[n]!.w : stage.slice(words[n]!.at))
  const given = (bash: boolean, n: number): { text: string; bash: boolean } | undefined => { const text = rest(n); return text === undefined ? undefined : { text, bash } }
  /** Past the options, some of which take the word after them. */
  const past = (n: number, takes: RegExp): number => { while (n < words.length && words[n]!.w.startsWith('-')) n += takes.test(words[n]!.w) ? 2 : 1; return n }
  if (prog === 'cmd') { const n = words.findIndex(x => /^\/[ck]$/i.test(x.w)); return n < 0 ? undefined : given(false, n + 1) }
  if (prog === 'sudo' || prog === 'gsudo') return given(false, past(1, /^-(u|g|-user|-integrity|i)$/i))
  if (prog === 'powershell' || prog === 'pwsh') {
    const coded = words.findIndex(x => /^-e(c|nc|ncodedcommand)?$/i.test(x.w))
    if (coded > 0 && words[coded + 1] !== undefined) return { text: Buffer.from(words[coded + 1]!.w, 'base64').toString('utf16le'), bash: false }
    if (words.some(x => /^-f(ile)?$/i.test(x.w))) return undefined
    const said = words.findIndex(x => /^-c(ommand)?$/i.test(x.w))
    return given(false, said > 0 ? said + 1 : past(1, /^-(ex|ep|executionpolicy|w|windowstyle|version|o|outputformat|inputformat|configurationname|workingdirectory|wd)$/i))
  }
  if (prog === 'iex' || prog === 'invoke-expression') return given(false, past(1, /^$/))
  if (prog === 'start-process' || prog === 'saps' || prog === 'start') {
    const said = words.slice(1).filter((x, n, a) => !/^-(filepath|argumentlist|args|wait|passthru|nonewwindow|verb|windowstyle|workingdirectory)$/i.test(x.w) && !/^-(verb|windowstyle|workingdirectory)$/i.test(a[n - 1]?.w ?? ''))
    return said.length < 2 ? undefined : { text: said.map(x => x.w).join(' '), bash: false }
  }
  if (prog === 'wsl') return given(true, past(1, /^(-d|-u|--distribution|--user|--cd|--shell-type)$/i))
  if (['bash', 'sh', 'zsh'].includes(prog)) { const n = words.findIndex(x => /^-\w*c$/.test(x.w)); return n < 0 ? undefined : given(true, n + 1) }
  return undefined
}

/** What comes down a pipe, or is gone through one by one: all that is in these places, or a choice from it. */
interface Handed { readonly from: readonly string[]; readonly chosen: boolean }
const NOTHING: Handed = { from: [], chosen: false }
/** The thing itself, not a name made with it. */
const ITSELF = /^\$(_|psitem|input)(\.(fullname|pspath|path))?$/i

/**
 * Judge what a command line deletes.
 * @param command - the command line.
 * @param place - working directory and home.
 * @returns a refusal, a question, or nothing to say about it.
 */
export function deletionVerdict(command: string, place: Place, depth = 0): Verdict | undefined {
  const deny: Verdict = { kind: 'deny', why: BROAD }
  const some: Verdict = { kind: 'ask', why: 'deletes files chosen from a whole drive or home folder' }
  const text = plainPwsh(command)
  let ask: Verdict | undefined
  let cwd = place.cwd
  const stack: string[] = []
  const values = new Map<string, readonly string[]>()
  const items = new Map<string, Handed>()
  const valued = (w: string): readonly string[] => {
    const m = /^\$\{?(\w+)\}?(\.path)?(?=$|[\\/])/i.exec(w)
    if (m === null) return [w]
    const name = m[1]!.toLowerCase(), more = w.slice(m[0].length)
    return name === 'pwd' ? [cwd + more] : values.get(name)?.map(v => v + more) ?? [w]
  }
  const wide = (w: string): boolean => valued(w).some(v => broad(v, cwd, place))
  /** Everything handed on goes: refused for a whole place, asked about for a choice from it. */
  const takes = (h: Handed): Verdict | undefined => { if (!h.from.some(wide)) return undefined; if (!h.chosen) return deny; ask ??= some; return undefined }

  // .NET's own way, whose path is an argument in brackets
  for (const m of text.matchAll(/\[(?:system\.)?io\.(?:directory|file)\]::delete\(\s*("[^"]*"|'[^']*'|[^,)]+)/gi)) {
    if (wide(bare(m[1]!.trim()))) return deny
    ask ??= { kind: 'ask', why: 'deletes through .NET' }
  }
  for (const m of text.matchAll(/\b(?:get-item|gi)\s+("[^"]*"|'[^']*'|[^)\s]+)\s*\)\s*\.delete\(/gi)) if (wide(bare(m[1]!))) return deny

  const run = (script: readonly Stage[][], outer: Handed): Verdict | undefined => {
    for (const stages of script) {
      let handed = outer
      for (const [n, stage] of stages.entries()) {
        const all = wordsOf(stage.text), words = all.map(x => x.w)
        const inside = (h: Handed): Verdict | undefined => { for (const b of stage.blocks) { const v = run(b, h); if (v !== undefined) return v } return undefined }

        const set = /^\s*\$(\w+)\s*=\s*((?:"[^"]*"|'[^']*'|[^\s"',])+(?:\s*,\s*(?:"[^"]*"|'[^']*'|[^\s"',])+)*)\s*$/.exec(stage.text)
        if (set !== null && stage.blocks.length === 0) { values.set(set[1]!.toLowerCase(), wordsOf(set[2]!).flatMap(x => valued(x.w))); continue }
        // foreach ($p in …) { … }: the names themselves, or what is in a folder
        const each = /^\s*foreach\s+\$(\w+)\s+in\s+([\s\S]*)$/i.exec(stage.text)
        if (each !== null) {
          const name = each[1]!.toLowerCase(), of = wordsOf(each[2]!).map(x => x.w), listed = fromVerb(of, LISTS)
          values.delete(name); items.delete(name)
          if (listed === undefined) values.set(name, of.flatMap(valued)); else items.set(name, listing(listed))
          const v = inside(outer)
          if (v !== undefined) return v
          continue
        }
        // a condition chooses; what it asks about is not handed to its block
        if (/^\s*(if|elseif|else|while|switch|do|until)\b/i.test(stage.text) && stage.blocks.length > 0) {
          const v = inside({ ...outer, chosen: true })
          if (v !== undefined) return v
          if (fromVerb(words, DELETES) === undefined) continue
        }

        const other = inner(all, stage.text)
        if (other !== undefined && depth < 4) {
          // (bash writes C:\ as /c/, or /mnt/c/ in WSL)
          const line = other.bash ? other.text.replace(/(^|[\s"'])(?:\/mnt)?\/([a-z])(?=$|[\s"'/])/gi, '$1$2:/') : other.text
          const v = deletionVerdict(line, { ...place, cwd }, depth + 1)
          if (v?.kind === 'deny') return v
          ask ??= v
          continue
        }
        if (/^(pop-location|popd)$/i.test(words[0] ?? '')) { cwd = stack.pop() ?? cwd; continue }
        const go = fromVerb(words, MOVES_TO)
        if (go !== undefined) {
          const to = targets(go).find(w => !/^\/d$/i.test(w))
          if (/^push/i.test(nameOf(go[0]))) stack.push(cwd)
          if (to !== undefined) cwd = full(expandPwsh(valued(to)[0]!, place), cwd) || '/'
          continue
        }
        if (nameOf(words[0]) === 'format' || nameOf(words[0]) === 'format.com') { if (words.some(w => /^[a-z]:\\?$/i.test(w))) return { kind: 'deny', why: 'changes disks or partitions' } }
        // an empty folder mirrored over another empties it
        if (nameOf(words[0]) === 'robocopy' && words.some(w => /^\/(mir|purge)$/i.test(w)) && words[2] !== undefined && wide(words[2])) return deny

        const removes = fromVerb(words, DELETES)
        const each1 = /^(%|foreach-object|foreach)$/i.test(words[0] ?? '')
        if (removes !== undefined) {
          const named = targets(removes)
          if (named.some(wide)) return deny
          if (named.length === 0 || named.some(w => ITSELF.test(w))) { const v = takes(handed); if (v !== undefined) return v }
          for (const w of named) { const m = /^\$(\w+)(\.(fullname|pspath))?$/i.exec(w), h = m === null ? undefined : items.get(m[1]!.toLowerCase()); if (h !== undefined) { const v = takes(h); if (v !== undefined) return v } }
        } else if ((each1 && /^delete$/i.test(words[1] ?? '')) || /\$(_|psitem)\.delete(\s|$)/i.test(stage.text)) { const v = takes(handed); if (v !== undefined) return v }

        const lists = fromVerb(words, LISTS)
        if (lists !== undefined) handed = listing(lists)
        else if (/^(where-object|where|\?|select-object|select)$/i.test(words[0] ?? '')) handed = { ...handed, chosen: true }
        // a path by itself at the head of a pipe: "C:\" | Remove-Item
        else if (n === 0 && stages.length > 1 && removes === undefined && stage.blocks.length === 0) handed = { from: words.flatMap(valued), chosen: false }
        const v = inside(each1 || n > 0 ? handed : outer)
        if (v !== undefined) return v
      }
    }
    return undefined
  }
  const listing = (words: readonly string[]): Handed => {
    const named = targets(words)
    // (a pattern beside the folder chooses from it, as -Filter does; a bare * does not)
    const pattern = named.filter((w, n) => n > 0 && /[*?]/.test(w))
    const from = named.filter(w => !pattern.includes(w)).flatMap(valued)
    return { from: from.length > 0 ? from : [cwd], chosen: words.some(w => /^-(filter|include|exclude)$/i.test(w)) || pattern.some(w => !/^\*(\.\*)?$/.test(w)) }
  }
  return run(parse(text), NOTHING) ?? ask
}
