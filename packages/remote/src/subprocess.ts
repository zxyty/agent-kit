/** `ctx.subprocess` on another machine: the same handles as local processes, over the machine's connection. */
import { PassThrough, Writable, type Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import {
  SubprocessError, SubprocessRuntime, type SubprocessHandle, type SubprocessOutcome, type SubprocessOutputMode, type SubprocessSpawnSpec,
  type SubprocessTerminalEnvironment, type SubprocessTerminalHandle,
} from '@deepseek-ai/dsh-subprocess'
import { RemoteError, type Machine } from './machine.ts'
import { fromHost } from './paths.ts'

/** The last bytes of a stream, read by offset as often as wanted. */
class Tail {
  private chunks: Buffer[] = []
  private kept = 0
  private total = 0
  spillPath: string | undefined

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.kept += chunk.length
    this.total += chunk.length
    while (this.kept > this.max) {
      const first = this.chunks[0]!, extra = this.kept - this.max
      if (first.length <= extra) this.chunks.shift()
      else this.chunks[0] = first.subarray(extra)
      this.kept -= Math.min(first.length, extra)
    }
  }

  readFrom(from: number): { text: string; nextOffset: number; lossy: boolean; spillPath?: string } {
    const start = this.total - this.kept
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)]
    const all = this.chunks[0] ?? Buffer.alloc(0)
    return {
      text: (from < start ? all : all.subarray(from - start)).toString('utf8'), nextOffset: this.total, lossy: from < start,
      ...this.spillPath === undefined ? {} : { spillPath: this.spillPath },
    }
  }
}

const later = <T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } => {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

/** Facts about this computer's own installation: paths that mean nothing over there. */
const LOCAL_FACTS = /^DSH_(?:HOME|PROFILE_DIR|INSTALL_DIR|NODE_EXECUTABLE)$/

export class RemoteSubprocess extends SubprocessRuntime {
  private readonly live = new Set<SubprocessHandle>()

  /**
   * @param programs - programs this computer brings along (by their path here) and what stands in for them there.
   */
  constructor(ctx: Context, private readonly machine: Machine, private readonly programs: ReadonlyMap<string, string> = new Map()) {
    super(ctx)
    ctx.effect(() => async () => {
      const all = [...this.live]
      for (const h of all) h.terminate()
      await Promise.allSettled(all.map(h => h.waitForExit(AbortSignal.timeout(5000))))
    }, 'remote subprocess teardown')
  }

  override async resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    if (!command.startsWith('/') && /[\\/]/.test(command)) throw new SubprocessError(`"${command}" is a relative path; use a program name or an absolute path`, 'SUBPROCESS_EXECUTABLE_NOT_FOUND')
    const { git } = this.machine.facts
    if (command === 'git' && env?.PATH === undefined && git !== null) return git
    const { head } = await this.machine.ask({ op: 'which', name: command, ...env === undefined ? {} : { env } }, undefined, { signal })
    if (typeof head.path !== 'string') throw new SubprocessError(`"${command}" was not found on ${this.machine.name}`, 'SUBPROCESS_EXECUTABLE_NOT_FOUND')
    return head.path
  }

  override async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> { return { platform: 'posix' } }

  override spawnTerminal(): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new SubprocessError(`terminals are not available on ${this.machine.name} through this connection`, 'SUBPROCESS_PTY_UNAVAILABLE'))
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const [program, ...args] = spec.argv
    if (program === undefined || program === '') throw new SubprocessError('invalid argv: expected a non-empty program name at argv[0]', 'SUBPROCESS_INVALID_ARGV')
    if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0) throw new Error('subprocess graceMs must be a positive finite number')
    if (spec.signal?.aborted === true) throw Object.assign(new Error(`aborted before spawn: ${String(spec.signal.reason)}`), { name: 'AbortError' })
    if (spec.stdio.control === 'pipe') throw new Error('a control channel is not available on a remote machine')

    const sink = (mode: SubprocessOutputMode, own: NodeJS.WriteStream): { tail?: Tail; pipe?: PassThrough; own?: NodeJS.WriteStream } =>
      mode === 'pipe' ? { pipe: new PassThrough() } : mode === 'inherit' ? { own } : { tail: new Tail(mode.maxBytes) }
    const sinks = { out: sink(spec.stdio.stdout, process.stdout), err: sink(spec.stdio.stderr, process.stderr) }
    const rule = (mode: SubprocessOutputMode): object | undefined => typeof mode === 'object' && mode.spill !== undefined ? { after: mode.maxBytes, max: mode.spill.maxBytes } : undefined
    const spill = { out: rule(spec.stdio.stdout), err: rule(spec.stdio.stderr) }
    const env = Object.fromEntries(Object.entries(spec.env ?? {}).filter(([k]) => !LOCAL_FACTS.test(k)).map(([k, v]) => [k, v ?? null]))
    const input = spec.stdio.stdin
    const ended = { out: false, err: false }
    let outcome: SubprocessOutcome | undefined
    let over = false, settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined, drainTimer: ReturnType<typeof setTimeout> | undefined
    const done = later<SubprocessOutcome>()
    const gone = later<void>()
    done.promise.catch(() => {})

    const settle = (): void => {
      if (settled || outcome === undefined) return
      settled = true
      clearTimeout(drainTimer)
      done.resolve(outcome)
    }
    const finish = (): void => {
      over = true
      clearTimeout(killTimer)
      spec.signal?.removeEventListener('abort', terminate)
      this.live.delete(handle)
      gone.resolve()
    }
    // data not yet taken by a slow reader is not acknowledged, and the far side waits
    let unacked = 0
    const took = (n: number): void => { unacked += n; if (unacked >= 256 * 1024) { remote.took(unacked); unacked = 0 } }
    const remote = this.machine.start({
      argv: [this.programs.get(program) ?? program, ...args], cwd: fromHost(spec.cwd), env,
      ...input === 'ignore' ? {} : { stdin: input === 'pipe' ? 'pipe' : 'data' },
      spill: { ...spill.out === undefined ? {} : { out: spill.out }, ...spill.err === undefined ? {} : { err: spill.err } },
    }, typeof input === 'object' ? Buffer.from(input.data) : undefined, {
      data: (of, chunk) => {
        const s = sinks[of]
        // (its own copy: the piece shares the memory of everything that came with it)
        if (s.tail !== undefined) s.tail.push(Buffer.from(chunk))
        else (s.pipe ?? s.own!).write(Buffer.from(chunk), () => { took(chunk.length) })
        if (s.tail !== undefined) took(chunk.length)
      },
      end: (of) => {
        ended[of] = true
        sinks[of].pipe?.end()
        if (ended.out && ended.err) settle()
      },
      spill: (of, path) => { const t = sinks[of].tail; if (t !== undefined) t.spillPath = path },
      exit: (exitCode, signal) => {
        outcome = { exitCode, signal: signal as NodeJS.Signals | null }
        if (ended.out && ended.err) settle()
        else drainTimer = setTimeout(settle, spec.graceMs)
      },
      gone: () => { settle(); finish() },
      failed: (error) => {
        for (const s of [sinks.out, sinks.err]) s.pipe?.end()
        settled = true
        clearTimeout(drainTimer)
        done.reject(error instanceof RemoteError ? new SubprocessError(`cannot start ${JSON.stringify(program)} in ${spec.cwd}: ${error.message}`, error.code === 'ENOENT' ? 'SUBPROCESS_SPAWN_NOT_FOUND' : 'SUBPROCESS_SPAWN_FAILED', { cause: error }) : error)
        finish()
      },
    })
    const terminate = (): void => {
      if (over || killTimer !== undefined) return
      remote.signal('SIGTERM')
      killTimer = setTimeout(() => { remote.signal('SIGKILL') }, spec.graceMs)
    }
    const stdin = input !== 'pipe' ? undefined : new Writable({
      write(chunk: Buffer, _encoding, next) { remote.input(chunk); next() },
      final(next) { remote.closeInput(); next() },
    })
    const handle: SubprocessHandle = {
      stdin, stdout: sinks.out.pipe as Readable | undefined, stderr: sinks.err.pipe as Readable | undefined, control: undefined,
      collected: { ...sinks.out.tail === undefined ? {} : { stdout: sinks.out.tail }, ...sinks.err.tail === undefined ? {} : { stderr: sinks.err.tail } },
      done: done.promise,
      terminate,
      waitForExit: async (signal) => {
        if (over) return true
        if (signal === undefined) { await gone.promise; return true }
        if (signal.aborted) return false
        return await new Promise<boolean>((resolve) => {
          const stop = (): void => { resolve(false) }
          signal.addEventListener('abort', stop, { once: true })
          void gone.promise.then(() => { signal.removeEventListener('abort', stop); resolve(true) })
        })
      },
    }
    this.live.add(handle)
    spec.signal?.addEventListener('abort', terminate, { once: true })
    return handle
  }
}
