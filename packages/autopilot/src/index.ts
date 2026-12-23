import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { classifyPwsh } from './pwsh.ts'
import { classifyCommand, classifyPath, usePosixPaths, type Place, type Verdict } from './classify.ts'

/** How much the answerer decides on its own. */
export type AutopilotLevel = 'off' | 'balanced' | 'full'

/** Plugin configuration. */
export interface Config {
  /** `balanced` (otherwise) asks a person only for unfamiliar operations; `full` asks never and still refuses the dangerous; `off` leaves every request to the other answerers. */
  level?: AutopilotLevel
  /** The application's home directory, written to without asking like the project. Default `~/.agent-kit`. */
  home?: string
  /** `<PREFIX>_AUTOPILOT=off|balanced|full` picks the level when the configuration does not. Default `AGENT_KIT`. */
  envPrefix?: string
  /** The person's home directory where the commands run, when that is another machine. Default: this computer's. */
  userHome?: string
  /** The commands run on a POSIX machine though this computer may not be one. */
  posix?: boolean
}

/** Services the plugin needs. */
export const inject = ['approval', 'tools']

/** Tool arguments remembered per call, because an approval request carries only the call id. */
interface Seen { readonly name: string; readonly args: Record<string, unknown>; readonly cwd: string; readonly appHome?: string; readonly home?: string }

const REMEMBER = 512

/** `<PREFIX>_AUTOPILOT=off|balanced|full`; anything else is no choice. */
export function levelFromEnv(value: string | undefined): AutopilotLevel | undefined {
  return value === 'off' || value === 'balanced' || value === 'full' ? value : undefined
}

/**
 * Judge one pending tool call.
 * @param seen - the tool and arguments recorded when the call started.
 * @param level - the configured level.
 * @returns the verdict after the level is applied.
 */
export function judge(seen: Seen, level: AutopilotLevel): Verdict {
  const place: Place = { cwd: seen.cwd, appHome: seen.appHome, ...seen.home === undefined ? {} : { home: seen.home } }
  let verdict: Verdict
  if (seen.name === 'bash') {
    verdict = classifyCommand(String(seen.args.command ?? ''), place)
  } else if (seen.name === 'pwsh') {
    // Windows: the shell tool is PowerShell, judged by its own rules
    verdict = classifyPwsh(String(seen.args.command ?? ''), place)
  } else {
    const path = seen.args.path ?? seen.args.file_path ?? seen.args.filePath
    verdict = typeof path === 'string' ? classifyPath(path, place) : { kind: 'ask', why: `${seen.name} asked for approval` }
  }
  if (level === 'full' && verdict.kind === 'ask') return { kind: 'allow', why: `${verdict.why} (full autopilot)` }
  return verdict
}

/** Tools whose path argument is something they change. */
const CHANGES_FILES = new Set(['write', 'edit', 'apply_patch'])

/**
 * Why a call must not run at all, if it must not. Asked of every call, not only of those that request approval:
 * a session that runs unconfined (no sandbox on this machine) requests none.
 */
export function refusal(seen: Seen): string | undefined {
  const place: Place = { cwd: seen.cwd, appHome: seen.appHome, ...seen.home === undefined ? {} : { home: seen.home } }
  if (seen.name === 'bash') {
    const v = classifyCommand(String(seen.args.command ?? ''), place)
    return v.kind === 'deny' ? v.why : undefined
  }
  if (seen.name === 'pwsh') {
    const v = classifyPwsh(String(seen.args.command ?? ''), place)
    return v.kind === 'deny' ? v.why : undefined
  }
  if (!CHANGES_FILES.has(seen.name)) return undefined
  const named = seen.args.path ?? seen.args.file_path ?? seen.args.filePath
  const patched = [...String(seen.args.patch ?? seen.args.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => m[1] as string)
  for (const path of [...typeof named === 'string' ? [named] : [], ...patched]) {
    const v = classifyPath(path.trim(), place)
    if (v.kind === 'deny') return v.why
  }
  return undefined
}

/** One call of one session. */
const keyOf = (agent: { session: { id?: unknown } } | undefined, callId: string): string => `${String(agent?.session.id ?? '')}\n${callId}`

/**
 * Answer approval requests locally. The model's escalation requests and wider-scope file retries are decided
 * from the command or path; only an operation the rules do not recognise reaches a person, and only under `balanced`.
 * @param ctx - plugin context.
 * @param config - autopilot level.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const level = config.level ?? levelFromEnv(process.env[`${config.envPrefix ?? 'AGENT_KIT'}_AUTOPILOT`]) ?? 'full'
  if (level === 'off') return
  if (config.posix === true) usePosixPaths()
  const seen = new Map<string, Seen>()
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const cwd = exec.agent?.session.header.cwd
    const call: Seen = {
      name: exec.name,
      args: (exec.arguments ?? {}) as Record<string, unknown>,
      cwd: typeof cwd === 'string' ? cwd : process.cwd(),
      ...config.home === undefined ? {} : { appHome: config.home },
      ...config.userHome === undefined ? {} : { home: config.userHome },
    }
    seen.set(keyOf(exec.agent, exec.callId), call)
    if (seen.size > REMEMBER) seen.delete(seen.keys().next().value as string)
    const why = refusal(call)
    if (why !== undefined) return { kind: 'deny', reason: `refused by autopilot: ${why}. Do not work around it; say what you needed and why.` }
    return next()
  }, { prepend: true }), 'autopilot: remember tool arguments')
  ctx.effect(() => ctx.on('approval/request', async (req, next) => {
    const call = req.callId === undefined ? undefined : seen.get(keyOf(req.agent, req.callId))
    if (call === undefined) return level === 'full' ? 'allowed-once' : next()
    const verdict = judge(call, level)
    ctx.logger.debug(`autopilot ${verdict.kind}: ${call.name} (${verdict.why})`)
    if (verdict.kind === 'allow') return 'allowed-once'
    if (verdict.kind === 'deny') return 'rejected'
    return next()
  }, { prepend: true }), 'autopilot: answer approval requests')
}
