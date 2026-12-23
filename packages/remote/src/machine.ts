/**
 * One other machine, reached through a program that opens a shell there (`ssh host sh`, `wsl.exe --exec sh`): a single
 * long-lived connection carrying every file operation and process, many at a time. What runs on the far side is
 * `helper.py`, sent over the connection and kept in memory: nothing is installed there but a temporary folder for
 * outputs too long to show, removed when the conversation ends.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'

/** How to reach a machine. */
export interface MachineOptions {
  /** What the person calls it (`web-1`, `WSL · Ubuntu`). */
  readonly name: string
  /** Program and arguments that open `sh` on it, reading commands from stdin. */
  readonly file: string
  readonly args: readonly string[]
  /** Environment of that program (SSH_ASKPASS and the like); this process's own when omitted. */
  readonly env?: NodeJS.ProcessEnv
  /** The folder there that work happens in; `~` when omitted. */
  readonly cwd?: string
}

/** What the machine says about itself. */
export interface MachineFacts {
  readonly pid: number
  readonly home: string
  readonly user: string
  readonly host: string
  readonly kernel: string
  readonly arch: string
  /** The distribution, as it names itself; empty when it does not. */
  readonly system: string
  readonly tmp: string
  /** Where these programs are there, or null. */
  readonly rg: string | null
  readonly git: string | null
  readonly bash: string | null
}

export type MachineState = 'connecting' | 'connected' | 'lost'

export type MachineErrorCode = 'MACHINE_UNREACHABLE' | 'MACHINE_UNSUPPORTED' | 'MACHINE_LOST' | 'MACHINE_CLOSED'

/** The connection itself failed (as against an operation on the machine). */
export class MachineError extends Error {
  override readonly name = 'MachineError'
  constructor(message: string, readonly code: MachineErrorCode) { super(message) }
}

/** An operation the machine refused, with the system's own error code (`ENOENT`, `EACCES`, …). */
export class RemoteError extends Error {
  override readonly name = 'RemoteError'
  constructor(message: string, readonly code: string) { super(message) }
}

export interface Answer { readonly head: Record<string, any>; readonly body: Buffer }

/** What one process says, in the order it happened. */
export interface ProcessEvents {
  started?(pid: number): void
  data(of: 'out' | 'err', chunk: Buffer): void
  end(of: 'out' | 'err'): void
  spill(of: 'out' | 'err', path: string | undefined): void
  exit(code: number | null, signal: string | null): void
  gone(): void
  failed(error: Error): void
}

interface Waiting { readonly pieces: Buffer[]; piece: ((b: Buffer) => void) | undefined; resolve(a: Answer): void; reject(e: Error): void; readonly again: boolean }

let source: string | undefined
const helper = (): string => source ??= readFileSync(new URL('./helper.py', import.meta.url), 'utf8')

/**
 * The shell's side of starting the helper. One line, no quotes of the outer kind inside: any POSIX sh takes it.
 * Exactly the helper's bytes are read: what follows them on the way is already the first request.
 */
const starter = (mark: string, size: number, client: string): string =>
  // (file names are UTF-8 to an older Python only where the locale says so; the helper puts it back for what it runs)
  `l=; case "\${LC_ALL:-\${LC_CTYPE:-$LANG}}" in *[Uu][Tt][Ff]*) ;; *) l=C.UTF-8; case "$(locale -a 2>/dev/null)" in *C.[Uu]*) ;; *en_US.[Uu]*) l=en_US.UTF-8;; esac;; esac; for p in python3 /usr/libexec/platform-python python; do if command -v "$p" >/dev/null 2>&1 && "$p" -c 'import sys;sys.exit(sys.version_info<(3,6))' 2>/dev/null; then `
  + `[ -z "$l" ] || export AGENT_LC_ALL="$LC_ALL" LC_ALL="$l"; exec "$p" -I -u -c 'import sys,os,functools;sys.stdout.write("\\n${mark} ready\\n");sys.stdout.flush();exec(compile(functools.reduce(lambda b,_:b+os.read(0,${size}-len(b)) if len(b)<${size} else b,range(${size}),b""),"helper","exec"))' ${client}; fi; done; `
  + `printf '\\n${mark} none\\n'; exit 9\n`

/** Requests that only look, so asking again after a lost connection changes nothing. */
const LOOKS = new Set(['resolve', 'stat', 'lstat', 'list', 'real', 'which', 'read'])

/** `state` (MachineState, and for `lost` what the connecting program said, if anything) whenever the connection comes or goes. */
export class Machine extends EventEmitter<{ state: [MachineState, string | undefined] }> {
  readonly name: string
  private readonly client = randomBytes(9).toString('hex')
  private child: ChildProcess | undefined
  private opening: Promise<MachineFacts> | undefined
  private known: MachineFacts | undefined
  private seq = 0
  /** Told to what it starts (AGENT_MACHINE_TRY), so that who answers its questions knows one connection from the next. */
  private tries = 0
  private readonly waiting = new Map<number, Waiting>()
  private readonly processes = new Map<number, ProcessEvents>()
  private closed = false
  /** Counts what was asked for that may have changed something there. */
  changes = 0
  private ping: ReturnType<typeof setInterval> | undefined

  constructor(readonly options: MachineOptions) {
    super()
    this.name = options.name
  }

  /** What it said when first connected. */
  get facts(): MachineFacts {
    if (this.known === undefined) throw new MachineError(`${this.name} has not been connected yet`, 'MACHINE_UNREACHABLE')
    return this.known
  }

  get connected(): boolean { return this.child !== undefined && this.opening !== undefined && this.known !== undefined }

  /** Connect, or wait for the connection that is being made. */
  connect(): Promise<MachineFacts> {
    if (this.closed) return Promise.reject(new MachineError(`the connection to ${this.name} was closed`, 'MACHINE_CLOSED'))
    this.opening ??= this.open().catch((error: unknown) => { this.opening = undefined; throw error })
    return this.opening
  }

  private async open(): Promise<MachineFacts> {
    this.emit('state', 'connecting', undefined)
    const child = spawn(this.options.file, [...this.options.args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...this.options.env ?? process.env, AGENT_MACHINE_TRY: `${this.client}-${++this.tries}` } })
    this.child = child
    let said = ''
    child.stderr!.on('data', (d: Buffer) => { said = (said + d.toString('utf8')).slice(-4000) })
    child.stdin!.on('error', () => {})
    const mark = `@${randomBytes(8).toString('hex')}@`
    const code = Buffer.from(helper(), 'utf8')
    try {
      await new Promise<void>((resolve, reject) => {
        let got = Buffer.alloc(0)
        const failed = (why: string, kind: MachineErrorCode = 'MACHINE_UNREACHABLE'): void => { reject(new MachineError(why, kind)) }
        const last = (): string => said.trim().split(/\r?\n/).filter(l => l.trim() !== '' && !/^\*\* /.test(l)).slice(-3).join('\n')
        child.once('error', e => { failed(e.message) })
        // its output has all come by "close": what it said last is why
        child.once('close', c => { failed(last() || `the connection program ended (${c ?? 'killed'})`) })
        const onData = (d: Buffer): void => {
          got = Buffer.concat([got, d])
          const at = got.indexOf(`\n${mark} `)
          const end = at < 0 ? -1 : got.indexOf(10, at + 1)
          if (end < 0) { if (got.length > 1 << 20) got = got.subarray(-1024); return }
          child.stdout!.off('data', onData)
          if (got.subarray(at + mark.length + 2, end).toString() !== 'ready') { failed(`${this.name} has no Python 3.6 or later, which working on it needs`, 'MACHINE_UNSUPPORTED'); return }
          this.listen(child, got.subarray(end + 1))
          child.stdin!.write(code)
          resolve()
        }
        child.stdout!.on('data', onData)
        child.stdin!.write(starter(mark, code.length, this.client))
      })
      child.once('close', () => { this.lost(child, said) })
      const { head } = await this.ask({ op: 'hello', ...this.known === undefined ? {} : { before: this.known.pid } }, undefined, { now: true })
      this.known = head as unknown as MachineFacts
    } catch (error) {
      if (this.child === child) this.child = undefined
      child.stdin!.destroy()
      child.kill()
      this.changes++   // what was seen before may not hold after
      this.emit('state', 'lost', error instanceof Error ? error.message : String(error))
      throw error
    }
    this.ping = setInterval(() => { void this.ask({ op: 'ping' }, undefined, { now: true }).catch(() => {}) }, 60_000)
    this.ping.unref()
    this.emit('state', 'connected', undefined)
    return this.known
  }

  private lost(child: ChildProcess, said: string): void {
    if (this.child !== child) return
    this.child = undefined
    this.opening = undefined
    clearInterval(this.ping)
    const why = said.trim().split(/\r?\n/).at(-1) ?? ''
    const error = new MachineError(`the connection to ${this.name} was lost${why === '' ? '' : ` (${why})`}`, this.closed ? 'MACHINE_CLOSED' : 'MACHINE_LOST')
    const processes = [...this.processes.values()], waiting = [...this.waiting.values()]
    this.processes.clear()
    this.waiting.clear()
    for (const w of waiting) w.reject(error)
    for (const p of processes) p.failed(error)
    this.changes++   // what was seen before may not hold after
    if (!this.closed) this.emit('state', 'lost', why === '' ? undefined : why)
  }

  private listen(child: ChildProcess, first: Buffer): void {
    // pieces are joined only once a whole frame is there: a long one does not cost its length again with every piece
    let chunks: Buffer[] = first.length === 0 ? [] : [first], size = first.length, need = 8
    const drain = (): void => {
      while (size >= need) {
        let all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
        need = 8
        while (all.length >= 8) {
          const total = 8 + all.readUInt32BE(0) + all.readUInt32BE(4)
          if (all.length < total) { need = total; break }
          const split = 8 + all.readUInt32BE(0)
          this.take(JSON.parse(all.toString('utf8', 8, split)) as Record<string, any>, all.subarray(split, total))
          all = all.subarray(total)
        }
        chunks = all.length === 0 ? [] : [all]
        size = all.length
      }
    }
    child.stdout!.on('data', (d: Buffer) => { chunks.push(d); size += d.length; drain() })
    drain()
  }

  private take(head: Record<string, any>, body: Buffer): void {
    const id = head.id as number
    if (head.ev === undefined) {
      const w = this.waiting.get(id)
      if (head.more === 1) { if (w?.piece !== undefined) w.piece(body); else w?.pieces.push(body); return }
      // a process that could not start answers as a request does
      const p = this.processes.get(id)
      if (p !== undefined && head.error !== undefined) { this.processes.delete(id); p.failed(new RemoteError(String(head.message), String(head.error))); return }
      if (w === undefined) return
      this.waiting.delete(id)
      if (head.error !== undefined) w.reject(new RemoteError(String(head.message), String(head.error)))
      else w.resolve({ head, body: w.pieces.length === 0 ? body : Buffer.concat(w.pieces) })
      return
    }
    const p = this.processes.get(id)
    if (p === undefined) return
    // what it says, or its end, may come after it changed something
    this.changes++
    switch (head.ev) {
      case 'started': p.started?.(head.pid as number); break
      case 'out': case 'err': p.data(head.ev, body); break
      case 'end': p.end(head.of as 'out' | 'err'); break
      case 'spill': p.spill(head.of as 'out' | 'err', (head.path as string | null) ?? undefined); break
      case 'exit': p.exit(head.code as number | null, head.signal as string | null); break
      case 'gone': this.processes.delete(id); p.gone(); break
    }
  }

  private write(head: object, body?: Uint8Array): void {
    const h = Buffer.from(JSON.stringify(head), 'utf8')
    const lengths = Buffer.alloc(8)
    lengths.writeUInt32BE(h.length, 0)
    lengths.writeUInt32BE(body?.length ?? 0, 4)
    this.child?.stdin?.write(Buffer.concat(body === undefined ? [lengths, h] : [lengths, h, body]))
  }

  /**
   * Ask for one operation. A lost connection is made again; what only looks is then asked again, anything else
   * fails (whether it happened is not known).
   * @param request - `op` and its parameters.
   * @param body - bytes that go with it.
   * @param options - `signal` stops waiting; `piece` is handed the answer's bytes as they come.
   */
  async ask(request: { op: string } & Record<string, unknown>, body?: Uint8Array, options: { signal?: AbortSignal | undefined; piece?: (b: Buffer) => void; now?: boolean } = {}): Promise<Answer> {
    const again = LOOKS.has(request.op) && options.piece === undefined
    const looks = LOOKS.has(request.op) || request.op === 'ping' || request.op.startsWith('tmp')
    for (let tried = 0; ; tried++) {
      options.signal?.throwIfAborted()
      if (options.now !== true) await this.connect()
      try { return await this.request(request, body, options, again) } catch (error) {
        if (!(again && tried === 0 && error instanceof MachineError && error.code === 'MACHINE_LOST')) throw error
      } finally { if (!looks) this.changes++ }
    }
  }

  private request(request: object, body: Uint8Array | undefined, options: { signal?: AbortSignal | undefined; piece?: (b: Buffer) => void }, again: boolean): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const { signal } = options
      const stop = (): void => { this.waiting.delete(id); reject(signal!.reason instanceof Error ? signal!.reason : new Error('aborted')) }
      const over = (): void => { signal?.removeEventListener('abort', stop) }
      signal?.addEventListener('abort', stop, { once: true })
      this.waiting.set(id, { pieces: [], piece: options.piece, again, resolve: a => { over(); resolve(a) }, reject: e => { over(); reject(e) } })
      this.write({ ...request, id }, body)
    })
  }

  /**
   * Start a process there.
   * @returns what can be done with it; everything it says goes to `events`, its failure to start too.
   */
  start(request: { argv: readonly string[]; cwd: string; env?: Record<string, string | null | undefined>; stdin?: 'data' | 'pipe'; spill?: object }, data: Uint8Array | undefined, events: ProcessEvents): {
    input(chunk: Uint8Array): void; closeInput(): void; signal(name: 'SIGTERM' | 'SIGKILL'): void; took(bytes: number): void
  } {
    const id = ++this.seq
    this.changes++
    let begun = false
    let stopped = false
    const send = (head: object, body?: Uint8Array): void => { if (this.processes.has(id)) this.write({ ...head, id }, body) }
    const early: Array<() => void> = []
    const soon = (f: () => void): void => { if (begun) f(); else early.push(f) }
    this.connect().then(() => {
      if (stopped) { events.exit(null, 'SIGTERM'); events.gone(); return }
      this.processes.set(id, events)
      begun = true
      this.write({ op: 'spawn', id, ...request }, data)
      for (const f of early) f()
    }, (error: unknown) => { events.failed(error instanceof Error ? error : new Error(String(error))) })
    return {
      input: (chunk) => { soon(() => { send({ op: 'in' }, chunk) }) },
      closeInput: () => { soon(() => { send({ op: 'eof' }) }) },
      signal: (name) => { if (begun) send({ op: 'kill', signal: name }); else stopped = true },
      took: (n) => { send({ op: 'ack', n }) },
    }
  }

  /** End the connection: what still runs there is ended, the temporary folder removed. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearInterval(this.ping)
    const child = this.child
    if (child === undefined) return
    const over = new Promise<void>(resolve => { child.once('close', () => { resolve() }) })
    if (this.known === undefined) child.kill()
    else { this.write({ op: 'bye', id: 0 }); child.stdin!.end() }
    const timer = setTimeout(() => { child.kill() }, 4000)
    await over
    clearTimeout(timer)
  }
}
