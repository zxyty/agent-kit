/**
 * The package managers' and downloaders' cache directories, writable inside the sandbox besides the project.
 * Without them every dependency install is refused first, and the tools report it in words (npm: "EACCES …
 * sudo chown") that do not read as the sandbox's doing, so the model does not ask for wider access.
 */
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'

/** Created when missing: the first install on a new machine would otherwise be refused. */
const MADE = ['.npm', '.cache']
/** Granted only where they already exist. Caches only: a directory holding programs found on PATH stays out. */
const FOUND = [
  '.local/share/pnpm/store', '.yarn/berry/cache', '.bun/install/cache', '.cargo/registry', '.cargo/git',
  'go/pkg/mod', '.m2/repository', '.gradle/caches', 'Library/Caches', 'Library/pnpm/store',
]

/**
 * The directories to grant, as physical paths: the harness refuses every command over a grant that is missing
 * or a symlink.
 * @param home - the person's home directory.
 * @returns the existing cache directories; none on Windows, where process confinement takes no extra grants.
 */
export function cacheRoots(home: string = homedir()): string[] {
  if (process.platform === 'win32') return []
  const out = new Set<string>()
  for (const name of [...MADE, ...FOUND]) {
    const path = join(home, name)
    try {
      if (MADE.includes(name)) mkdirSync(path, { recursive: true })
      const physical = realpathSync.native(path)
      // a link to the home directory or above would hand over far more than a cache
      const above = relative(physical, realpathSync.native(home))
      if (above === '' || above !== '..' && !above.startsWith(`..${sep}`)) continue
      if (statSync(physical).isDirectory()) out.add(physical)
    } catch {
      // absent, or not ours to make: not granted
    }
  }
  return [...out]
}
