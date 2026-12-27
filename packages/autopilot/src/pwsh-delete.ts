/**
 * What a PowerShell command would delete: a whole drive, a home folder or Windows itself never goes, however it is
 * written. The command is read (pwsh-read.ts) and gone through as PowerShell would, but nothing is run: what its
 * variables, joined paths, pipes and loops come to is worked out as far as it can be told without looking at the disk.
 * It stops slips, not someone set on getting past it. Pure functions, no I/O.
 */
import { homedir } from 'node:os'
import type { Place, Verdict } from './classify.ts'
import { bracketEnd, KEYWORD, plainPwsh, readPwsh, type Block, type Group, type Node, type Pipeline, type Stage } from './pwsh-read.ts'

export { plainPwsh } from './pwsh-read.ts'

/** Folders at the top of a drive that are Windows' and its programs'. */
export const SYSTEM_DIRS = ['windows', 'program files', 'program files (x86)', 'programdata'] as const
/** Folders of a home that hold what its person made, or what every program keeps. (Downloads is one that people do have emptied.) */
const HOME_DIRS = ['appdata', 'appdata/roaming', 'appdata/local', 'appdata/locallow', 'onedrive', 'desktop', 'documents', 'pictures', 'music', 'videos']

const DELETES = /^(remove-item|rm|del|erase|rd|rmdir|ri|rimraf|clear-content|clc)$/
const LISTS = /^(get-childitem|gci|ls|dir)$/
const MOVES_TO = /^(set-location|sl|cd|chdir|push-location|pushd)$/
/** Programs that only start another one. */
const STARTS = /^(npx|bunx|dlx|exec|npm|pnpm|yarn|bun)$/
/** Parameters (or as much of their names as people write) with a value after them. */
const PATHS = /^(p|pa|pat|path|lit\w*|lp|pspath|filepath)$/
const FILTERS = /^(fi|fil|filt\w*|inc\w*)$/
const VALUED = /^(ch\w*|exc\w*|ea|er|erroraction|wa|warningaction|ev|errorvariable|ov|outvariable|depth|stream|credential|argumentlist|args|typename|comobject|property|expandproperty|exp|first|last|skip|index|psprovider|itemtype|value|encoding|verb|windowstyle|workingdirectory|scriptblock|membername|computername|c)$/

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
  let p = raw.replace(/\\/g, '/').replace(/^(microsoft\.powershell\.core\/)?filesystem::/i, '').replace(/^\/\/[?.]\/(unc\/)?/i, (_all, unc?: string) => (unc === undefined ? '' : '//'))
    // a computer's own name for its drives, as seen from the network
    .replace(/^\/\/[^/]+\/([a-z])\$(?=\/|$)/i, '$1:')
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
  while (/^\?*\*[*?]*(\.\*)?$/.test(parts.at(-1) ?? '')) parts.pop()
  return `${share ? '/' : ''}${drive}${parts.length === 0 ? '' : `/${parts.join('/')}`}`.toLowerCase()
}

/** A name with wildcards, as what it matches. */
const matching = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`)

/** Whether a path is a drive, somebody's home (or what holds it, or the main folders in it), or part of Windows. */
function broad(raw: string, cwd: string, place: Place): boolean {
  const path = full(expandPwsh(raw, place), cwd)
  const home = full(homeOf(place), cwd)
  if (/^([a-z]:)?$/.test(path) || home === path || home.startsWith(`${path}/`)) return true
  if (/^\/\/?[^/]+(\/[^/]+)?$/.test(path) && path.startsWith('//')) return true
  if (/^[a-z]:\/users(\/[^/]+)?$/.test(path) && !/[*?[]/.test(path)) return true
  if (path.startsWith(`${home}/`)) {
    const rest = path.slice(home.length + 1)
    return HOME_DIRS.includes(rest) || /^onedrive - [^/]+$/.test(rest) || (/^[^/]*[*?[][^/]*$/.test(rest) && within(rest, HOME_DIRS))
  }
  const [, drive = '', top = '', rest = ''] = /^([a-z]:)\/([^/]+)(\/.*)?$/.exec(path) ?? []
  if (drive === '') return false
  if (/[*?[]/.test(top)) return within(top, [...SYSTEM_DIRS, 'users'])
  if (top === 'users') return /^\/[^/]*[*?[][^/]*$/.test(rest) && home.startsWith(`${drive}/users/`) && within(rest.slice(1), [home.split('/')[2]!])
  // (their short names from the days of DOS)
  if (!(SYSTEM_DIRS as readonly string[]).includes(top) && !/^progra~\d$/.test(top)) return false
  // a folder for passing things, and the working folder of a program that has its own in there
  const work = full(place.cwd, place.cwd), own = work.startsWith(`${drive}/windows/temp/`) || /^[a-z]:\/programdata\/[^/]+\/[^/]/.test(work)
  return !(path.startsWith(`${drive}/windows/temp/`) || (own && `${path}/`.startsWith(`${work}/`)))
}
function within(pattern: string, names: readonly string[]): boolean {
  try { const re = matching(pattern); return names.some(n => re.test(n)) } catch { return false }
}

/** What something comes to: these places themselves, or what is in them (inside), or a choice from that. */
interface Val {
  readonly from: readonly string[]
  readonly inside: boolean
  readonly chosen: boolean
  /** One after another of a loop, which began this deep in conditions: a condition further in chooses from them. */
  readonly loop?: number
  /** Only the names, without where they are: of this. */
  readonly names?: Val
  /** A table's entries (`@{ Path = … }`). */
  readonly table?: ReadonlyMap<string, Val>
}
const NOTHING: Val = { from: [], inside: false, chosen: false }
const just = (...from: readonly string[]): Val => ({ from, inside: false, chosen: false })
/** More than anyone lists; beyond it the rest is not looked at. */
const MOST = 64
const together = (all: readonly Val[]): Val => {
  const some = all.filter(v => v.from.length > 0)
  if (some.length <= 1) return some[0] ?? all.find(v => v.table !== undefined) ?? NOTHING
  return { from: some.flatMap(v => v.from).slice(0, MOST), inside: some.some(v => v.inside), chosen: some.every(v => v.chosen) }
}
const joined = (a: string, b: string): string => (/^[a-z]:[\\/]/i.test(b) ? b : `${a.replace(/[\\/]+$/, '')}\\${b.replace(/^[\\/]+/, '')}`)
const pairs = (a: readonly string[], b: readonly string[], how: (x: string, y: string) => string): string[] => a.flatMap(x => b.map(y => how(x, y))).slice(0, MOST)
/** Without the quotes that hold it together. */
const bare = (w: string): string => w.replace(/"([^"]*)"|'([^']*)'/g, (_all, a?: string, b?: string) => a ?? b ?? '')
const nameOf = (w: string): string => bare(w).replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()

/** The well-known folders .NET names, as PowerShell's variables do. */
const FOLDERS: Record<string, string> = {
  userprofile: '$HOME', desktop: '$HOME\\Desktop', desktopdirectory: '$HOME\\Desktop', mydocuments: '$HOME\\Documents', personal: '$HOME\\Documents', mypictures: '$HOME\\Pictures', mymusic: '$HOME\\Music', myvideos: '$HOME\\Videos',
  applicationdata: '$env:APPDATA', localapplicationdata: '$env:LOCALAPPDATA', commonapplicationdata: '$env:ProgramData', windows: '$env:windir', system: '$env:windir\\System32', programfiles: '$env:ProgramFiles', programfilesx86: '${env:ProgramFiles(x86)}',
}

/** cmd's own `if exist … ` and `for %i in (…) do …`, as what they run. */
function plainCmd(text: string): string {
  const looped = text.replace(/\bfor\s+(?:\/[dr]\s+)?%%?([a-z])\s+in\s+\(([^)]*)\)\s+do\s+([^\r\n]*)/gi, (_all, name: string, set: string, run: string) =>
    (set.match(/"[^"]*"|[^\s,;]+/g) ?? []).slice(0, MOST).map(x => run.replace(new RegExp(`"?%%?~?[a-z]*?${name}\\b"?`, 'gi'), () => x)).join(' & '))
  return looped.replace(/\bif\s+(?:\/i\s+)?(?:not\s+)?(?:exist\s+("[^"]*"|\S+)|errorlevel\s+\d+|defined\s+\w+|\S+==\S+)\s*/gi, '')
}

class Refused extends Error {}

/** One command line, gone through. */
class Reading {
  ask: Verdict | undefined
  private cwd: string
  private was: string
  private readonly stack: string[] = []
  private readonly values = new Map<string, Val>()
  private readonly functions = new Map<string, { readonly params: readonly string[]; readonly body: readonly Pipeline[] }>()
  /** `$_` */
  private item: Val = NOTHING
  private conditions = 0
  private calls = 0
  private nested = 0
  private strings = 0
  private steps = 0
  private readonly place: Place
  private readonly depth: number

  constructor(place: Place, depth: number) { this.place = place; this.depth = depth; this.cwd = this.was = place.cwd }

  // ---- judging
  private asks(why: string): void { this.ask ??= { kind: 'ask', why } }
  private remove(v: Val): void {
    if (!v.from.some(p => broad(p, this.cwd, this.place))) return
    if (!v.chosen) throw new Refused(BROAD)
    this.asks('deletes files chosen from a whole drive or home folder')
  }
  /** Another shell's line, as its own; chosen: made for some of the files only. */
  private other(text: string, shell: 'pwsh' | 'cmd' | 'bash', chosen = false): void {
    if (this.depth >= 4) return
    // (bash writes C:\ as /c/, or /mnt/c/ in WSL; its `then` and `do` stand before a command)
    const plain = shell === 'cmd' ? plainCmd(text) : shell === 'bash' ? text.replace(/(^|[\s"'])(?:\/mnt)?\/([a-z])(?=$|[\s"'/])/gi, '$1$2:/').replace(/(^|[;\n])\s*(then|do|else)\s/g, '$1 ') : text
    const v = deletionVerdict(plain, { ...this.place, cwd: this.cwd }, this.depth + 1)
    if (v?.kind === 'deny' && !chosen) throw new Refused(v.why)
    if (v !== undefined) this.asks(v.why)
  }

  // ---- going through
  /** Every pipeline; what they put out. */
  script(body: readonly Pipeline[]): Val {
    const out: Val[] = []
    for (const p of body) out.push(this.pipeline(p))
    return out.length === 0 ? NOTHING : together(out)
  }
  /** A block, `$_` in it being this; if: only on a condition. */
  private block(b: Block, item: Val, on = false): Val {
    const was = this.item, deep = this.conditions
    this.item = item
    if (on) this.conditions++
    const v = this.script(b.body)
    this.item = was
    this.conditions = deep
    return v
  }
  /** @param given - its value is given on (`$a = $b = …`), which an assignment by itself does not do. */
  private pipeline(p: Pipeline, given = false): Val {
    // (a script made to be long: what it comes to is not told any more, and asked about)
    if (++this.steps > 20000) { this.asks('too long to be read'); return NOTHING }
    const [first, eq] = p[0]!.nodes
    if (first?.k === 'word' && eq?.k === 'mark' && eq.raw !== ',') {
      const name = this.named(/\$(?:\{([^}]*)\}|([\w:]+))$/.exec(first.raw)?.slice(1).find(x => x !== undefined) ?? '')
      const rest = { ...p[0]!, nodes: p[0]!.nodes.slice(2) }
      // (`$a = $b = …`, so many deep)
      const v = rest.nodes.length === 0 || this.nested > 50 ? NOTHING : (this.nested++, this.pipeline([rest, ...p.slice(1)], true))
      this.nested = 0
      const old = this.values.get(name)
      // one more in a list, or more of a path
      const now = eq.raw === '=' || old === undefined ? v : v.from.some(x => /^([a-z]:|~|\$|[\\/]{2})/i.test(x)) ? together([old, v]) : old.from.length > 0 && v.from.length > 0 ? { ...old, from: pairs(old.from, v.from, (a, b) => a + b) } : old
      const { loop: _loop, ...kept } = now
      this.values.set(name, kept)
      return given ? kept : NOTHING
    }
    let v: Val | undefined
    for (const stage of p) v = this.stage(stage, v)
    return v ?? NOTHING
  }
  private stage(stage: Stage, input: Val | undefined): Val {
    const { nodes } = stage, first = nodes[0]!
    if (first.k === 'word') {
      const key = first.raw.toLowerCase()
      if (KEYWORD.test(key) && !(key === 'foreach' && input !== undefined)) return this.statement(key, stage)
      if (/^(return|throw|begin|process|end|\.|then)$/.test(key) && nodes.length > 1) return this.stage({ ...stage, nodes: nodes.slice(1) }, input)
      if (/^[a-z_%?]/i.test(first.raw) || /^["'.~\\/]/.test(first.raw) && this.isProgram(stage)) return this.command(stage, input)
    }
    // a script block by itself is run by the & before it
    if (first.k === 'block') return together(nodes.map(n => (n.k === 'block' ? this.block(n, input ?? this.item) : NOTHING)))
    return this.expression(nodes)
  }
  /** A name in quotes, or a path: something started (after &), not a value. */
  private isProgram({ nodes }: Stage): boolean {
    const name = nodes[0]!.k === 'word' ? nodes[0]!.raw : ''
    return !/^["']/.test(name) || (nodes.length > 1 && nodes[1]!.k !== 'mark' && !(nodes[1]!.k === 'word' && /^(\+|-(f|join|replace|split|eq|ne|like|match|in))$/i.test(nodes[1]!.raw)))
  }
  private statement(key: string, stage: Stage): Val {
    const { nodes } = stage
    if (key === 'function' || key === 'filter') {
      const name = nodes[1]?.k === 'word' ? nodes[1].raw.replace(/^(global|script|local):/i, '').toLowerCase() : ''
      const body = nodes.find((n): n is Block => n.k === 'block')
      if (body === undefined) return NOTHING
      const head = nodes.find((n): n is Group => n.k === 'group') ?? body.body[0]?.[0]?.nodes.find((n, i, all): n is Group => n.k === 'group' && i > 0 && all[i - 1]!.k === 'word' && /^param$/i.test((all[i - 1] as { raw: string }).raw))
      const params = head === undefined ? [] : head.body.flatMap(p => p.flatMap(s => s.nodes)).flatMap(n => (n.k === 'word' ? /^(?:\[[^\]]*\])*\$(\w+)$/.exec(n.raw)?.[1]?.toLowerCase() ?? [] : []))
      this.functions.set(name, { params, body: body.body })
      this.block(body, NOTHING)
      return NOTHING
    }
    if (key === 'foreach') {
      const head = nodes.find((n): n is Group => n.k === 'group'), body = nodes.find((n): n is Block => n.k === 'block')
      const [v, , ...of] = head?.body[0]?.[0]?.nodes ?? []
      if (head === undefined || v?.k !== 'word') return NOTHING
      const all = of.length === 0 ? NOTHING : this.pipeline([{ src: stage.src, nodes: of }, ...head.body[0]!.slice(1)])
      this.values.set(this.named(v.raw.replace(/^\$/, '')), { ...all, loop: this.conditions })
      return body === undefined ? NOTHING : this.block(body, this.item)
    }
    // a condition is looked at; what stands under it is done to some, not all
    const out: Val[] = []
    let leaves = false
    for (const n of nodes) {
      if (n.k === 'group') this.script(n.body)
      else if (n.k === 'block') {
        out.push(this.block(n, this.item, !/^(try|finally|do)$/.test(key)))
        leaves ||= n.body.some(p => p[0]!.nodes[0]!.k === 'word' && /^(continue|return|break)$/i.test((p[0]!.nodes[0] as { raw: string }).raw))
      }
    }
    // (`if (…) { continue }`: what comes after it in the loop is for some as well)
    if (leaves) this.conditions++
    return out.length === 0 ? NOTHING : together(out)
  }

  private command(stage: Stage, input: Val | undefined): Val {
    const { nodes } = stage
    let name = nameOf((nodes[0] as { raw: string }).raw), rest = nodes.slice(1)
    while (STARTS.test(name)) {
      const n = rest.findIndex(x => x.k === 'word' && !x.raw.startsWith('-'))
      if (n < 0) return NOTHING
      name = nameOf((rest[n] as { raw: string }).raw).replace(/@.*$/, '')
      rest = rest.slice(n + 1)
    }
    if (this.shell(name, rest, stage.src)) return NOTHING

    const { said, given, tables } = this.args(rest)
    const has = (re: RegExp): Val[] => [...given].filter(([k]) => re.test(k)).map(([, v]) => v)
    for (const t of tables) for (const [k, v] of t) { given.set(k, v) }
    const paths = [...has(PATHS), ...said]
    const filtered = has(FILTERS).some(v => v.from.some(x => !/^\*(\.\*)?$/.test(x)))
    const target = (): Val => (paths.length > 0 ? together(paths) : input ?? NOTHING)

    if (DELETES.test(name)) {
      const v = target()
      if (paths.length === 0) this.remove(filtered ? { ...v, chosen: true } : v)
      else for (const x of paths) this.remove(filtered ? { ...x, chosen: true } : x)
      return NOTHING
    }
    if (LISTS.test(name)) {
      // (a pattern beside the folder chooses from it, as -Filter does)
      const pattern = given.size === 0 || has(PATHS).length === 0 ? said.slice(1).filter(v => v.from.some(x => /[*?]/.test(x) && !/^\*(\.\*)?$/.test(x))) : []
      const of = paths.filter(v => !pattern.includes(v)), from = of.length > 0 ? together(of) : input ?? just(this.cwd)
      return { from: from.from.length > 0 || of.length > 0 ? from.from : [this.cwd], inside: true, chosen: from.chosen || filtered || pattern.length > 0 }
    }
    if (MOVES_TO.test(name)) {
      const to = paths.flatMap(v => v.from).find(w => !/^\/d$/i.test(w))
      if (name.startsWith('push')) this.stack.push(this.cwd)
      if (to === undefined) return NOTHING
      const back = this.was
      this.was = this.cwd
      this.cwd = to === '-' ? back : full(expandPwsh(to, this.place), this.cwd) || '/'
      return NOTHING
    }
    switch (name) {
      case 'pop-location': case 'popd': this.cwd = this.stack.pop() ?? this.cwd; return NOTHING
      case 'get-location': case 'gl': case 'pwd': return just(this.cwd)
      case 'get-item': case 'gi': case 'resolve-path': case 'rvpa': case 'convert-path': return filtered ? { ...target(), chosen: true } : target()
      case 'write-output': case 'echo': case 'write': return together(said.length > 0 ? said : [input ?? NOTHING])
      case 'join-path': {
        const [a, ...b] = [...has(PATHS), ...said.slice(0, has(PATHS).length > 0 ? 0 : 1), ...has(/^(ch|additionalch)/), ...said.slice(has(PATHS).length > 0 ? 0 : 1)]
        return a === undefined ? NOTHING : b.slice(0, MOST).reduce((x, y) => this.concat(x, y, joined), a)
      }
      case 'split-path': return given.has('leaf') || given.has('qualifier') ? NOTHING : this.member(target(), 'parent')
      case 'get-psdrive': case 'get-volume': return said.length > 0 || given.has('name') ? NOTHING : just('$env:SystemDrive\\')
      case 'new-object': {
        const [type, ...of] = [...has(/^typename$/), ...said, ...has(/^(args|argumentlist)$/)]
        return /(directory|file)info$/i.test(type?.from[0] ?? '') ? together(of.length > 0 ? of : [NOTHING]) : NOTHING
      }
      case 'where-object': case 'where': case '?': return input === undefined ? NOTHING : { ...input, chosen: input.chosen || input.inside }
      case 'select-object': case 'select': {
        const some = has(/^(first|last|skip|index)$/).length > 0 && input?.inside === true
        return input === undefined ? NOTHING : { ...input, chosen: input.chosen || some }
      }
      case 'sort-object': case 'sort': case 'tee-object': case 'tee': case 'get-unique': return input ?? NOTHING
      case '%': case 'foreach-object': case 'foreach': {
        const blocks = rest.filter((n): n is Block => n.k === 'block')
        if (blocks.length > 0) { const item = { ...input ?? NOTHING, loop: this.conditions }; return together(blocks.map(b => this.block(b, item))) }
        const member = [...has(/^membername$/), ...said][0]?.from[0] ?? ''
        if (/^delete$/i.test(member)) { this.remove(input ?? NOTHING); return NOTHING }
        return this.member(input ?? NOTHING, member)
      }
      case 'format': case 'format.com': if (said.some(v => v.from.some(w => /^[a-z]:\\?$/i.test(w)))) throw new Refused('changes disks or partitions'); return NOTHING
      // an empty folder mirrored over another empties it
      case 'robocopy': {
        const words = said.flatMap(v => v.from), to = words.filter(w => !/^\/[a-z]/i.test(w))[1]
        if (words.some(w => /^\/(mir|purge)$/i.test(w)) && to !== undefined) this.remove(just(to))
        return NOTHING
      }
      case 'git': {
        const words = rest.map(n => (n.k === 'word' ? bare(n.raw) : '')), n = words.indexOf('clean')
        if (n >= 0 && words.slice(n).some(w => /^(--force|-\w*f\w*)$/.test(w))) this.remove(just(words[words.indexOf('-C') + 1] !== undefined && words.includes('-C') ? words[words.indexOf('-C') + 1]! : this.cwd))
        return NOTHING
      }
    }
    // one written here: gone through with what it is given
    const own = this.functions.get(name)
    if (own !== undefined && this.calls < 8) {
      this.calls++
      own.params.forEach((p, i) => { this.values.set(p, given.get(p) ?? (said[i] ?? (i === 0 ? input : undefined)) ?? NOTHING) })
      const v = this.block({ k: 'block', body: own.body, at: 0, end: 0, tight: false }, input ?? NOTHING)
      this.calls--
      return v
    }
    for (const n of rest) if (n.k === 'block') this.block(n, input ?? this.item)
    return NOTHING
  }
  /** What a command is given: by itself, by name, and from tables (`@p`). Each is gone through once. */
  private args(nodes: readonly Node[]): { said: Val[]; given: Map<string, Val>; tables: ReadonlyMap<string, Val>[] } {
    const said: Val[] = [], given = new Map<string, Val>(), tables: ReadonlyMap<string, Val>[] = []
    let i = 0
    /** The next one: things written together, and lists of them. */
    const next = (): Val => {
      const list: Val[] = []
      do {
        if (nodes[i]?.k === 'mark') i++
        const from = i
        while (i < nodes.length && nodes[i]!.k !== 'mark' && (i === from || nodes[i]!.tight)) i++
        if (i > from) list.push(this.term(nodes.slice(from, i)))
      } while (nodes[i]?.k === 'mark')
      return list.length === 0 ? NOTHING : together(list)
    }
    while (i < nodes.length) {
      const n = nodes[i]!
      if (n.k === 'block') { i++; continue }
      const p = n.k === 'word' ? /^[-\u2013-\u2015]([a-z]\w*)(?::(.*))?$/i.exec(n.raw) : null
      if (p !== null) {
        const key = p[1]!.toLowerCase(), takes = PATHS.test(key) || FILTERS.test(key) || VALUED.test(key)
        i++
        if (p[2] !== undefined && p[2] !== '') { given.set(key, this.word(p[2])); continue }
        const after = nodes[i]
        // (-Leaf, -Recurse and what is not known stand alone)
        if ((takes || p[2] === '') && after !== undefined && after.k !== 'block' && !(after.k === 'word' && /^-[a-z]/i.test(after.raw))) given.set(key, next())
        else given.set(key, NOTHING)
        continue
      }
      if (n.k === 'word' && /^@\w+$/.test(n.raw)) { i++; const t = this.values.get(this.named(n.raw.slice(1)))?.table; if (t !== undefined) tables.push(t); continue }
      const at = i
      said.push(next())
      if (i === at) i++
    }
    return { said, given, tables }
  }
  /** A program that is given another command line: that is judged. @returns whether it was one. */
  private shell(name: string, nodes: readonly Node[], src: string): boolean {
    const words = nodes.map(n => (n.k === 'word' ? n.raw : ''))
    /** The line from a word on, as written; one quoted word is the line inside the quotes. */
    const from = (n: number, shell: 'pwsh' | 'cmd' | 'bash'): boolean => {
      if (n >= nodes.length || n < 0) return true
      const only = nodes[n]!
      if (n === nodes.length - 1 && only.k === 'word') { const v = this.word(only.raw); for (const text of v.from) this.other(text, shell, v.chosen) }
      else if (only.k === 'block') this.block(only, NOTHING)
      else this.other(src.slice(only.at, nodes.at(-1)!.end), shell)
      return true
    }
    /** Past the options, some of which take the word after them. */
    const past = (n: number, takes: RegExp): number => { while (n < words.length && words[n]!.startsWith('-')) n += takes.test(words[n]!) ? 2 : 1; return n }
    const flag = (re: RegExp): number => words.findIndex(w => re.test(w))
    switch (name) {
      case 'cmd': { const n = flag(/^\/[ck]$/i); return n < 0 || from(n + 1, 'cmd') }
      case 'sudo': case 'gsudo': return from(past(0, /^-(u|g|-user|-integrity|i)$/i), 'pwsh')
      case 'powershell': case 'pwsh': {
        const coded = flag(/^-e(c|nc|ncodedcommand)?$/i)
        if (coded >= 0 && words[coded + 1] !== undefined) { this.other(Buffer.from(bare(words[coded + 1]!), 'base64').toString('utf16le'), 'pwsh'); return true }
        if (flag(/^-f(ile)?$/i) >= 0) return true
        const said = flag(/^-c(ommand)?$/i)
        return from(said >= 0 ? said + 1 : past(0, /^-(ex|ep|executionpolicy|w|windowstyle|version|o|outputformat|inputformat|configurationname|workingdirectory|wd)$/i), 'pwsh')
      }
      case 'iex': case 'invoke-expression': { for (const text of together([...this.args(nodes).said, NOTHING]).from) this.other(text, 'pwsh'); return true }
      case 'start-process': case 'saps': case 'start': {
        const { said, given } = this.args(nodes)
        const line = [given.get('filepath'), ...said, given.get('argumentlist'), given.get('args')].flatMap(v => v?.from ?? [])
        if (line.length > 1) this.other(line.join(' '), 'pwsh')
        return true
      }
      case 'wsl': return from(past(0, /^(-d|-u|--distribution|--user|--cd|--shell-type)$/i), 'bash')
      case 'bash': case 'sh': case 'zsh': { const n = flag(/^-\w*c$/); return n < 0 || from(n + 1, 'bash') }
    }
    return false
  }

  // ---- what things come to
  private named(name: string): string { return name.toLowerCase().replace(/^(global|script|local|private|using|variable):/, '') }
  private lookup(name: string): Val | undefined {
    const key = this.named(name)
    if (key === 'pwd') return just(this.cwd)
    const v = key === '_' || key === 'psitem' || key === 'input' ? this.item : this.values.get(key)
    return v !== undefined && v.loop !== undefined && v.inside && this.conditions > v.loop ? { ...v, chosen: true } : v
  }
  private member(v: Val, name: string): Val {
    const key = name.toLowerCase(), entry = v.table?.get(key)
    if (entry !== undefined) return entry
    if (/^(fullname|path|pspath|providerpath|root|rootdirectory|value|item)$/.test(key)) return v
    if (/^(parent|directory|directoryname|psparentpath)$/.test(key)) return v.inside ? { ...v, inside: false } : { ...v, from: v.from.map(p => `${p}\\..`) }
    if (/^(name|basename|pschildname)$/.test(key)) return v.inside ? { from: ['*'], inside: false, chosen: v.chosen, names: v } : { ...v, from: v.from.map(p => p.replace(/^.*[\\/](?=.)/, '')) }
    return NOTHING
  }
  /** One text after another; names after a folder are what is in it. */
  private concat(a: Val, b: Val, how = (x: string, y: string): string => x + y): Val {
    if (a.from.length === 0 && b.from.length === 0) return NOTHING
    const empty = a.from.every(x => x === '')
    // the things of a folder, and more after them: something in each
    const left = a.inside && !empty ? { ...a, inside: false, from: a.from.map(x => `${x}\\*`) } : a
    const names = b.names ?? (b.inside && !empty ? b : undefined)
    // (after a blank it is a place in a command line, not a name in a folder)
    const apart = b.inside && !empty && left.from.every(x => /[\s"']$/.test(x))
    const right = apart ? b.from.map(x => `${x}\\*`) : b.inside && !empty ? ['*'] : b.from.length === 0 ? ['_'] : b.from
    const from = pairs(left.from.length === 0 ? ['_'] : left.from, right, how)
    // (names of what is somewhere else are a choice here)
    const here = names === undefined || apart || from.some(x => names.from.some(y => full(expandPwsh(x, this.place), this.cwd) === full(expandPwsh(y, this.place), this.cwd)))
    return { from, inside: empty && b.inside, chosen: a.chosen || b.chosen || !here }
  }
  /** `$( … )` in a string, which may hold a string with another. */
  private quoted(text: string): Val {
    if (this.strings > 20) return NOTHING
    this.strings++
    const v = this.script(readPwsh(text))
    this.strings--
    return v
  }
  /** A word as it is written: its quotes, the variables in it. */
  private word(raw: string): Val {
    const pieces: Val[] = []
    const text = (t: string, quoted: boolean): void => {
      const re = /\$\(|\$(?:\{([^}]+)\}|((?:\w+:)?\w+))((?:\.\w+|\[[^\]]*\])*)/g
      let at = 0
      for (let m = re.exec(t); m !== null; m = re.exec(t)) {
        if (m.index > at) pieces.push(just(t.slice(at, m.index)))
        if (m[0] === '$(') { const end = bracketEnd(t, m.index + 1); pieces.push(this.quoted(t.slice(m.index + 2, end - 1))); at = re.lastIndex = end; continue }
        const name = (m[1] ?? m[2])!, v = this.lookup(name)
        at = quoted ? re.lastIndex = re.lastIndex - m[3]!.length : re.lastIndex
        // (one not known here is left as written: the well-known folders are filled in later)
        const known = v ?? just(`\${${name}}`.replace(/^\$\{(\w+(?::\w+)?)\}$/, '$$$1'))
        pieces.push(quoted ? known : this.members(known, m[3]!))
      }
      if (at < t.length) pieces.push(just(t.slice(at)))
    }
    const w = raw.replace(/^(?:\[[\w.[\], ]+\])+(?=[$"'~\w])/, '')
    for (let i = 0; i < w.length;) {
      if (w[i] === "'") { const e = w.indexOf("'", i + 1), end = e < 0 ? w.length : e; pieces.push(just(w.slice(i + 1, end))); i = end + 1; continue }
      if (w[i] === '"') { let e = i + 1; while (e < w.length && w[e] !== '"') e = w[e] === '$' && w[e + 1] === '(' ? bracketEnd(w, e + 1) : e + 1; text(w.slice(i + 1, e), true); i = e + 1; continue }
      let e = i
      while (e < w.length && w[e] !== '"' && w[e] !== "'") e++
      text(w.slice(i, e), false)
      i = e
    }
    if (pieces.length === 0) return just('')
    return pieces.length === 1 ? pieces[0]! : pieces.reduce((a, b) => this.concat(a, b))
  }
  /** `.FullName`, `[0]` … after a value. */
  private members(v: Val, tail: string): Val {
    for (const m of tail.matchAll(/\.(\w+)|\[([^\]]*)\]/g)) {
      if (m[1] !== undefined) v = this.member(v, m[1])
      else if (v.table !== undefined) v = this.member(v, bare(m[2]!))
      else v = v.inside ? { ...v, chosen: true } : /^\d+$/.test(m[2]!) ? { ...v, from: v.from.slice(Number(m[2]), Number(m[2]) + 1) } : v
    }
    return v
  }
  /** What stands in brackets, one by one between its commas. */
  private listed(g: Group): Val[] {
    const nodes = g.body[0]?.[0]?.nodes ?? []
    if (g.body.length !== 1 || g.body[0]!.length !== 1 || !nodes.some(n => n.k === 'mark')) return g.body.length === 0 ? [] : [this.script(g.body)]
    const out: Val[] = []
    let from = 0
    nodes.forEach((n, i) => { if (n.k === 'mark') { out.push(this.expression(nodes.slice(from, i))); from = i + 1 } })
    out.push(this.expression(nodes.slice(from)))
    return out
  }
  private group(g: Group): Val {
    if (g.open !== '@{') return this.script(g.body)
    const table = new Map<string, Val>()
    for (const p of g.body) {
      const [key, eq, ...rest] = p[0]!.nodes
      if (key?.k !== 'word' || eq?.k !== 'mark' || rest.length === 0) continue
      table.set(bare(key.raw).toLowerCase(), this.pipeline([{ src: p[0]!.src, nodes: rest }, ...p.slice(1)]))
    }
    return { ...NOTHING, table }
  }
  /** Things written together: a value, what is asked of it and done with it. */
  private term(nodes: readonly Node[]): Val {
    let v: Val = NOTHING
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!, called = nodes[i + 1]?.k === 'group' && (nodes[i + 1] as Group).open === '(' ? nodes[i + 1] as Group : undefined
      if (n.k === 'mark') continue
      if (n.k === 'block') { this.block(n, this.item); continue }
      if (n.k === 'group') { const g = this.group(n); v = i > 0 && v !== NOTHING && n.open === '$(' ? this.concat(v, g) : g; continue }
      const type = /^\[([\w.]+)\](?:::(\w+))?$/.exec(n.raw)
      if (type !== null) {
        if (type[2] === undefined) { if (i > 0) v = this.members(v, n.raw); continue }
        v = called !== undefined ? this.dotnet(type[1]!, type[2], this.listed(called)) : NOTHING
        if (called !== undefined) i++
        continue
      }
      const method = called !== undefined ? /^(.*)\.(\w+)$/.exec(n.raw) : null
      if (method !== null) {
        const of = method[1] === '' ? v : i > 0 && /^[.[]/.test(method[1]!) ? this.members(v, method[1]!) : this.word(method[1]!)
        v = this.method(of, method[2]!.toLowerCase(), called!)
        i++
        continue
      }
      v = i === 0 || v === NOTHING ? this.word(n.raw) : /^(\.\w|\[)/.test(n.raw) ? this.members(v, n.raw) : this.concat(v, this.word(n.raw))
    }
    return v
  }
  private method(v: Val, name: string, g: Group): Val {
    const block = g.body[0]?.[0]?.nodes.find((n): n is Block => n.k === 'block')
    if (name === 'foreach' && block !== undefined) return this.block(block, { ...v, loop: this.conditions })
    if (name === 'where') return { ...v, chosen: v.chosen || v.inside }
    const given = this.listed(g)
    if (name === 'delete' || /^delete(folder|file|directory)$/.test(name)) {
      this.remove(name === 'delete' ? v : given[0] ?? NOTHING)
      this.asks('deletes through .NET')
      return NOTHING
    }
    if (/^get(directories|files|filesysteminfos)$/.test(name)) return { ...v, inside: true, chosen: v.chosen || given.some(x => x.from.some(p => !/^\*(\.\*)?$/.test(p))) }
    return /^(tostring|trim|trimend|trimstart|tolower|toupper|gettype)$/.test(name) ? v : NOTHING
  }
  private dotnet(type: string, name: string, given: readonly Val[]): Val {
    const of = type.toLowerCase().replace(/^system\./, ''), what = name.toLowerCase(), first = given[0] ?? NOTHING
    if (/^(io\.(directory|file)|(microsoft\.visualbasic\.)?fileio\.filesystem)$/.test(of) && /^delete(directory|file)?$/.test(what)) { this.remove(first); this.asks('deletes through .NET'); return NOTHING }
    if (of === 'io.directory' && /^(get|enumerate)(directories|files|filesystementries)$/.test(what)) return { from: first.from, inside: true, chosen: given.length > 1 && given[1]!.from.some(p => !/^\*(\.\*)?$/.test(p)) }
    if (of === 'io.path' && (what === 'combine' || what === 'join')) return given.length === 0 ? NOTHING : given.reduce((a, b) => this.concat(a, b, joined))
    if (of === 'io.path' && what === 'getdirectoryname') return this.member(first, 'parent')
    if (/^io\.(path|directoryinfo|fileinfo)$/.test(of) && (what === 'getfullpath' || what === 'new')) return first
    if (of === 'io.directory' && what === 'getcurrentdirectory') return just(this.cwd)
    if (of === 'environment' && what === 'getfolderpath') { const f = FOLDERS[(first.from[0] ?? '').toLowerCase().replace(/^.*::/, '')]; return f === undefined ? NOTHING : just(f) }
    if (of === 'environment' && what === 'getenvironmentvariable') return first.from[0] === undefined ? NOTHING : just(`$env:${first.from[0]}`)
    if (of === 'io.driveinfo' && what === 'getdrives') return just('$env:SystemDrive\\')
    return NOTHING
  }
  /** Values with `+`, `-f` and commas between them. */
  private expression(nodes: readonly Node[]): Val {
    // 'C:\'+'Users' is three
    const parts: Node[] = nodes.flatMap((n): Node[] => {
      if (n.k !== 'word' || !n.raw.includes('+') || n.raw === '+') return [n]
      const cut = n.raw.match(/(?:"[^"]*"?|'[^']*'?|[^"'+])+|\+/g) ?? [n.raw]
      return cut.map((raw, i) => ({ ...n, raw, tight: i === 0 && n.tight }))
    })
    const split = (of: readonly Node[], at: (n: Node) => boolean): Node[][] => { const out: Node[][] = [[]]; for (const n of of) if (at(n)) out.push([]); else out.at(-1)!.push(n); return out.filter(x => x.length > 0) }
    const is = (re: RegExp) => (n: Node): boolean => n.k === 'word' && re.test(n.raw)
    const terms = (of: readonly Node[]): Val[] => {
      const out: Val[] = []
      for (let i = 0; i < of.length;) { const from = i; do i++; while (i < of.length && of[i]!.tight); out.push(this.term(of.slice(from, i))) }
      return out
    }
    const list = (of: readonly Node[]): Val[] => split(of, n => n.k === 'mark').map(x => together([...terms(x), NOTHING]))
    const sums = split(parts, is(/^\+$/)).map(sum => {
      const [text, ...args] = split(sum, is(/^-f$/i))
      if (text === undefined) return NOTHING
      if (args.length > 0) {
        const given = list(args[0]!)
        return { ...together([...list(text), NOTHING]), from: together([...list(text), NOTHING]).from.map(t => t.replace(/\{(\d+)[^}]*\}/g, (_all, n: string) => given[Number(n)]?.from[0] ?? '_')) }
      }
      // compared, replaced, split: no path any more
      const all = list(sum)
      return sum.some(is(/^-[a-z]\w*$/i)) ? NOTHING : together([...all, NOTHING])
    })
    if (sums.length === 0) return NOTHING
    const lists = parts.some(n => n.k === 'mark' || (n.k === 'group' && n.open === '@('))
    return sums.length === 1 ? sums[0]! : lists ? together(sums) : sums.reduce((a, b) => this.concat(a, b))
  }
}

/**
 * Judge what a command line deletes.
 * @param command - the command line.
 * @param place - working directory and home.
 * @returns a refusal, a question, or nothing to say about it.
 */
export function deletionVerdict(command: string, place: Place, depth = 0): Verdict | undefined {
  const reading = new Reading(place, depth)
  try { reading.script(readPwsh(plainPwsh(command))) } catch (error) {
    if (error instanceof Refused) return { kind: 'deny', why: error.message }
    throw error
  }
  return reading.ask
}
