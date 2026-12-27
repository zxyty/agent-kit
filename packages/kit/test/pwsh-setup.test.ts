/** What is run ahead of every PowerShell command, as the shell tool starts it: in Windows' own 5.1, and in 7 where that is installed. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { candidatePwshPaths, commandEnv, PWSH_ARGS } from '@deepseek-ai/dsh-pwsh-local'

/** This process's own environment, less the policy the window it was started from may have (its name in any case). */
const around = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psexecutionpolicypreference'))

const found = process.platform === 'win32' ? candidatePwshPaths().filter(p => existsSync(p)) : []
/** One of each kind: the newest there is, and Windows' own. */
const shells = [...new Set([found[0], found.at(-1)])].filter(p => p !== undefined)

describe.skipIf(shells.length === 0)('the setup of a PowerShell command', () => describe.each(shells.length === 0 ? ['none'] : shells)('%s', shell => {
  // (a shell takes a second to start on a computer that is busy, and each of these starts several)
  vi.setConfig({ testTimeout: 60_000 })
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'kit-pwsh-')) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
  const run = (command: string, env: Record<string, string> = {}): { code: number | null; out: string; err: string } => {
    const r = spawnSync(shell, [...PWSH_ARGS], { cwd: dir, encoding: 'utf8', env: { ...around, ...env, ...commandEnv(command) } })
    return { code: r.status, out: r.stdout.replaceAll('\r', ''), err: r.stderr }
  }
  it('text files are UTF-8, read and written, with no mark ahead of them', () => {
    writeFileSync(join(dir, 'a.txt'), '第一行\n')
    expect(run("Get-Content a.txt; Add-Content a.txt '追加'; Set-Content b.txt '新的'; '重定向' > c.txt").out).toBe('第一行\n')
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('第一行\n追加\r\n')
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('新的\r\n')
    expect(readFileSync(join(dir, 'c.txt'), 'utf8')).toBe('重定向\r\n')
  })
  it('scripts run, and a policy somebody chose stays', () => {
    writeFileSync(join(dir, 's.ps1'), 'Write-Output "脚本"\n')
    expect(run('.\\s.ps1').out).toBe('脚本\n')
    expect(run('.\\s.ps1', { PSExecutionPolicyPreference: 'Restricted' }).out).toBe('')
  })
  it('the exit code is that of what failed last; a syntax error is the command\'s own', () => {
    expect(['node -e "process.exit(3)"', 'cmd /c exit 3; "fine"', 'exit 7', 'Get-Item nope', '"ok"', 'if ($true) { cmd /c exit 1 }'].map(c => run(c).code)).toEqual([1, 0, 7, 1, 0, 1])
    const bad = run('1 +')
    expect(bad.code).toBe(1)
    expect(bad.err).not.toMatch(/exit 1|Unexpected token 'if'/)
    // (a backtick at its end takes nothing of ours with it)
    expect(run('"hi" `')).toMatchObject({ out: expect.not.stringMatching(/exit/), err: expect.not.stringMatching(/if \(-not/) })
    expect(run('param($a = 5)\n"a$a"').out).toBe('a5\n')
  })
  it('a command does not see how it came, nor that its host is an Electron run as Node', () => {
    expect(run('"[$env:ELECTRON_RUN_AS_NODE][$env:DSH_PWSH_SETUP][$env:DSH_PWSH_COMMAND]"', { ELECTRON_RUN_AS_NODE: '1' }).out).toBe('[][][]\n')
  })
}))
