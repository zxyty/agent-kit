import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  boot, createRuntimeResolution, initProfile, loadOptionalPatches, loadProfileDirectory, PluginPackages, readProfilePatches,
  resolveProfileDir, type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { writeFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Config as AutopilotConfig } from '@zxyty/agent-kit-autopilot'
import type { Config as EvidenceConfig } from '@zxyty/agent-kit-evidence'
import { loadServicePlan, type ServicePlan } from './services.ts'
import { DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { cacheRoots } from './caches.ts'
import { configure, identity, type IdentityOptions } from './identity.ts'

type PatchOptions = NonNullable<ReturnType<typeof loadOptionalPatches>>[number]

const CONFIG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'config')

/**
 * Skill folders of the person's other tools, read as they are: the project's `.<name>/skills`, `.claude/skills` and `.cursor/skills`,
 * then their own `<home>/skills`, `~/.claude/skills` and `~/.cursor/skills`. Cursor's built-in `skills-cursor` is
 * left out: those belong to Cursor's own product.
 * @param home - the home directory.
 * @returns the folders, nearest first; a missing one is simply empty.
 */
export function foreignSkillDirs(home: string = homedir()): { path: string; source: string; project?: boolean }[] {
  const { name, home: own } = identity()
  return [
    { path: join(`.${name}`, 'skills'), source: `project-${name}`, project: true },
    { path: join('.claude', 'skills'), source: 'project-claude', project: true },
    { path: join('.cursor', 'skills'), source: 'project-cursor', project: true },
    { path: join(own, 'skills'), source: `user-${name}` },
    { path: join(home, '.claude', 'skills'), source: 'user-claude' },
    { path: join(home, '.cursor', 'skills'), source: 'user-cursor' },
  ]
}

/** Options of one in-process start. */
export interface StartOptions {
  /** Who the application is; the same as calling `configure` first. */
  readonly identity?: IdentityOptions
  /**
   * The first line of the system prompt: who the model is told it is. `{{model}}` is replaced by the model's name.
   * Default: the harness's own ("a coding agent powered by the {{model}} model").
   */
  readonly persona?: string
  /** Folders of the skills the application ships (each holds `<skill>/SKILL.md`). Default: none. */
  readonly skillDirs?: readonly string[]
  /** Also read the skills already written for this application's folders, Claude Code and Cursor (`foreignSkillDirs`). Default: yes. */
  readonly foreignSkills?: boolean
  /** The kit's optional plugins: each is on unless set to `false`; an object configures it. */
  readonly plugins?: {
    readonly autopilot?: false | Omit<AutopilotConfig, 'home' | 'envPrefix'>
    readonly memory?: boolean
    readonly evidence?: false | Omit<EvidenceConfig, 'home' | 'envPrefix'>
    readonly search?: boolean
  }
  /** Tools of the application's own, registered beside the built-in ones (make them with `defineTool`). */
  readonly tools?: readonly ToolDefinition[]
  /** Patch files (YAML) mounted after the kit's composition: disable, configure or add plugin rows. */
  readonly patches?: readonly string[]
  /** The saved services as routes; read from `<home>/services.json` when not given. */
  readonly services?: ServicePlan
  /** Called with the host context before any row mounts, to provide services such as `sessionController`. */
  readonly prepare?: (ctx: Context) => Promise<void> | void
  /**
   * Boot as this profile, so that plugins can be installed, removed and swapped in while running. The profile
   * lives in `<DSH_HOME>/profiles/<name>`; without one the composition is fixed for the life of the process.
   */
  readonly profile?: string
}

/** The rows of the kit's own plugins, configured with the application's identity. */
function pluginRows(plugins: NonNullable<StartOptions['plugins']>, plan: ServicePlan): unknown[] {
  const { name, home, envPrefix } = identity()
  const on = (value: unknown): boolean => value !== false
  const objectOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {})
  return [
    ...on(plugins.autopilot) ? [{ id: 'autopilot', name: '@zxyty/agent-kit-autopilot', config: { ...objectOf(plugins.autopilot), home, envPrefix } }] : [],
    ...on(plugins.memory) ? [{ id: 'memory', name: '@zxyty/agent-kit-memory', config: { name, home, envPrefix } }] : [],
    ...on(plugins.evidence) ? [{ id: 'evidence', name: '@zxyty/agent-kit-evidence', config: { ...objectOf(plugins.evidence), home, envPrefix } }] : [],
    // web_search follows the service the conversation is on
    ...on(plugins.search) ? [{ id: 'kit-search', name: '@zxyty/agent-kit-search', config: { services: plan.search, claimed: plan.claimed, envPrefix } }] : [],
  ]
}

/**
 * Start the whole runtime inside this process.
 * The runtime's data directory defaults to `<home>/runtime` and is overridden by `DSH_HOME`.
 * @param options - who the application is, what it adds, and host preparation.
 * @returns the settled root context; dispose it with `ctx.fiber.dispose()`.
 */
export async function start(options: StartOptions = {}): Promise<Context> {
  if (options.identity !== undefined) configure(options.identity)
  const { name: NAME, home } = identity()
  const plan = options.services ?? loadServicePlan()
  process.env.DSH_HOME ??= join(home, 'runtime')
  // package caches are writable besides the project; the row's other settings are restated, an override replaces them
  const confinement = { id: 'sandbox-policy', config: { mode: process.env.DSH_PERMISSION_MODE ?? 'workspace-write', workspaceRoot: process.cwd(), additionalWritableRoots: cacheRoots() } }
  // the application's own skills in place of the runtime's (its doc skill documents the runtime, not the application),
  // and the skills already written for Claude Code and Cursor, read where they are, so none is set up twice
  const skills = { id: 'skill-filesystem', config: { customSkillDirs: [...options.skillDirs ?? []], extraSkillDirs: options.foreignSkills === false ? [] : foreignSkillDirs() } }
  // who the model is told it is: the application, not the harness underneath
  const persona = { id: 'system-prompt', config: { includeHarnessIdentity: false, personaPrefix: options.persona ?? 'You are a coding agent powered by the {{model}} model.' } }
  const plugins = pluginRows(options.plugins ?? {}, plan)
  const own = [
    ...plugins.length === 0 ? [] : [{ insert: plugins }],
    // the kit's search replaces the harness's; without it the harness's DeepSeek search is back
    ...options.plugins?.search === false ? [{ id: 'web-search-deepseek', disabled: false }, { id: 'web', config: { fetchProvider: 'http' } }] : [],
    // The person's own providers: one row each, after the base composition so a saved service can replace a built-in route.
    ...plan.rows.length === 0 ? [] : [{ insert: plan.rows }],
  ]
  const files = [join(CONFIG_DIR, 'base.patch.yml'), join(CONFIG_DIR, 'kit.patch.yml')]
  const prepare = async (ctx: Context): Promise<void> => {
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
      // The keys written in services.json live only here, under made-up names: not in process.env, so no child process inherits them.
      { source: 'process', values: { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)), ...plan.secrets } },
    ]))
    await options.prepare?.(ctx)
  }
  const tools = options.tools ?? []
  const withTools = async (host: Context): Promise<Context> => {
    if (tools.length > 0) {
      // once the tool registry is there; awaiting the fiber settles when they are registered
      await host.inject(['tools'], (ctx: Context) => {
        for (const tool of tools) ctx.effect(() => (ctx as any).tools.register(tool), `tool ${tool.name}`)
      })
    }
    return host
  }
  const load = (file: string): PatchOptions[] => loadOptionalPatches(NAME, file) ?? []
  if (options.profile === undefined) {
    const patches = [
      ...files.flatMap(load),
      persona as unknown as PatchOptions,
      confinement as unknown as PatchOptions,
      skills as unknown as PatchOptions,
      ...own as unknown as PatchOptions[],
      ...(options.patches ?? []).flatMap(load),
    ]
    return withTools(await boot(NAME, join(CONFIG_DIR, 'root.yml'), patches, prepare, import.meta.url))
  }

  const dir = resolveProfileDir(options.profile, process.env.DSH_HOME)
  initProfile(dir, [])
  // A change of plugins composes the application again from files, so what this start worked out has to be in files
  // too. They hold no key: services name their keys by variables that exist only in this process.
  const generated = (name: string, patches: readonly unknown[]): string => {
    const file = join(dir, name)
    writeFileSync(file, `${JSON.stringify(patches, null, 2)}\n`, { mode: 0o600 })
    return file
  }
  const overlayPaths = [
    ...files,
    generated(`${NAME}-confinement.yml`, [persona, confinement, skills]),
    generated(`${NAME}-services.yml`, own),
    ...options.patches ?? [],
  ]
  const root = join(dir, 'cordis.yml')
  writeFileSync(root, '[]\n')
  const installAnchor = join(CONFIG_DIR, '..', 'package.json')
  const profile = loadProfileDirectory(NAME, dir, installAnchor)
  const resolution = await createRuntimeResolution({ installAnchor, profile })
  const context: ProfileContext = {
    name: options.profile, dir, patchPath: profile.patchPath, installAnchor, cwd: process.cwd(), home: process.env.DSH_HOME,
    startedBundles: profile.layers.map(layer => layer.packageName), overlayPaths, telemetryDisabledEnv: undefined,
  }
  // plugin changes are applied only once the application says it started
  const waiting = new Set<() => void>()
  let ready = false
  const host = await boot(NAME, root, readProfilePatches(NAME, context, profile), async (ctx) => {
    ctx.provide('profileContext', context)
    ctx.provide('appReady', {
      onReady(listener: () => void) {
        if (ready) listener()
        else waiting.add(listener)
        return () => { waiting.delete(listener) }
      },
    })
    await prepare(ctx)
    await ctx.plugin(PluginPackages, { resolution })
  })
  ready = true
  for (const listener of [...waiting]) listener()
  return withTools(host)
}
