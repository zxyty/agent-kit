/** A machine reached through this computer's own `sh`: the whole way (starter, helper, frames) without a network. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { FsError } from '@deepseek-ai/dsh-fs'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { afterAll, beforeAll, beforeEach, describe as suite, expect, it } from 'vitest'
import { fromHost, Machine, RemoteFileSystem, RemoteSubprocess } from '../src/index.ts'

// the machine is a POSIX one, always; here this computer plays it, which Windows cannot
const describe = suite.skipIf(process.platform === 'win32')

const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-')))
const local = join(base, 'mine')
let dir = '', n = 0
const machine = new Machine({ name: 'here', file: 'sh', args: [] })
const ctx = new Context()
let fs: RemoteFileSystem, sub: RemoteSubprocess

beforeAll(async () => {
  if (process.platform === 'win32') return
  mkdirSync(local)
  await machine.connect()
  const { LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
  const scope = ctx.isolate('fs')
  await scope.plugin(LocalFileSystem, {} as never)
  await ctx.plugin({ name: 'world', apply(c: Context) { fs = new RemoteFileSystem(c, machine, base, { fs: scope.fs, roots: [local] }); sub = new RemoteSubprocess(c, machine) } })
})
beforeEach(() => { dir = join(base, `d${++n}`); mkdirSync(dir) })
afterAll(async () => { if (process.platform !== 'win32') await machine.close(); rmSync(base, { recursive: true, force: true }) })

const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: FsError) => e.code)
const run = (argv: string[], more: object = {}): SubprocessHandle => sub.spawn({ argv, cwd: dir, stdio: { stdin: 'ignore', stdout: { maxBytes: 1000, spill: { maxBytes: 1 << 20 } }, stderr: { maxBytes: 1000 } }, graceMs: 500, ...more } as never)
const sh = async (cmd: string, more: object = {}) => { const h = run(['bash', '-c', cmd], more); const o = await h.done; return { ...o, out: h.collected.stdout!.readFrom(0), err: h.collected.stderr!.readFrom(0).text } }
/** The pid a command said first. */
const pidOf = async (h: SubprocessHandle): Promise<number> => { await expect.poll(() => h.collected.stdout!.readFrom(0).text).toMatch(/^\d+\n/); return Number(h.collected.stdout!.readFrom(0).text) }

describe('files', () => {
  it('writes, reads, edits and removes, and refuses what changed meanwhile', async () => {
    const t = await fs.resolve('a/b.txt', { cwd: dir })
    expect(await fs.stat(t)).toBeUndefined()
    const w = await fs.writeText(t, 'one\ntwo 世界\n', { kind: 'createIfAbsent' })
    expect(w).toMatchObject({ operation: 'create', before: null })
    expect((await fs.stat(t))?.version).toBe(w.version)
    expect(await code(fs.writeText(t, 'x', { kind: 'createIfAbsent' }))).toBe('FS_NOT_OBSERVED')
    const e = await fs.editText(t, { oldString: 'two', newString: '2', replaceAll: false }, { version: w.version })
    expect(e).toMatchObject({ before: 'one\ntwo 世界\n', after: 'one\n2 世界\n' })
    expect(await code(fs.editText(t, { oldString: 'one', newString: '1', replaceAll: false }, { version: w.version }))).toBe('FS_STALE_VERSION')
    expect(await code(fs.editText(t, { oldString: 'none', newString: '1', replaceAll: false }))).toBe('FS_EDIT_NOT_FOUND')
    expect((await fs.writeText(t, 'new')).before).toBe('one\n2 世界\n')
    expect(await fs.deleteFile(t)).toEqual({ before: 'new' })
    const again = await fs.resolve('a/b.txt', { cwd: dir })
    await sh('echo x > a/b.txt')
    expect((await fs.stat(again))?.size).toBe(2)
    await fs.deleteFile(again)
    expect(await code(fs.readText(t))).toBe('FS_NOT_FOUND')
    expect(await code(fs.editText(t, { oldString: 'a', newString: 'b', replaceAll: false }))).toBe('FS_STALE_VERSION')
  })

  it('keeps the mode, the line endings and a link that leads to the file', async () => {
    writeFileSync(join(dir, 'run.sh'), 'a\r\nb\r\n')
    chmodSync(join(dir, 'run.sh'), 0o755)
    symlinkSync('run.sh', join(dir, 'link'))
    const t = await fs.resolve('link', { cwd: dir })
    expect(t).toEqual({ displayPath: join(dir, 'link'), targetKey: join(dir, 'run.sh') })
    await fs.editText(t, { oldString: 'a\nb', newString: 'c\nd', replaceAll: false })
    expect(readFileSync(join(dir, 'run.sh'), 'utf8')).toBe('c\r\nd\r\n')
    expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o755)
    expect((await fs.lstat('link', { cwd: dir }))?.type).toBe('symlink')
  })

  it('reads long, partial and unreadable ones', async () => {
    const long = '世界 line\n'.repeat(60_000)
    writeFileSync(join(dir, 'long'), long)
    writeFileSync(join(dir, 'bin'), Buffer.from([1, 0, 2]))
    const t = await fs.resolve('long', { cwd: dir })
    expect(await fs.readText(t)).toBe(long)
    let all = ''
    for await (const s of await fs.streamText(t)) all += s
    expect(all).toBe(long)
    for await (const s of await fs.streamText(t)) { expect(s.length).toBeGreaterThan(0); break }
    expect(Buffer.from(await fs.readByteRange(t, { offset: 7, length: 4 })).toString()).toBe('line')
    expect(await code(fs.readBytes(t, undefined, 100))).toBe('FS_TOO_LARGE')
    expect((await fs.readBytes(t, undefined, Buffer.byteLength(long))).length).toBe(Buffer.byteLength(long))
    expect(await code(fs.readText(await fs.resolve('bin', { cwd: dir })))).toBe('FS_NOT_TEXT')
    expect(await code(fs.readText(await fs.resolve('.', { cwd: dir })))).toMatch(/FS_NOT_REGULAR_FILE/)
    expect(await code(fs.resolve('long/child', { cwd: dir }))).toBe('FS_NOT_FOUND')
    expect((await fs.listDir(await fs.resolve('.', { cwd: dir }))).map(e => [e.name, e.type])).toEqual([['bin', 'file'], ['long', 'file']])
    expect(await code(fs.listDir(t))).toBe('FS_NOT_DIRECTORY')
  })

  it('moves a file, with the changes asked for', async () => {
    writeFileSync(join(dir, 'x'), 'x\n')
    const [a, b] = [await fs.resolve('x', { cwd: dir }), await fs.resolve('sub/y', { cwd: dir })]
    expect(await fs.moveFile(a, b, { expectedDestination: { kind: 'createIfAbsent' } })).toMatchObject({ sourceDeleted: true, destination: { operation: 'create', after: 'x\n' } })
    expect(existsSync(join(dir, 'x'))).toBe(false)
  })

  it('takes a folder of this computer from this computer', async () => {
    const t = await fs.resolve(join(local, 'note.md'))
    await fs.writeText(t, 'mine')
    expect(await fs.readText(t)).toBe('mine')
    expect(fs.contains(await fs.resolve(base), t)).toBe(false)
  })
})

describe('commands', () => {
  it('tells output, errors and how it ended', async () => {
    const r = await sh('echo hi; echo no >&2; exit 3')
    expect(r).toMatchObject({ exitCode: 3, signal: null, err: 'no\n' })
    expect(r.out.text).toBe('hi\n')
    expect((await sh('pwd; echo $X$DSH_HOME', { env: { X: '1', DSH_HOME: '/nowhere' } })).out.text).toBe(`${dir}\n1\n`)
    expect((await sh('cat', { stdio: { stdin: { data: 'in' }, stdout: { maxBytes: 10 }, stderr: { maxBytes: 10 } } })).out.text).toBe('in')
    await expect(run(['no-such-program']).done).rejects.toThrow(/no-such-program/)
  })

  it('keeps the end of a long output, and all of it in a file there', async () => {
    const r = await sh('seq 1 20000')
    expect(r.out.text.endsWith('19999\n20000\n')).toBe(true)
    expect(r.out.lossy).toBe(true)
    expect(readFileSync(r.out.spillPath!, 'utf8').split('\n').length).toBe(20001)
  })

  it('ends everything a command started', async () => {
    const h = run(['bash', '-c', 'sleep 60 & echo $!; wait'])
    const pid = await pidOf(h)
    h.terminate()
    expect((await h.done).signal).toBe('SIGTERM')
    expect(await h.waitForExit()).toBe(true)
    expect(() => process.kill(pid, 0)).toThrow()
    const stop = new AbortController()
    const stubborn = run(['bash', '-c', 'trap "" TERM; echo $$; while :; do sleep 0.1; done'], { signal: stop.signal })
    await pidOf(stubborn)
    stop.abort()
    expect((await stubborn.done).signal).toBe('SIGKILL')
  })

  it('lets a slow reader hold a fast writer, and other answers through', async () => {
    const h = sub.spawn({ argv: ['bash', '-c', 'head -c 30000000 /dev/zero'], cwd: dir, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 10 } }, graceMs: 500 } as never)
    await new Promise(r => setTimeout(r, 300))
    const at = Date.now()
    await fs.resolve('.', { cwd: dir })
    expect(Date.now() - at).toBeLessThan(500)
    let size = 0
    for await (const b of h.stdout!) size += (b as Buffer).length
    expect(size).toBe(30000000)
  })

  it('has the last of what an ended process wrote, however late it is read', async () => {
    // just over what may be on the way unread: the process has ended while its last piece still waits here
    const h = sub.spawn({ argv: ['bash', '-c', 'head -c 4300000 /dev/zero; echo end'], cwd: dir, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 10 } }, graceMs: 500 } as never)
    await new Promise(r => setTimeout(r, 700))
    let size = 0
    for await (const b of h.stdout!) size += (b as Buffer).length
    expect(size).toBe(4300004)
    expect(await h.waitForExit(AbortSignal.timeout(2000))).toBe(true)
  })

  it('goes on while a process does not read what it is given', async () => {
    const h = sub.spawn({ argv: ['sleep', '30'], cwd: dir, stdio: { stdin: 'pipe', stdout: { maxBytes: 10 }, stderr: { maxBytes: 10 } }, graceMs: 500 } as never)
    h.stdin!.write(Buffer.alloc(1_000_000))
    expect((await sh('echo on')).out.text).toBe('on\n')
    h.terminate()
    expect(await h.waitForExit(AbortSignal.timeout(2000))).toBe(true)
  })
})

describe('the connection', () => {
  it('comes back after it was lost: what looks is asked again, what ran is told', async () => {
    const states: string[] = []
    machine.on('state', s => { states.push(s) })
    const before = machine.facts.pid
    const h = run(['bash', '-c', 'echo $$; exec sleep 60'])
    const left = await pidOf(h)
    const t = await fs.resolve('.', { cwd: dir })
    process.kill(before, 'SIGKILL')
    await expect(h.done).rejects.toThrow(/lost/)
    // the helper was killed before it could end what it ran: this test's own process, by its pid
    process.kill(left, 'SIGKILL')
    expect((await fs.stat(t))?.type).toBe('directory')
    expect(machine.facts.pid).not.toBe(before)
    expect((await sh('echo again')).out.text).toBe('again\n')
    expect(states).toEqual(['lost', 'connecting', 'connected'])
  })

  it('looks at the places it knows all at once, and never at old answers after something ran', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `look${i}`)
    const scan = async (): Promise<string[]> => { const out = []; for (const n of names) { const t = await fs.resolve(n, { cwd: dir }); out.push(await fs.stat(t) === undefined ? '-' : await fs.readText(t)) } return out }
    await sh('for i in 0 1 2 3; do printf a > look$i; done')
    expect((await scan()).join('')).toBe('aaaa--------')
    expect((await scan()).join('')).toBe('aaaa--------')
    await sh('printf b > look2; rm look0; printf c > look9')
    expect((await scan()).join('')).toBe('-aba-----c--')
    const t = await fs.resolve('look1', { cwd: dir })
    await fs.writeText(t, 'new')
    expect(await fs.readText(await fs.resolve('look1', { cwd: dir }))).toBe('new')
  })

  it('does not fetch a long file because its path was looked up', async () => {
    await sh('head -c 3000000 /dev/zero | tr "\\\\0" x > huge; printf small > grows')
    let came = 0
    const take = (machine as any).take
    ;(machine as any).take = function (head: object, body: Buffer) { came += body.length; return take.call(this, head, body) }
    try {
      const t = await fs.resolve('huge', { cwd: dir }), g = await fs.resolve('grows', { cwd: dir })
      expect(await fs.readText(g)).toBe('small')
      await sh('cat huge >> grows')
      await fs.resolve('grows', { cwd: dir })
      await new Promise(r => setTimeout(r, 300))
      expect(came).toBeLessThan(200_000)
      expect((await fs.readText(t)).length).toBe(3_000_000)
      expect((await fs.readText(g)).length).toBe(3_000_005)
    } finally { delete (machine as any).take }
  })

  it('names in UTF-8 whatever the locale, which what runs there keeps', async () => {
    const env = { ...process.env, LANG: 'C', LC_ALL: '', LC_CTYPE: '' }
    const other = new Machine({ name: 'plain', file: 'sh', args: [], env })
    try {
      await other.connect()
      await other.ask({ op: 'write', path: `${dir}/说明` }, Buffer.from('x'))
      expect((await other.ask({ op: 'resolve', path: '说明', cwd: dir })).head.info.type).toBe('file')
      let said = ''
      await new Promise<void>((done, failed) => { other.start({ argv: ['sh', '-c', 'echo "[$LC_ALL][$AGENT_LC_ALL]"'], cwd: dir }, undefined, { data: (_, b) => { said += b.toString() }, end() {}, spill() {}, exit() {}, gone: done, failed }) })
      expect(said.trim()).toBe('[][]')
    } finally { await other.close() }
  })

  it('brings a long file in pieces, never over one that is there', async () => {
    const data = Buffer.from(Array.from({ length: 1_500_001 }, (_, i) => i * 7 % 251))
    const there = await fs.bring(await fs.resolve('in', { cwd: dir }), data.length, async (at, n) => data.subarray(at, at + n))
    await sh('printf mine > in/a')
    await expect(there.place(await fs.resolve('in/a', { cwd: dir }))).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
    const b = await fs.resolve('in/b', { cwd: dir })
    await there.place(b)
    expect(Buffer.compare(Buffer.from(await fs.readBytes(b, undefined, 1 << 22)), data)).toBe(0)
    const none = await fs.bring(await fs.resolve('in', { cwd: dir }), 0, async () => new Uint8Array())
    await none.drop()
    await expect(fs.bring(await fs.resolve('in', { cwd: dir }), 900_000, async (at, n) => { if (at > 0) throw new Error('gone'); return data.subarray(0, n) })).rejects.toThrow('gone')
    expect((await fs.listDir(await fs.resolve('in', { cwd: dir }))).map(e => e.name)).toEqual(['a', 'b'])
  })

  it('does not send a file again that is still the same, and is not held by a pipe', async () => {
    await sh('printf one > same; mkfifo pipe')
    const read = async (): Promise<string> => fs.readText(await fs.resolve('same', { cwd: dir }))
    expect([await read(), await read()]).toEqual(['one', 'one'])
    await sh('printf two > same')
    expect(await read()).toBe('two')
    await expect(fs.readText(await fs.resolve('pipe', { cwd: dir }))).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  })

  it('takes a first request that arrives in one piece with the helper', async () => {
    // a network joins what is sent close together
    const joined = `const c = require('node:child_process').spawn('sh', { stdio: ['pipe', 'inherit', 'inherit'] }); let held = [], t; process.stdin.on('data', d => { held.push(d); clearTimeout(t); t = setTimeout(() => { c.stdin.write(Buffer.concat(held)); held = [] }, 40) }).on('end', () => { setTimeout(() => c.stdin.end(), 60) }); c.on('exit', () => process.exit())`
    const m = new Machine({ name: 'x', file: process.execPath, args: ['-e', joined] })
    expect((await m.connect()).home).not.toBe('')
    await m.close()
  })

  it('leaves nothing behind', async () => {
    const m = new Machine({ name: 'x', file: 'sh', args: [] })
    const { tmp, pid } = await m.connect()
    await m.ask({ op: 'tmpfile', folder: 's', name: 'a.txt' }, Buffer.from('x'))
    expect(existsSync(tmp)).toBe(true)
    await m.close()
    expect(existsSync(tmp)).toBe(false)
    expect(() => process.kill(pid, 0)).toThrow()
    await expect(m.connect()).rejects.toMatchObject({ code: 'MACHINE_CLOSED' })
  })

  it.skipIf(!/bash$/.test(userInfo().shell ?? ''))('has the PATH of a terminal, where the login files do not lead to ~/.bashrc', async () => {
    writeFileSync(join(dir, '.bash_profile'), 'export FROM_PROFILE=1\n')
    writeFileSync(join(dir, '.bashrc'), 'export PATH="$HOME/tools:$PATH"\n')
    mkdirSync(join(dir, 'tools'))
    writeFileSync(join(dir, 'tools', 'some-node'), '#!/bin/sh\necho "v1 $FROM_PROFILE"\n', { mode: 0o755 })
    const m = new Machine({ name: 'x', file: 'sh', args: [], env: { ...process.env, HOME: dir } })
    await m.connect()
    expect((await m.ask({ op: 'which', name: 'some-node' })).head.path).toBe(join(dir, 'tools', 'some-node'))
    await m.close()
  })

  it('takes its temporary folder by its real path too, when the way there is a link', async () => {
    mkdirSync(join(dir, 'real'))
    symlinkSync('real', join(dir, 'link'))
    const m = new Machine({ name: 'x', file: 'sh', args: [], env: { ...process.env, TMPDIR: join(dir, 'link') } })
    await m.connect()
    const made = (await m.ask({ op: 'tmpdir' })).head.path as string
    await m.ask({ op: 'tmpmake', path: join(realpathSync(made), 'objects') })
    expect(statSync(join(made, 'objects')).isDirectory()).toBe(true)
    await m.close()
  })

  it('says why when there is no way in', async () => {
    await expect(new Machine({ name: 'x', file: 'sh', args: ['-c', 'echo "Permission denied (publickey)." >&2; exit 255'] }).connect()).rejects.toThrow('Permission denied (publickey).')
    await expect(new Machine({ name: 'x', file: 'no-such-ssh', args: [] }).connect()).rejects.toMatchObject({ code: 'MACHINE_UNREACHABLE' })
    await expect(new Machine({ name: 'x', file: 'sh', args: ['-c', 'echo welcome; PATH=/nowhere exec /bin/sh'] }).connect()).rejects.toMatchObject({ code: 'MACHINE_UNSUPPORTED' })
  })
})

it('spells a path the way the machine does', () => {
  expect(fromHost('C:\\srv\\app', 'win32')).toBe('/srv/app')
  expect(fromHost('/srv/app', 'win32')).toBe('/srv/app')
  expect(fromHost('C:\\', 'win32')).toBe('/')
  expect(fromHost('/a\\b', 'linux')).toBe('/a\\b')
})
