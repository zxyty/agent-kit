/**
 * Who the application built on the kit is: its name, its home directory and the prefix of its environment variables.
 * An application names itself once, before it starts (`configure`); everything else in the kit reads it from here.
 */
import * as os from 'node:os'
import * as path from 'node:path'

export interface Identity {
  /** A short name: the runtime's logs and patch files go by it. */
  readonly name: string
  /** Prefix of the environment variables the kit reads (`<PREFIX>_HOME`, `<PREFIX>_AUTOPILOT`, `<PREFIX>_SEARCH`, …). */
  readonly envPrefix: string
  /** Where the application keeps its things: saved services, memory notes, the runtime's data (`<home>/runtime`). */
  readonly home: string
}

export interface IdentityOptions {
  readonly name?: string
  readonly envPrefix?: string
  /** Default: `<PREFIX>_HOME`, else `~/.<name>`. */
  readonly home?: string
}

let current: Identity | undefined

/**
 * Name the application. Call it before anything else of the kit; later calls replace the earlier one.
 * @returns the identity in force.
 */
export function configure(options: IdentityOptions = {}): Identity {
  const name = options.name ?? 'agent-kit'
  const envPrefix = options.envPrefix ?? name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  const home = options.home ?? process.env[`${envPrefix}_HOME`] ?? path.join(os.homedir(), `.${name}`)
  current = { name, envPrefix, home }
  return current
}

/** The identity in force: the one configured, else the kit's own (`agent-kit`, `AGENT_KIT_*`, `~/.agent-kit`). */
export function identity(): Identity {
  return current ?? configure()
}
