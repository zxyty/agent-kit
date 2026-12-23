/**
 * Whole-file captures around file-tool edits: the content of a path before
 * the turn's first mutation of it and at turn end, stored content-addressed
 * under the Session's temporary directory so both sides of a comparison
 * survive later edits without depending on git.
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkspaceFiles } from './files.ts'

/** Bytes git inspects for a NUL byte before treating content as binary. */
const BINARY_PROBE_BYTES = 8000

/** One captured side of a path. */
export type Capture =
  /** No file at the path. */
  | { kind: 'absent' }
  /** A regular file larger than the configured cap; its content is not stored. */
  | { kind: 'oversized' }
  /** A stored copy, named by the SHA-1 of its bytes. */
  | { kind: 'file'; file: string; binary: boolean }

/**
 * Store the current content of one path. At most `maxBytes + 1` bytes are
 * read, so a file that grows past the cap while it is read costs no more
 * memory than the cap.
 * @param files - the file operations of the world the path belongs to.
 * @param absolute - canonical absolute path of the file.
 * @param directory - directory holding content-addressed copies; created when missing.
 * @param maxBytes - inclusive byte cap on a stored copy.
 * @returns the capture, or undefined for a path that is neither absent nor a regular file.
 * @throws when the path cannot be opened or read for a reason other than absence, or the copy cannot be written.
 */
export async function captureFile(files: WorkspaceFiles, absolute: string, directory: string, maxBytes: number): Promise<Capture | undefined> {
  const bytes = await files.read(absolute, maxBytes + 1)
  if (bytes === undefined) return undefined
  if (bytes === null) return { kind: 'absent' }
  if (bytes.length > maxBytes) return { kind: 'oversized' }
  const file = join(directory, createHash('sha1').update(bytes).digest('hex'))
  await mkdir(directory, { recursive: true })
  // Identical content across paths and turns shares one copy; `wx` keeps an existing copy as is.
  await writeFile(file, bytes, { flag: 'wx' }).catch((error: unknown) => {
    /* v8 ignore next -- a copy that cannot be written needs a directory the tests cannot make unwritable on every host. */
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error
  })
  return { kind: 'file', file, binary: bytes.subarray(0, BINARY_PROBE_BYTES).includes(0) }
}

/**
 * Whether two captures are known to hold the same content. Two absent sides
 * are the same; two stored copies are the same when their bytes hash alike;
 * an oversized side is never known to match anything, since its content was
 * not read.
 * @param a - one side.
 * @param b - the other side.
 * @returns true only when both sides are known to match.
 */
export function sameCapture(a: Capture, b: Capture): boolean {
  if (a.kind === 'absent' || b.kind === 'absent') return a.kind === b.kind
  return a.kind === 'file' && b.kind === 'file' && a.file === b.file
}
