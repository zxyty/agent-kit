/**
 * Who says what KIND of change a turn made, and which of its commands were checks. A small request to the model in use
 * (no lists of file extensions or command names): it reads a description of the change, or the commands, and answers in JSON.
 * Every failure is "no verdict": the gate then says nothing and requires nothing — a judge that cannot answer never blocks a turn.
 */
import * as path from 'node:path'
import { DEFAULT_REQUIRES, type ChangeKind, type EvidenceId } from './evidence.ts'

export interface ChangedFile { file: string; lines: number; /** some of the changed lines: `- old` / `+ new` */ sample?: readonly string[] }
export interface EvidenceJudge {
  ready(): boolean
  /** The kinds this change is; null = no verdict (nothing is required). */
  kinds(files: readonly ChangedFile[], signal?: AbortSignal): Promise<ChangeKind[] | null>
  /** Which of these commands run checks; null = no verdict. */
  checks(commands: readonly string[], signal?: AbortSignal): Promise<Set<string> | null>
  requires(): Record<ChangeKind, readonly EvidenceId[]>
}

/** One short request to a model: the prompt in, its words out; null when it could not answer. */
export type Ask = (system: string, prompt: string, signal?: AbortSignal) => Promise<string | null>

const MAX_FILES = 40
const SAMPLE_LINES = 6
const one = (s: string, n: number): string => {
  // eslint-disable-next-line no-control-regex
  const x = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  return x.length > n ? `${x.slice(0, n - 1)}…` : x
}

/** The change as the model reads it: one line per file, the biggest first. */
export function describeChange(files: readonly ChangedFile[], workDir?: string): string {
  const rel = (f: string): string => (workDir !== undefined && path.isAbsolute(f) ? path.relative(workDir, f) || f : f)
  const sorted = [...files].sort((a, b) => b.lines - a.lines)
  const lines = sorted.slice(0, MAX_FILES).flatMap(f => [`- ${one(rel(f.file), 160)} (${f.lines} lines)`, ...(f.sample ?? []).slice(0, SAMPLE_LINES).map(l => `    ${one(l, 140)}`)])
  if (sorted.length > MAX_FILES) lines.push(`- … and ${sorted.length - MAX_FILES} more files`)
  return lines.join('\n')
}

/** The first JSON object or array in a model's words, or undefined. */
export function jsonIn(text: string): unknown {
  const start = text.search(/[[{]/)
  if (start < 0) return undefined
  for (let end = text.length; end > start; end--) {
    const c = text[end - 1]
    if (c !== '}' && c !== ']') continue
    try { return JSON.parse(text.slice(start, end)) } catch { /* a shorter cut */ }
  }
  return undefined
}

const KINDS_SYSTEM = 'You judge one change to a software project. Answer with a single JSON object and nothing else.'
const CHECKS_SYSTEM = 'You judge shell commands run in a software project. Answer with a single JSON array and nothing else.'

export function makeEvidenceJudge(deps: { ask: Ask; workDir?: string }): EvidenceJudge {
  return {
    ready: () => true,
    requires: () => ({ ui: DEFAULT_REQUIRES.ui, behavior: DEFAULT_REQUIRES.behavior }),
    async kinds(files, signal) {
      if (files.length === 0) return null
      try {
        const reply = await deps.ask(KINDS_SYSTEM, [
          'An AI coding assistant has just finished a task. The files it changed, with the lines added and removed:',
          describeChange(files, deps.workDir),
          '',
          'Answer {"ui": <true|false>, "behavior": <true|false>} where',
          '"ui": the changes alter what a person using the software sees — a page, a window, a terminal interface, a layout, colours, wording shown to them;',
          '"behavior": the changes alter how the program behaves — its logic, data handling, requests, commands, configuration — rather than only comments, documentation or formatting.',
        ].join('\n'), signal)
        const got = reply === null ? undefined : jsonIn(reply) as { ui?: unknown; behavior?: unknown } | undefined
        if (got === undefined || typeof got !== 'object' || got === null) return null
        return [...got.ui === true ? ['ui' as const] : [], ...got.behavior === true ? ['behavior' as const] : []]
      } catch { return null }
    },
    async checks(commands, signal) {
      const list = [...new Set(commands)]
      if (list.length === 0) return new Set()
      try {
        const reply = await deps.ask(CHECKS_SYSTEM, [
          'An AI coding assistant ran these shell commands or tool calls in a software project:',
          ...list.map((c, i) => `${i + 1}. ${one(c, 300)}`),
          '',
          'Answer with the numbers of those that check that the code is correct: the project\'s tests, a type check, a linter, a build, or running the changed code itself to see that it works (for example a one-line script that calls the new function and prints the result). Listing files, reading files or searching do not check anything. For example [1,3]; [] if none.',
        ].join('\n'), signal)
        const got = reply === null ? undefined : jsonIn(reply)
        if (!Array.isArray(got)) return null
        return new Set(got.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= list.length).map(n => list[n - 1] as string))
      } catch { return null }
    },
  }
}
