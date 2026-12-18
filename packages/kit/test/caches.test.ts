import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cacheRoots } from '../src/caches.ts'
// the vendored harness's own derivation, with the kit's edit
import { workspaceWritableRoots } from '../../../runtime/packages/sandbox/sandbox/src/roots.ts'

const home = (): string => realpathSync.native(mkdtempSync(join(tmpdir(), 'home-')))

describe.skipIf(process.platform === 'win32')('cacheRoots', () => {
  it('makes the two common ones and grants others only where present', () => {
    const h = home()
    mkdirSync(join(h, '.cargo/registry'), { recursive: true })
    expect(cacheRoots(h).sort()).toEqual([join(h, '.cache'), join(h, '.cargo/registry'), join(h, '.npm')])
  })

  it('grants where a link leads, but never the home directory or above', () => {
    const h = home()
    const disk = home()
    symlinkSync(disk, join(h, '.npm'))
    symlinkSync(h, join(h, '.cache'))
    mkdirSync(join(h, 'go/pkg'), { recursive: true })
    symlinkSync('/', join(h, 'go/pkg/mod'))
    expect(cacheRoots(h)).toEqual([disk])
  })

  it('leaves out what is not a directory', () => {
    const h = home()
    writeFileSync(join(h, '.npm'), '')
    expect(cacheRoots(h)).toEqual([join(h, '.cache')])
  })
})

describe.skipIf(process.platform === 'win32')('a granted directory that disappears', () => {
  it('grants nothing from then on, instead of failing every command', () => {
    const ws = home()
    const kept = home()
    const gone = join(home(), 'cache')
    mkdirSync(gone)
    const policy = { mode: 'workspace-write' as const, workspaceRoot: ws, additionalWritableRoots: [kept, gone] }
    expect(workspaceWritableRoots(policy)).toEqual([ws, kept, gone])
    rmdirSync(gone)
    expect(workspaceWritableRoots(policy)).toEqual([ws, kept])
    symlinkSync(kept, gone)
    expect(workspaceWritableRoots(policy)).toEqual([ws, kept])
  })
})
