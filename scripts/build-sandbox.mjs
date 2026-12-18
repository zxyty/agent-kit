// Compiles the harness's Landlock launcher, the sandbox used on Linux where bwrap is not installed. Upstream ships
// it as a prebuilt binary; the vendored runtime carries only its source. A machine that cannot compile it still
// builds: commands then run unconfined there, and this says so.
import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const native = join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'native', 'system', 'packages')
if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) process.exit(0)

const output = join(native, `linux-${process.arch}`, 'bin', 'landlock-run')
const pending = `${output}.${process.pid}.tmp`
mkdirSync(dirname(output), { recursive: true })
const skip = why => {
  rmSync(pending, { force: true })
  // a launcher from an earlier build of other source must not stay in use
  rmSync(output, { force: true })
  console.warn(`sandbox: landlock-run was not built (${why}). Unless bwrap is installed, commands run unconfined.`)
  process.exit(0)
}

// musl first, as upstream builds it; any C compiler that can link statically will do
const compiler = ['musl-gcc', 'gcc', 'cc', 'clang'].find(c => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0)
if (compiler === undefined) skip('no C compiler')
const built = spawnSync(compiler, ['-std=c11', '-Os', '-Wall', '-Wextra', '-static', '-s', '-o', pending, join(native, 'entry', 'src', 'main.c')], { encoding: 'utf8' })
if (built.status !== 0) skip(`${compiler} failed: ${(built.stderr ?? '').trim().split('\n').slice(-3).join(' / ')}`)
renameSync(pending, output)

const probe = spawnSync(output, ['--probe'], { encoding: 'utf8', timeout: 5000 })
console.log(probe.status === 0
  ? `sandbox: landlock-run built with ${compiler} — ${probe.stdout.trim()}`
  : `sandbox: landlock-run built, but this kernel does not enforce Landlock; unless bwrap is installed, commands run unconfined.`)
