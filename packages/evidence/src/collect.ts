/**
 * What a turn did that counts as evidence, read from the session's own events: which files were edited (how much, a few of the
 * changed lines), which commands ran and how they ended. No screen state involved, so it works the same under any face.
 */
import * as path from 'node:path'
import { callLabel, changedLines, createEvidenceLog, HARNESS_MARK, type EvidenceLog } from './evidence.ts'

/** The parts of a session event this file reads. */
export interface Ev { readonly type: string; readonly seq: number; readonly time?: number; readonly data?: unknown }

export const textOf = (content: unknown): string => Array.isArray(content)
  ? content.map(b => (b !== null && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('')
  : typeof content === 'string' ? content : ''

/** The events of the turn now ending: everything after the last thing the person said (the harness's own nudges are not the person). */
export function turnEvents(events: readonly Ev[]): readonly Ev[] {
  let from = 0
  events.forEach((e, i) => {
    if (e.type !== 'user/message') return
    const d = e.data as { content?: unknown; source?: { kind?: string } } | undefined
    if (d?.source?.kind === 'user' && !textOf(d.content).startsWith(HARNESS_MARK)) from = i + 1
  })
  return events.slice(from)
}

const SHELL = /^(bash|shell|exec|run_command)$/i
const lines = (text: string | null): string[] => (text === null || text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n'))

/** A command that ran but exited non-zero did not pass, even though the tool itself worked. */
const exitedBadly = (output: string): boolean => { const m = /\[exit code: (-?\d+)\]\s*$/.exec(output); return m !== null && m[1] !== '0' }

/** The evidence log of these events (one turn's). `ignore` drops edits that are not the work (the application's own files, the model's notes). */
export function logFromEvents(events: readonly Ev[], ignore: (file: string) => boolean = () => false): EvidenceLog {
  const log = createEvidenceLog()
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>()
  for (const e of events) {
    const d = e.data as Record<string, any> | undefined
    if (d === undefined) continue
    if (e.type === 'tool/call') {
      let args: Record<string, unknown> = {}
      try { args = JSON.parse(String(d.arguments)) as Record<string, unknown> } catch { /* unreadable arguments */ }
      calls.set(String(d.callId), { name: String(d.name), args })
      continue
    }
    if (e.type !== 'tool/result') continue
    const call = calls.get(String(d.message?.toolCallId))
    if (call === undefined) continue
    const at = e.time ?? Date.now()
    const failed = d.message?.isError === true
    if (SHELL.test(call.name)) {
      log.noteRun({ command: callLabel('bash', call.args), ok: !failed && !exitedBadly(textOf(d.message?.content)), at })
      continue
    }
    if (failed) continue
    // a picture the model looked at: evidence of what the change looks like
    if (call.name === 'read_image') { const file = String(call.args.file_path ?? ''); if (file !== '') log.noteImage(file, at); continue }
    const meta = d.meta as { operation?: string; path?: string; diffs?: Array<{ path?: string; oldText: string | null; newText: string }> } | undefined
    if (meta === undefined) continue
    const file = String(meta.path ?? call.args.file_path ?? call.args.path ?? '')
    const hunks = Array.isArray(meta.diffs) ? meta.diffs.filter(h => h !== null && typeof h === 'object' && typeof h.newText === 'string') : []
    if (file !== '' && ignore(file)) continue
    if (meta.operation === 'create' && hunks.length === 0 && typeof call.args.content === 'string' && file !== '') {
      const added = lines(call.args.content)
      log.noteEdit(file, added.length, at, changedLines(added.map(content => ({ type: 'add', content }))))
    }
    for (const h of hunks) {
      const old = lines(h.oldText)
      const now = lines(h.newText)
      let head = 0
      while (head < old.length && head < now.length && old[head] === now[head]) head++
      let tail = 0
      while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++
      const removed = old.slice(head, old.length - tail)
      const added = now.slice(head, now.length - tail)
      if (h.path !== undefined && ignore(h.path)) continue
      log.noteEdit(h.path ?? file, removed.length + added.length, at, changedLines([...removed.map(content => ({ type: 'remove', content })), ...added.map(content => ({ type: 'add', content }))]))
    }
  }
  return log
}

/**
 * Files under these directories are the application's own (its home, the project's memory notes), not the work; relative paths resolve
 * against `cwd`. A directory that holds the project itself is not left out: then those files are the work. `dotDir` (the home's own name,
 * such as `.agent-kit`) also leaves out a directory of that name anywhere, the project's own settings included.
 */
export function underAny(dirs: readonly string[], cwd: string, dotDir?: string): (file: string) => boolean {
  const inside = (abs: string, root: string): boolean => abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  const work = path.resolve(cwd)
  const roots = dirs.filter(d => d !== '').map(d => path.resolve(d)).filter(r => !inside(work, r))
  const named = dotDir !== undefined && dotDir.startsWith('.') ? `${path.sep}${dotDir}${path.sep}` : undefined
  return file => { const abs = path.resolve(work, file); return roots.some(r => inside(abs, r)) || (named !== undefined && abs.includes(named)) }
}
