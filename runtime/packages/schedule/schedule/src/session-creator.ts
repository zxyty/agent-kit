import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Request to create (or reuse) the Session a scheduled task runs in. */
export interface SessionCreateRequest {
  /** Directory the Session owns. */
  readonly cwd?: string
  /** Identity of the new Session. */
  readonly sessionId?: SessionId
  /** Preset the Session runs; the configured default when omitted. */
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  readonly sessionId: SessionId
  readonly agentPreset?: string
}

/**
 * Session-creation seam of the schedule runtime. The face that owns sessions
 * (the terminal UI, a headless runner) provides it as `ctx.sessionController`.
 */
export interface SessionCreator {
  create(request: SessionCreateRequest): Promise<SessionCreateValue>
  /** Restore or find the live Agent of a Session; a stable failure is returned, not thrown. */
  resolveAgent(sessionId: SessionId): Promise<{ readonly agent: Agent } | { readonly error: Error }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionController: SessionCreator
  }
}
