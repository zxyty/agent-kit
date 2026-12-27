/**
 * Reading a PowerShell script as far as judging it needs: pipelines of stages, their words, and what stands in brackets
 * and braces. It never fails: what it cannot make sense of is left as words. Pure functions, no I/O.
 */

interface Placed { readonly at: number; readonly end: number; /** Nothing between it and what is before it. */ readonly tight: boolean }
/** A word as written, quotes and all. */
export interface Word extends Placed { readonly k: 'word'; readonly raw: string }
/** `,` between things; `=` and `+=` after a variable. */
export interface Mark extends Placed { readonly k: 'mark'; readonly raw: string }
/** `( … )`, `@( … )`, `$( … )` or a table, `@{ … }`. */
export interface Group extends Placed { readonly k: 'group'; readonly open: string; readonly body: readonly Pipeline[] }
/** `{ … }` */
export interface Block extends Placed { readonly k: 'block'; readonly body: readonly Pipeline[] }
export type Node = Word | Mark | Group | Block
/** One command between pipes; src is the text its places are in. */
export interface Stage { readonly nodes: readonly Node[]; readonly src: string }
export type Pipeline = readonly Stage[]

/** Deeper than anyone writes; what is beyond is read flat. */
const DEEPEST = 40

/** What begins a statement that goes on with a block, on the next line too. */
export const KEYWORD = /^(if|elseif|else|while|switch|do|until|for|foreach|try|catch|finally|trap|function|filter)$/i

/**
 * The text with what is not run taken out: comments, the bodies of here-strings; a backtick with what it stands for,
 * and the quotes a word processor makes (PowerShell takes them for quotes) as plain ones.
 */
export function plainPwsh(text: string): string {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = /[\u2018-\u201b]/.test(text[i]!) ? "'" : /[\u201c-\u201e]/.test(text[i]!) ? '"' : text[i]!
    const next = text[i + 1] ?? ''
    if (quote === "'") { out += c; if (c === "'") quote = ''; continue }
    if (c === '`') {
      // (the end of a line inside a word or between two; any other character stands for itself, and never opens or ends a quote)
      if (next === '\r' || next === '\n') { out += ' '; i += next === '\r' && text[i + 2] === '\n' ? 2 : 1 } else { out += /["'{}();|&#$]/.test(next) ? '_' : next; i++ }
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
  return out
}

/** Past the string that begins here, `$( … )` in it with quotes of its own included. */
function stringEnd(src: string, at: number, depth = 0): number {
  for (let j = at + 1; j < src.length; j++) {
    if (src[j] === '"') { if (src[j + 1] !== '"') return j + 1; j++ }
    else if (src[j] === '$' && src[j + 1] === '(' && depth < DEEPEST) j = bracketEnd(src, j + 1, depth + 1) - 1
  }
  return src.length
}
/** Past the `)` that belongs to the `(` here. */
export function bracketEnd(src: string, at: number, depth = 0): number {
  let open = 0
  for (let j = at; j < src.length; j++) {
    const c = src[j]
    if (c === '"') j = stringEnd(src, j, depth + 1) - 1
    else if (c === "'") { const e = src.indexOf("'", j + 1); j = e < 0 ? src.length : e }
    else if (c === '(') open++
    else if (c === ')' && --open === 0) return j + 1
  }
  return src.length
}

const VARIABLE = /^(?:\[[^\]]*\])*\$(?:\{[^}]*\}|[\w:]+)$/
/** `[type]`, `[0]`, `[a-z]`: one thing, blanks and all. */
const SQUARE = /\[[^[\]\n]*(?:\[[^[\]\n]*\][^[\]\n]*)*\]/y

/** A script (see plainPwsh) as its pipelines. */
export function readPwsh(src: string): readonly Pipeline[] {
  let i = 0
  const word = (table: boolean): string => {
    const at = i
    while (i < src.length) {
      const c = src[i]!
      if (c === "'") { const e = src.indexOf("'", i + 1); i = e < 0 ? src.length : e + 1; continue }
      if (c === '"') { i = stringEnd(src, i); continue }
      if (c === '$' && src[i + 1] === '{') { const e = src.indexOf('}', i); i = e < 0 ? i + 2 : e + 1; continue }
      if (c === '[') { SQUARE.lastIndex = i; const m = SQUARE.exec(src); i += m === null ? 1 : m[0].length; continue }
      if (/[\s;|,(){}&]/.test(c)) break
      if ((c === '=' || (c === '+' && src[i + 1] === '=')) && i > at && i - at < 200) {
        const so = src.slice(at, i)
        if (VARIABLE.test(so) || (table && /^["']?[\w-]+["']?$/.test(so))) break
      }
      i++
    }
    return src.slice(at, i)
  }
  const script = (close: string, depth: number, table = false): Pipeline[] => {
    const out: Pipeline[] = []
    let line: Node[][] = [[]]
    const end = (): void => { const full = line.filter(s => s.length > 0).map(nodes => ({ nodes, src })); if (full.length > 0) out.push(full); line = [[]] }
    /** Whether a statement goes on after the end of a line. */
    const goesOn = (): boolean => {
      const now = line.at(-1)!, last = now.at(-1), first = now[0]
      if (last === undefined) return line.length > 1
      if (last.k === 'mark' || (last.k === 'word' && /^(\+|-(f|and|or|join|in))$/i.test(last.raw))) return true
      const ahead = src.slice(i, i + 200).trimStart()
      if (/^\|(?!\|)/.test(ahead)) return true
      return first?.k === 'word' && KEYWORD.test(first.raw) && (ahead.startsWith('{') || (last.k === 'block' && /^(else|elseif|catch|finally|until|while)\b/i.test(ahead)))
    }
    while (i < src.length) {
      const c = src[i]!, next = src[i + 1]
      if (c === close) { i++; end(); return out }
      if (c === '\n') { i++; if (!goesOn()) end(); continue }
      if (/\s/.test(c) || c === ')' || c === '}') { i++; continue }
      if (c === ';') { i++; end(); continue }
      if (c === '&') {
        // (before a command: run this; after one, in cmd: and then)
        const last = line.at(-1)!.at(-1)
        i += next === '&' ? 2 : 1
        if (next === '&' || (last !== undefined && last.k !== 'mark')) end()
        continue
      }
      if (c === '|') { if (next === '|') { i += 2; end() } else { i++; if (line.at(-1)!.length > 0) line.push([]) } continue }
      const now = line.at(-1)!, before = now.at(-1), at = i, tight = before !== undefined && before.k !== 'mark' && before.end === i
      const opens = c === '(' || c === '{' ? c : (c === '@' && (next === '(' || next === '{')) || (c === '$' && next === '(') ? c + next! : ''
      if (opens !== '') {
        i += opens.length
        if (depth >= DEEPEST) continue
        const body = script(opens.endsWith('(') ? ')' : '}', depth + 1, opens === '@{')
        now.push(opens === '{' ? { k: 'block', body, at, end: i, tight } : { k: 'group', open: opens, body, at, end: i, tight })
        continue
      }
      const mark = c === ',' ? ',' : c === '=' ? '=' : c === '+' && next === '=' ? '+=' : ''
      if (mark !== '') { i += mark.length; now.push({ k: 'mark', raw: mark, at, end: i, tight }); continue }
      now.push({ k: 'word', raw: word(table), at, end: i, tight })
    }
    end()
    return out
  }
  return script('', 0)
}
