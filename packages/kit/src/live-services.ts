/**
 * The person's model services while the application runs: one connected, changed or removed takes effect in the
 * conversations that are open, without starting anything again.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { catalogModels } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ProviderRow, ServicePlan } from './services.ts'

/** What of the loader's composition is used here (vendor/loader: Entry and EntryGroup). */
interface Row { id: string; [key: string]: unknown }
interface Rows { data: Row[]; create(row: Row): Promise<unknown>; remove(id: string): void }
interface Loader { entries(): Iterable<{ options: Row; parent: Rows }>; await(): Promise<void> }

interface Live { plan: ServicePlan; last: Promise<void>; readonly keep?: (plan: ServicePlan) => void }
const running = new WeakMap<Context, Live>()

/**
 * The services an application starts with; `useServices` changes them.
 * @param keep - writes them where the application is composed from again, if it is.
 */
export function liveServices(ctx: Context, plan: ServicePlan, keep?: (plan: ServicePlan) => void): { readonly plan: ServicePlan } {
  const live: Live = { plan, last: Promise.resolve(), ...keep === undefined ? {} : { keep } }
  running.set(ctx, live)
  return live
}

/** The environment as it was at the start, with the keys of the services as they are now. */
export function withKeys(environment: LaunchEnvironmentSnapshot, live: { readonly plan: ServicePlan }): LaunchEnvironmentSnapshot {
  const key = (name: string): { value: string; source: 'process' } | undefined =>
    Object.hasOwn(live.plan.secrets, name) ? { value: live.plan.secrets[name] as string, source: 'process' } : undefined
  return {
    get: name => key(name) ?? environment.get(name),
    getFrom: (name, sources) => (sources.includes('process') ? key(name) : undefined) ?? environment.getFrom(name, sources),
  }
}

const same = (a: ProviderRow | undefined, b: ProviderRow | undefined): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Take the services as they are now in a running application (`ctx`: what `start` returned). A service that did not
 * change is left alone; a request under way ends as it began. One that cannot be taken is left out, the others are
 * taken, and it is said (thrown) at the end; it is tried again the next time.
 * @returns whether anything changed.
 */
export async function useServices(ctx: Context, plan: ServicePlan): Promise<boolean> {
  const live = running.get(ctx)
  if (live === undefined) throw new Error('useServices: not an application started by start()')
  let changed = false
  const turn = live.last.then(async () => {
    const before = live.plan
    changed = JSON.stringify([before.secrets, before.search, before.claimed]) !== JSON.stringify([plan.secrets, plan.search, plan.claimed])
    const had = new Map(before.rows.map(row => [row.id, row])), has = new Map(plan.rows.map(row => [row.id, row]))
    const gone = before.rows.filter(row => !has.has(row.id)), given = plan.rows.filter(row => !same(row, had.get(row.id)))
    // the keys first: a route may be asked for its models as soon as it is there
    live.plan = plan
    ;(ctx.get('kitSearch') as { use?(next: { services: ServicePlan['search']; claimed: ServicePlan['claimed'] }): void } | undefined)?.use?.({ services: plan.search, claimed: plan.claimed })
    live.keep?.(plan)
    if (gone.length === 0 && given.length === 0) return
    changed = true
    const loader = ctx.get('loader') as unknown as Loader
    const rows = [...loader.entries()].find(entry => entry.options.id === 'llm-pi-ai')?.parent
    if (rows === undefined) throw new Error('useServices: the application has no provider rows')
    // in the list itself, as a change of its file would be; nothing is written anywhere
    for (const row of gone) rows.remove(row.id)
    const refused: string[] = []
    for (const row of given) {
      const next = structuredClone(row) as unknown as Row
      const at = rows.data.findIndex(r => r.id === row.id)
      if (at < 0) rows.data.push(next)
      else rows.data[at] = next
      try { await rows.create(next) } catch (error) {
        rows.data = rows.data.filter(r => r !== next)
        refused.push(row.id)
        ctx.logger.error(error)
      }
    }
    await loader.await()
    if (refused.length === 0) return
    live.plan = { ...plan, rows: plan.rows.filter(row => !refused.includes(row.id)) }
    throw new Error(`not taken: ${refused.join(', ')}`)
  })
  live.last = turn.catch(() => {})
  await turn
  return changed
}

/** One model a service offers, before anything runs. */
export interface PlannedModel { readonly provider: string; readonly service: string; readonly id: string; readonly name: string }

/** The models the services offer, as the running application will list them. */
export function plannedModels(plan: ServicePlan): PlannedModel[] {
  return plan.rows.flatMap(({ config }) => {
    const models = config.models ?? [...catalogModels(config.provider).values()]
    return models.map(m => ({ provider: config.provider, service: config.displayName, id: m.id, name: m.name }))
  })
}
