/**
 * The same local rules for PowerShell (the shell tool on Windows, `pwsh`): what never runs, what runs without asking,
 * and the rest left to the level. Pure functions, no I/O.
 */
import { isAbsolute } from 'node:path'
import { deletionVerdict, expandPwsh, plainPwsh, SYSTEM_DIRS } from './pwsh-delete.ts'
import { classifyPath, type Place, type Verdict } from './classify.ts'

/** Never, whatever the level: it can wreck the machine, the disk, or run code fetched from anywhere. */
const NEVER: readonly [RegExp, string][] = [
  [/\b(format-volume|clear-disk|initialize-disk|remove-partition|set-partition)\b/i, 'changes disks or partitions'],
  [/\b(diskpart|bcdedit|bootrec|vssadmin\s+delete|wbadmin\s+delete|cipher\s+\/w)\b/i, 'changes the disk, boot setup or backups'],
  [/\b(stop-computer|restart-computer)\b|\bshutdown(\.exe)?\s+[-/]/i, 'shuts the machine down'],
  [/\breg(\.exe)?\s+(delete|import|load|unload)\b|\bremove-item\b[^|;]*\b(hklm|hkcu):/i, 'changes the registry'],
  [/\b(set-executionpolicy)\b[^|;]*\b(unrestricted|bypass)\b[^|;]*\blocalmachine\b/i, 'lowers the script policy for the whole machine'],
  // a script fetched and run in one go: whatever the address serves would run
  [/\b(iwr|irm|curl|wget|invoke-webrequest|invoke-restmethod)\b[^;]*\|\s*(iex|invoke-expression)\b|\b(iex|invoke-expression)\b\s*\(?\s*\(?\s*(new-object\s+net\.webclient|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i, 'runs a script straight from the network'],
  [new RegExp(String.raw`\b[a-z]:\\(${SYSTEM_DIRS.map(d => d.replace(/[()]/g, String.raw`\$&`)).join('|')})\\?`, 'i'), 'touches Windows or installed programs'],
  [/(\.ssh|\.aws|\.azure|\.kube|\.gnupg)[\\/]|\b(id_rsa|id_ed25519|credentials)\b/i, 'touches keys or credentials'],
]

/** Read-only cmdlets and the usual aliases: they only look. */
const LOOKS = /^(get-[\w-]+|select-[\w-]+|where-object|foreach-object|sort-object|group-object|measure-object|compare-object|format-[\w-]+|out-string|out-host|write-output|write-host|write-verbose|test-path|resolve-path|split-path|join-path|convert(to|from)-[\w-]+|ls|dir|gci|cat|type|gc|pwd|gl|cd|sl|chdir|echo|where|select|sort|measure|ft|fl|%|\?|help|man|which|cls|clear-host|start-sleep|sleep|exit|return|\$\w+|\(|\[)/i

/** Development tools a command may run (as in the bash rules). */
const TOOLS = /^(git|gh|npm|npx|pnpm|yarn|bun|node|deno|tsc|tsx|vitest|jest|eslint|prettier|pip|pip3|uv|python|python3|py|pytest|ruff|poetry|cargo|rustc|rustup|go|make|cmake|mvn|gradle|java|javac|dotnet|msbuild|nuget|docker|kubectl|helm|terraform|rg|fd|jq|code|tar|curl\.exe|where\.exe)(\.exe|\.cmd)?$/i

/** Changing files: fine inside the working directory, asked about elsewhere. */
const WRITES = /^(new-item|ni|mkdir|md|set-content|sc|add-content|ac|out-file|copy-item|cp|copy|cpi|move-item|mv|move|mi|rename-item|ren|rni|remove-item|rm|del|erase|ri|rd|rmdir|clear-content|clc|expand-archive|compress-archive|tee-object|tee)$/i

/** The statements of a command line, roughly: split on ; | && || and line breaks, outside quotes. */
export function pwshStatements(command: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (quote) { cur += c; if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") { quote = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && command[i + 1] === '&')) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      if (c === '&' || (c === '|' && command[i + 1] === '|')) i++
      continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** The words of one statement, quotes removed (enough to find the verb and its paths). */
const wordsOf = (s: string): string[] => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(w => w.replace(/^["']|["']$/g, ''))

/** Judge one PowerShell command line. */
export function classifyPwsh(command: string, place: Place): Verdict {
  const text = String(command)
  for (const [re, why] of NEVER) if (re.test(text)) return { kind: 'deny', why: `PowerShell: ${why}` }
  const deletion = deletionVerdict(text, place)
  if (deletion?.kind === 'deny') return { kind: 'deny', why: `PowerShell: ${deletion.why}` }
  // (comments and the text of here-strings run nothing)
  const statements = pwshStatements(plainPwsh(text))
  if (statements.length === 0) return { kind: 'allow', why: 'empty command' }
  let asked: string | undefined = deletion?.why
  for (const s of statements) {
    const words = wordsOf(s.replace(/^[&.]\s*/, ''))
    const verb = (words[0] ?? '').toLowerCase()
    if (LOOKS.test(verb) || TOOLS.test(verb.replace(/^.*[\\/]/, ''))) continue
    if (WRITES.test(verb)) {
      // the paths it names: inside the working directory, or asked about
      for (const word of words.slice(1)) {
        if (word.startsWith('-')) continue
        const w = expandPwsh(word, place)
        const looksLikePath = /[\\/]|^\.\.?$|^[a-z]:/i.test(w) || isAbsolute(w)
        if (!looksLikePath) continue
        // a Windows path (C:\…, \\server\…) is outside unless it is under the working directory, whatever the host
        if (/^[a-z]:|^\\\\/i.test(w)) {
          const norm = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          if (!(norm(w) === norm(place.cwd) || norm(w).startsWith(`${norm(place.cwd)}/`))) asked ??= `${verb} outside the working directory (${w})`
          continue
        }
        const v = classifyPath(w.replace(/\\/g, '/'), place)
        if (v.kind === 'deny') return { kind: 'deny', why: `PowerShell: ${v.why}` }
        if (v.kind === 'ask') asked ??= `${verb} outside the working directory (${w})`
      }
      continue
    }
    asked ??= `${verb || 'this command'} is not one the rules know`
  }
  return asked ? { kind: 'ask', why: asked } : { kind: 'allow', why: 'reads, runs development tools, or changes files in the working directory' }
}
