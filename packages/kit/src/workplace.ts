/** Where the work happens: this computer, or another machine for the whole life of the process. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Machine } from '@zxyty/agent-kit-remote/machine'
import { identity } from './identity.ts'

export interface Workplace { readonly machine: Machine; readonly cwd: string }

let place: Workplace | undefined

/** The other machine being worked on, if any; given one, that is it from now on. */
export function workOn(next?: Workplace): Workplace | undefined {
  if (next !== undefined) place = next
  return place
}

/** The folder of the project, as its machine spells it. */
export const workFolder = (): string => place?.cwd ?? process.cwd()

/**
 * Where what is kept about projects goes: the application's home, and for another machine a folder of its own in it
 * (the same path on two machines is two projects).
 */
export function workHome(): string {
  const { home } = identity()
  if (place === undefined) return home
  const { name } = place.machine
  return join(home, 'machines', `${name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 40) || 'machine'}-${createHash('sha1').update(name).digest('hex').slice(0, 8)}`)
}
