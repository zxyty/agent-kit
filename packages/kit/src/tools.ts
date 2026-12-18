/**
 * Tools of the application's own. `defineTool` is the runtime's, with what a tool of a many-session application
 * needs at hand: which session called it (`exec.sessionId`), and the way to end the turn (`exec.concludeTurn()`).
 */
import {
  defineTool as defineRuntimeTool,
  type DefineToolOptions, type InferArgs, type InferValue, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext, type ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'

/** What a running tool is told about its call. */
export interface KitToolContext extends ToolRunContext {
  /** The session whose model called the tool; undefined only for a call no session made. */
  readonly sessionId: string | undefined
}

/** `defineTool`'s options, with the call's context as {@link KitToolContext}. */
export type KitToolOptions<S extends ParameterSchemaSpec, O extends ValueSchemaSpec> = Omit<DefineToolOptions<S, O>, 'execute'> & {
  /**
   * Run one call. Return the value `output.schema` declares. Call `exec.concludeTurn()` to make this call the last
   * of the turn: the model is not asked again, and `ask()` settles with what was said so far (a tool that puts choices
   * in front of the person, whose answer comes back as the next message).
   */
  execute(args: InferArgs<S>, exec: KitToolContext): Promise<InferValue<NoInfer<O>>>
}

/** The session id of a call: the runtime's agent session behind it. */
export function sessionIdOf(exec: Pick<ToolRunContext, 'agent'>): string | undefined {
  const id = (exec.agent as { session?: { id?: unknown } } | undefined)?.session?.id
  return id === undefined ? undefined : String(id)
}

/**
 * Define a tool for `createKit({ tools })`.
 * @returns the runtime's tool definition.
 */
export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(options: KitToolOptions<S, O>): ToolDefinition {
  const run = options.execute
  return defineRuntimeTool<S, O>({
    ...options,
    execute: (args, exec) => run(args, withSessionId(exec)),
  } as DefineToolOptions<S, O>)
}

/** The runtime's context with `sessionId` read through to it; its methods stay bound to it. */
function withSessionId(exec: ToolRunContext): KitToolContext {
  const sessionId = sessionIdOf(exec)
  return new Proxy(exec, {
    get(target, key) {
      if (key === 'sessionId') return sessionId
      const value = Reflect.get(target, key, target)
      // methods run on the runtime's own object (concludeTurn knows its call by it); a frozen property must come back as
      // it is, or the proxy breaks its invariant (the runtime freezes the context once the call has ended)
      const own = Reflect.getOwnPropertyDescriptor(target, key)
      if (own !== undefined && own.configurable === false && own.writable === false) return value
      return typeof value === 'function' ? value.bind(target) : value
    },
    // a frozen object cannot be said to have a property it lacks
    has: (target, key) => (key === 'sessionId' && Object.isExtensible(target)) || Reflect.has(target, key),
  }) as KitToolContext
}

export type { ToolDefinition, ToolRunContext }
