/** The file operations snapshots and captures need in the execution world the git commands run in; the host's own by default. */
import { copyFile, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path, { type PlatformPath } from 'node:path'

/** Provided as `workspaceFiles` by a composition whose commands and files live on another machine. */
export interface WorkspaceFiles {
  /** Path functions of that world. */
  readonly path: PlatformPath
  /** Home directory abbreviated as `~` in display paths. */
  readonly home: string
  /** Directories whose files count as scratch work. */
  readonly temporaryRoots: readonly string[]
  /** Symlink-resolved path; rejects when it does not exist. */
  realpath(path: string): Promise<string>
  /** At most `limit` bytes of a regular file; null when nothing is there, undefined when it is something else. */
  read(path: string, limit: number): Promise<Buffer | null | undefined>
  /** Create a private temporary directory. */
  scratch(): Promise<string>
  /** Create a directory below a scratch directory. */
  mkdir(path: string): Promise<void>
  /** Copy a file below a scratch directory, creating its parent; a missing source copies nothing. */
  copy(from: string, to: string): Promise<void>
  /** Remove a scratch directory or something below it. */
  remove(path: string): Promise<void>
}

/** Whether a filesystem error names a missing path. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

export const hostFiles: WorkspaceFiles = {
  path,
  home: homedir(),
  temporaryRoots: ['/tmp', tmpdir()],
  realpath: target => realpath(target),
  async read(target, limit) {
    let handle
    try {
      handle = await open(target, 'r')
    } catch (error: unknown) {
      if (!isMissing(error)) throw error
      return null
    }
    try {
      if (!(await handle.stat()).isFile()) return undefined
      const probe = Buffer.allocUnsafe(limit)
      let length = 0
      while (length < probe.length) {
        const { bytesRead } = await handle.read(probe, length, probe.length - length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      return probe.subarray(0, length)
    } finally {
      await handle.close()
    }
  },
  scratch: () => mkdtemp(path.join(tmpdir(), 'dsh-workspace-changes-')),
  mkdir: async (target) => { await mkdir(target, { recursive: true }) },
  async copy(from, to) {
    await mkdir(path.dirname(to), { recursive: true })
    await copyFile(from, to).catch((error: unknown) => { if (!isMissing(error)) throw error })
  },
  remove: target => rm(target, { recursive: true, force: true }),
}
