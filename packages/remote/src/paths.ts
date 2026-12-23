/** Paths of the other machine: always POSIX, whatever this computer writes them like. */

/**
 * A path that went through this computer's own path functions, as the other machine spells it. On Windows those
 * turn `/srv/app` into `C:\srv\app`; anywhere else nothing changes.
 */
export function fromHost(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path
  return path.replace(/^[A-Za-z]:(?=[\\/]|$)/, '').replaceAll('\\', '/') || '/'
}
