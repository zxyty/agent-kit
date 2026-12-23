/**
 * `ctx.fs` on another machine. Guards, locks and atomic writes happen over there, in one request each. A few folders
 * of this computer (`local`) stay reachable by their own paths: what belongs to the person rather than the project.
 */
import { posix, relative, resolve, isAbsolute, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  FileSystem, FsError, FsTargetKey, FsVersion, fsErrorFromErrno, type FsDeleteOutcome, type FsDirEntry, type FsEditOutcome, type FsEditRequest, type FsInfo,
  type FsMoveOutcome, type FsPathInfo, type FsTarget, type FsWriteBytesOutcome, type FsWriteIntent, type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { MachineError, RemoteError, type Answer, type Machine } from './machine.ts'
import { fromHost } from './paths.ts'

/** A file is compared with what it was only below this size (as for local files). */
const BASIS = 10 * 1024 * 1024

const lf = (text: string): string => text.replaceAll('\r\n', '\n')
/** The line endings a file mostly has, put back when it is written. */
const restore = (text: string, raw: string): string => {
  const sample = raw.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1, bare = sample.split('\n').length - 1 - crlf
  return crlf > bare ? lf(text).replaceAll('\n', '\r\n') : text
}
const decode = (bytes: Uint8Array, verb: string, shown: string): string => {
  if (bytes.includes(0)) throw new FsError(`cannot ${verb} "${shown}": binary file`, 'FS_NOT_TEXT')
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new FsError(`cannot ${verb} "${shown}": invalid UTF-8 text`, 'FS_NOT_TEXT') }
}
/** What a write replaced, as text to compare with; null when it was not sent or is not text. */
const before = (a: Answer): string | null => {
  if (a.head.before !== true) return null
  try { return lf(decode(a.body, 'read', '')) } catch { return null }
}
const stopped = (signal: AbortSignal | undefined): boolean => signal?.aborted === true
const inside = (root: string, path: string): boolean => { const r = relative(root, path); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)) }

interface Info { version: string; type: 'file' | 'directory' | 'symlink' | 'other'; size: number; mode: number }
const infoOf = (i: Info): FsInfo => ({ version: FsVersion(i.version), type: i.type === 'symlink' ? 'other' : i.type, size: i.size })

/** What only looks, and is small enough to be asked for again unasked. */
const GLANCED = new Set(['resolve', 'stat', 'list', 'read'])
/** A file up to this size is kept as last read, so that only its version has to be asked for. */
const KEPT = 64 * 1024
type Look = { op: string } & Record<string, unknown>
/** `answer` was asked for `at`, when `machine.changes` stood at `changes`; `last` is the file as last read. */
interface Place { readonly request: Look; last?: Answer; answer?: Promise<Answer>; at?: number; changes?: number }

/** An answer others may be waiting for too: `signal` ends this wait, not the asking. */
function within<T>(answer: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return answer
  return new Promise((resolve, reject) => {
    const stop = (): void => { reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')) }
    if (signal.aborted) { stop(); return }
    signal.addEventListener('abort', stop, { once: true })
    answer.then(resolve, reject).finally(() => { signal.removeEventListener('abort', stop) })
  })
}

export class RemoteFileSystem extends FileSystem {
  private readonly places = new Map<string, Place>()
  private readonly first = new Set<string>()
  /** What resolving a path already told about it: answers the first `stat` right after, unless something was changed or run since. */
  private readonly seen = new WeakMap<FsTarget, { at: number; asked: number; info: Info | null }>()

  /**
   * @param cwd - where relative paths start when the caller names no folder.
   * @param local - the file system of this computer, for the folders in `roots`.
   */
  constructor(ctx: Context, private readonly machine: Machine, private readonly cwd: string, private readonly local?: { readonly fs: FileSystem; readonly roots: readonly string[] }) {
    super(ctx)
  }

  /** This computer's file system when the path is in one of its own folders. */
  private here(path: string): FileSystem | undefined {
    return isAbsolute(path) && this.local?.roots.some(root => inside(root, resolve(path))) === true ? this.local.fs : undefined
  }

  private async ask(verb: string, shown: string, request: { op: string } & Record<string, unknown>, signal?: AbortSignal, body?: Uint8Array, piece?: (b: Buffer) => void): Promise<Answer> {
    if (stopped(signal)) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
    let answer: Answer
    try {
      const glanced = piece === undefined ? await this.glance(request, signal) : undefined
      // (a file too long to be glanced at, though nobody limited it: read as asked)
      answer = glanced !== undefined && glanced.head.refused !== 'too-large' ? glanced : await this.machine.ask(request, body, { signal, ...piece === undefined ? {} : { piece } })
    } catch (error) {
      if (stopped(signal)) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
      if (error instanceof RemoteError) throw fsErrorFromErrno(verb, shown, Object.assign(new Error(error.message), { code: error.code }))
      if (error instanceof MachineError) throw new FsError(`cannot ${verb} "${shown}": ${error.message}`, 'FS_IO_ERROR', { cause: error })
      throw error
    }
    switch (answer.head.refused) {
      case undefined: return answer
      case 'not-file': throw new FsError(`cannot ${verb} "${shown}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      case 'too-large': throw new FsError(`cannot ${verb} "${shown}": file is too large`, 'FS_TOO_LARGE')
      case 'exists': throw new FsError(`cannot overwrite existing "${shown}" without reading it first`, 'FS_NOT_OBSERVED')
      case 'gone': throw new FsError(`cannot ${verb} "${shown}": file no longer exists`, 'FS_STALE_VERSION')
      default: throw new FsError(`cannot ${verb} "${shown}": file changed since it was read`, 'FS_STALE_VERSION')
    }
  }

  /**
   * Every look is a trip to the machine, and most come one after the other: the skill folders and instruction files
   * before every turn, a path and then what is in it. So an answer holds for a moment, as long as nothing was changed
   * or run there since; and when a place known from before is looked at anew, all of them are, at once. A file that is
   * still the one read before is not sent again.
   */
  private glance(request: Look, signal: AbortSignal | undefined): Promise<Answer> | undefined {
    if (!GLANCED.has(request.op) || request.offset !== undefined || request.max !== undefined || inside(this.machine.facts.tmp, String(request.path))) return undefined
    const key = JSON.stringify(request)
    const known = this.places.get(key)
    if (this.first.size < 40) this.first.add(key)
    if (known === undefined) {
      this.places.set(key, { request })
      const answer = this.look(key)
      if (request.op === 'resolve') this.lookNear(request)
      this.forget()
      return within(answer, signal)
    }
    // the ones used last are the ones kept
    this.places.delete(key)
    this.places.set(key, known)
    if (!this.fresh(known)) for (const [k, place] of this.places) if (!this.fresh(place)) void this.look(k)
    return within(known.answer!, signal)
  }

  private fresh(place: Place): boolean { return place.answer !== undefined && place.changes === this.machine.changes && Date.now() - place.at! < 1500 }
  private forget(): void { for (const k of this.places.keys()) { if (this.places.size <= 120) return; this.places.delete(k) } }

  /** What will likely be asked right after a path: what is in it, and the names that went together with it elsewhere. */
  private lookNear(request: Look): void {
    const path = request.path as string, cwd = request.cwd as string
    const add = (next: Look): void => {
      const key = JSON.stringify(next)
      if (this.places.has(key)) return
      this.places.set(key, { request: next })
      void this.look(key)
    }
    if (path.startsWith('~')) return
    const whole = posix.resolve(cwd, path)
    add({ op: 'read', path: whole })
    const name = posix.basename(path), at = posix.dirname(whole)
    const resolved = [...this.places.values()].map(p => p.request).filter(q => q.op === 'resolve' && !(q.path as string).startsWith('~'))
    const twin = resolved.find(q => posix.basename(q.path as string) === name && posix.dirname(posix.resolve(q.cwd as string, q.path as string)) !== at)
    if (twin === undefined || !posix.isAbsolute(path)) return
    const there = posix.dirname(posix.resolve(twin.cwd as string, twin.path as string))
    const names = new Set(resolved.map(q => posix.resolve(q.cwd as string, q.path as string)).filter(f => posix.dirname(f) === there).map(f => posix.basename(f)))
    for (const n of [...names].slice(0, 8)) add({ ...request, path: posix.join(at, n) })
  }

  /** Ask for a place. Of a file never more than `KEPT`, whoever asks: a longer one is refused (`too-large`), and forgotten. */
  private look(key: string): Promise<Answer> {
    const place = this.places.get(key)!, { last, request } = place
    const version = request.op === 'read' ? (last?.head.info as Info | undefined)?.version : undefined
    const answer = this.machine.ask({ ...request, ...version === undefined ? {} : { unless: version }, ...request.op === 'read' ? { max: KEPT } : {} }).then((a) => {
      if (a.head.same === true) return last!
      if (a.head.refused === undefined) { if (request.op === 'read') place.last = a } else if (this.places.get(key) === place) this.places.delete(key)
      return a
    })
    answer.catch(() => {})
    place.answer = answer
    place.at = Date.now()
    place.changes = this.machine.changes
    return answer
  }

  /** The real path of a file or folder that is there; undefined when nothing is. For the change summaries. */
  async realPath(path: string): Promise<string | undefined> {
    const whole = fromHost(path)
    // asked a moment ago, in whatever words
    for (const place of this.places.values()) {
      if (place.request.op !== 'resolve' || !this.fresh(place) || posix.resolve(place.request.cwd as string ?? '/', place.request.path as string) !== whole) continue
      const a = await place.answer!.catch(() => undefined)
      if (a !== undefined) return a.head.info === null ? undefined : a.head.key as string
    }
    const request = { op: 'resolve', path: whole, cwd: '/' }
    const { head } = await (this.glance(request, undefined) ?? this.machine.ask(request))
    return head.info === null ? undefined : head.key as string
  }

  /** At most `limit` bytes of a file: as it was just read, or read now. */
  async peek(path: string, limit: number): Promise<Answer> {
    const place = this.places.get(JSON.stringify({ op: 'read', path }))
    const a = place === undefined ? undefined : await this.glance(place.request, undefined)
    if (a !== undefined && a.head.refused !== 'too-large') return a.body.length > limit ? { ...a, body: a.body.subarray(0, limit) } : a
    return this.machine.ask({ op: 'read', path, length: limit })
  }

  /** The places looked at first, to be handed to `expect` the next time this folder is worked in. */
  lookedAt(): string[] { return [...this.first] }

  /** Places that will be looked at: asked for now, all at once. */
  expect(keys: readonly string[]): void {
    for (const key of keys.slice(0, 40)) {
      try {
        const request = JSON.parse(key) as Look
        if (GLANCED.has(request.op) && typeof request.path === 'string') { this.places.set(key, { request }); void this.look(key) }
      } catch { /* not one of ours */ }
    }
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (path.trim() === '') throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const cwd = opts?.cwd ?? this.cwd
    const own = this.here(path) ?? (isAbsolute(path) || path.startsWith('~') ? undefined : this.here(cwd))
    if (own !== undefined) return own.resolve(path, opts)
    const { head } = await this.ask('resolve', path, { op: 'resolve', path: fromHost(path), cwd: fromHost(cwd) }, opts?.signal)
    const target = { displayPath: head.display as string, targetKey: FsTargetKey(head.key as string) }
    this.seen.set(target, { at: Date.now(), asked: this.machine.changes, info: head.info as Info | null })
    return target
  }

  override processPath(target: FsTarget): string { return target.targetKey }
  override fileUrl(target: FsTarget): string { return this.here(target.targetKey)?.fileUrl(target) ?? `file://${target.targetKey.split('/').map(encodeURIComponent).join('/')}` }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const a = this.here(parent.targetKey), b = this.here(child.targetKey)
    if (a !== b) return false
    if (a !== undefined) return a.contains(parent, child)
    const path = posix.relative(parent.targetKey, child.targetKey)
    return path !== '..' && !path.startsWith('../')
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.stat(target, signal)
    const seen = this.seen.get(target)
    this.seen.delete(target)
    if (seen !== undefined && Date.now() - seen.at < 1000 && seen.asked === this.machine.changes) return seen.info === null ? undefined : infoOf(seen.info)
    const { head } = await this.ask('stat', target.displayPath, { op: 'stat', path: target.targetKey }, signal)
    return head.info === null ? undefined : infoOf(head.info as Info)
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    if (path.trim() === '') throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const own = this.here(path)
    if (own !== undefined) return own.lstat(path, opts, signal)
    const { head } = await this.ask('stat', path, { op: 'lstat', path: fromHost(path), cwd: fromHost(opts?.cwd ?? this.cwd) }, signal)
    const info = head.info as Info | null
    return info === null ? undefined : { ...infoOf(info), type: info.type }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.readText(target, signal)
    return decode((await this.ask('read', target.displayPath, { op: 'read', path: target.targetKey }, signal)).body, 'read', target.displayPath)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.streamText(target, signal)
    return this.pieces(target, signal)
  }

  private async *pieces(target: FsTarget, signal?: AbortSignal): AsyncIterable<string> {
    const queue: Buffer[] = []
    let wake = (): void => {}
    let over = false, failure: unknown
    // the reader may stop early (a window at the start of a long file): what still comes is then let go
    const left = new AbortController()
    void this.ask('read', target.displayPath, { op: 'read', path: target.targetKey }, signal === undefined ? left.signal : AbortSignal.any([signal, left.signal]), undefined, b => { queue.push(b); wake() })
      .catch((error: unknown) => { failure = error }).finally(() => { over = true; wake() })
    const text = new TextDecoder('utf-8', { fatal: true })
    const said = (b?: Buffer): string => {
      if (b?.includes(0) === true) throw new FsError(`cannot read "${target.displayPath}": binary file`, 'FS_NOT_TEXT')
      try { return b === undefined ? text.decode() : text.decode(b, { stream: true }) } catch { throw new FsError(`cannot read "${target.displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT') }
    }
    try {
      for (;;) {
        const b = queue.shift()
        if (b !== undefined) { const s = said(b); if (s !== '') yield s; continue }
        if (over) break
        await new Promise<void>(r => { wake = r })
      }
      if (failure !== undefined) throw failure
      const rest = said()
      if (rest !== '') yield rest
    } finally { left.abort() }
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.readBytes(target, signal, maxBytes)
    return (await this.ask('read', target.displayPath, { op: 'read', path: target.targetKey, max: maxBytes }, signal)).body
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.readByteRange(target, range, signal)
    return (await this.ask('read', target.displayPath, { op: 'read', path: target.targetKey, ...range }, signal)).body
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.listDir(target, signal)
    const { body } = await this.ask('list', target.displayPath, { op: 'list', path: target.targetKey }, signal)
      .catch((error: unknown) => { throw error instanceof FsError && error.cause instanceof Error && (error.cause as { code?: string }).code === 'ENOTDIR' ? new FsError(`cannot list "${target.displayPath}": not a directory`, 'FS_NOT_DIRECTORY') : error })
    return (JSON.parse(body.toString('utf8')) as [string, string, Info | null][]).sort(([a], [b]) => a.localeCompare(b)).map(([name, key, info]) => ({
      name, type: info === null || info.type === 'symlink' ? 'other' : info.type,
      target: { displayPath: posix.join(target.displayPath, name), targetKey: FsTargetKey(key) },
      ...info === null ? {} : { version: FsVersion(info.version) }, ...info?.type === 'file' ? { size: info.size } : {},
    }))
  }

  /** Once it is on its way a write is not called off: whether it happened would not be known. */
  private async put(target: FsTarget, data: Uint8Array, expect: object | undefined, signal: AbortSignal | undefined, basis: number, mode?: number): Promise<Answer> {
    if (stopped(signal)) throw new FsError('write aborted', 'FS_ABORTED')
    return this.ask('write', target.displayPath, { op: 'write', path: target.targetKey, ...expect === undefined ? {} : { expect }, basis, ...mode === undefined ? {} : { mode } }, undefined, data)
  }

  override async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteOutcome> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.writeText(target, content, expected, signal)
    const data = Buffer.from(content, 'utf8')
    const a = await this.put(target, data, expected, signal, data.length < BASIS ? BASIS : 0)
    return { operation: a.head.created === true ? 'create' : 'update', version: FsVersion(a.head.info.version as string), before: before(a), after: lf(content) }
  }

  override async writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteBytesOutcome> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.writeBytes(target, data, expected, signal)
    const a = await this.put(target, data, expected, signal, 0)
    return { operation: a.head.created === true ? 'create' : 'update', version: FsVersion(a.head.info.version as string) }
  }

  /**
   * A long file brought there in pieces, a few on their way at a time, so that it is never whole in memory and other
   * requests get between them.
   * @returns where it landed first; `place` gives it its name, `drop` throws it away.
   */
  async bring(folder: FsTarget, size: number, read: (offset: number, length: number) => Promise<Uint8Array>): Promise<{ place(target: FsTarget): Promise<void>; drop(): Promise<void> }> {
    const PIECE = 256 * 1024
    const send = async (offset: number, path?: string): Promise<string> =>
      (await this.ask('write', folder.displayPath, { op: 'tmppart', folder: folder.targetKey, offset, ...path === undefined ? {} : { path } }, undefined, await read(offset, Math.min(PIECE, size - offset)))).head.path as string
    const path = await send(0)
    const drop = async (): Promise<void> => { await this.ask('delete', path, { op: 'tmpdrop', path }) }
    let next = PIECE
    const lane = async (): Promise<void> => { while (next < size) { const at = next; next += PIECE; await send(at, path) } }
    const ends = await Promise.allSettled([lane(), lane(), lane(), lane()])
    const failed = ends.find(e => e.status === 'rejected')
    if (failed !== undefined) { await drop().catch(() => {}); throw failed.reason }
    return { drop, place: async (target) => { await this.ask('write', target.displayPath, { op: 'place', from: path, path: target.targetKey }) } }
  }

  /** The text as it is, checked against what the caller last saw. */
  private async current(target: FsTarget, verb: string, expected: { version: FsVersion } | undefined, signal?: AbortSignal): Promise<{ raw: string; text: string; info: Info }> {
    const stale = (): FsError => new FsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    const a = await this.ask(verb, target.displayPath, { op: 'read', path: target.targetKey }, signal).catch((error: unknown) => { throw error instanceof FsError && error.code === 'FS_NOT_FOUND' ? stale() : error })
    const info = a.head.info as Info
    if (expected !== undefined && info.version !== expected.version) throw stale()
    const raw = decode(a.body, verb, target.displayPath)
    return { raw, text: lf(raw), info }
  }

  private async change(target: FsTarget, verb: string, expected: { version: FsVersion } | undefined, signal: AbortSignal | undefined, make: (text: string) => string): Promise<FsEditOutcome> {
    for (let tried = 0; ; tried++) {
      const was = await this.current(target, verb, expected, signal)
      const after = make(was.text)
      try {
        const a = await this.put(target, Buffer.from(restore(after, was.raw), 'utf8'), { kind: 'replaceIfVersion', version: was.info.version }, signal, 0)
        return { version: FsVersion(a.head.info.version as string), before: was.text, after }
      } catch (error) {
        // changed between the reading and the writing: where nothing was expected, the newer text is edited instead
        if (expected !== undefined || tried >= 3 || !(error instanceof FsError) || error.code !== 'FS_STALE_VERSION') throw error
      }
    }
  }

  override async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.editText(target, edit, expected, signal)
    return this.change(target, 'edit', expected, signal, (text) => {
      const old = lf(edit.oldString)
      if (old === '') throw new FsError('old_string must be a non-empty string', 'FS_EDIT_NOT_FOUND')
      const parts = text.split(old)
      if (parts.length === 1) throw new FsError(`old_string was not found in "${target.displayPath}"`, 'FS_EDIT_NOT_FOUND')
      if (!edit.replaceAll && parts.length > 2) throw new FsError(`old_string matched ${parts.length - 1} times in "${target.displayPath}"; provide a more specific old_string or set replace_all to true`, 'FS_AMBIGUOUS_EDIT')
      return parts.join(lf(edit.newString))
    })
  }

  private patched(target: FsTarget, text: string, hunks: readonly PatchHunk[]): string {
    const r = applyHunks(text, hunks)
    if (!r.ok) throw new FsError(`cannot patch "${target.displayPath}": hunk at patch line ${r.failure.hunkLineNumber} (${r.failure.stage}) does not match`, 'FS_PATCH_MISMATCH')
    return r.after
  }

  override async patchText(target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.patchText(target, hunks, expected, signal)
    return this.change(target, 'patch', expected, signal, text => this.patched(target, text, hunks))
  }

  override async deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsDeleteOutcome> {
    const own = this.here(target.targetKey)
    if (own !== undefined) return own.deleteFile(target, expected, signal)
    if (stopped(signal)) throw new FsError('delete aborted', 'FS_ABORTED')
    return { before: before(await this.ask('delete', target.displayPath, { op: 'delete', path: target.targetKey, basis: BASIS, ...expected === undefined ? {} : { expect: { kind: 'replaceIfVersion', ...expected } } })) }
  }

  override async moveFile(source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal): Promise<FsMoveOutcome> {
    if (source.targetKey === destination.targetKey) throw new FsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET')
    const own = this.here(source.targetKey)
    if (own !== this.here(destination.targetKey)) throw new FsError(`cannot move "${source.displayPath}" to another machine`, 'FS_IO_ERROR')
    if (own !== undefined) return own.moveFile(source, destination, options, signal)
    const was = await this.current(source, 'move', options.expectedSource, signal)
    const after = options.hunks === undefined ? was.text : this.patched(source, was.text, options.hunks)
    const data = Buffer.from(restore(after, was.raw), 'utf8')
    const a = await this.put(destination, data, options.expectedDestination, signal, data.length < BASIS ? BASIS : 0, was.info.mode)
    const outcome: FsWriteOutcome = { operation: a.head.created === true ? 'create' : 'update', version: FsVersion(a.head.info.version as string), before: before(a), after }
    const sourceBefore = Buffer.byteLength(was.text) < BASIS ? was.text : null
    try { await this.ask('delete', source.displayPath, { op: 'delete', path: source.targetKey, expect: { kind: 'replaceIfVersion', version: was.info.version } }) } catch (error) {
      if (!(error instanceof FsError)) throw error
      return { sourceBefore, destination: outcome, sourceDeleted: false, sourceFailure: { code: error.code, message: error.message } }
    }
    return { sourceBefore, destination: outcome, sourceDeleted: true }
  }
}
