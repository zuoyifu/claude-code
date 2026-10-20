/**
 * Process-wide concurrency and per-session spawn caps for subagents.
 *
 * Every in-process subagent execution funnels through runAgent() (AgentTool
 * sync and background spawns, in-process teammates, workflow agents, skill
 * slash commands, resumed agents). The gate is therefore installed once, at
 * runAgent() entry, instead of at each call site.
 *
 * Nested subagents (an agent spawning its own child) inherit the ancestor's
 * concurrency slot but still consume the session budget. Without that, a
 * parent holding a slot while it synchronously waits for a child that can
 * never acquire one would deadlock the pool.
 *
 * Out-of-process (tmux) teammates are launched as separate CLI processes and
 * are not tracked here; their own process enforces its own counters.
 */

import { AsyncLocalStorage } from 'async_hooks'
import { isEnvTruthy } from './envUtils.js'
import { AbortError } from './errors.js'

export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 20
export const DEFAULT_MAX_SUBAGENTS_PER_SESSION = 200

const MAX_CONCURRENT_ENV = 'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS'
const MAX_PER_SESSION_ENV = 'CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION'
const DISABLE_LIMITS_ENV = 'CLAUDE_CODE_DISABLE_SUBAGENT_LIMITS'

export type SubagentSlotLease = {
  /** True when this lease inherited an ancestor's concurrency slot. */
  nested: boolean
  release: () => void
}

export type SubagentLimitSnapshot = {
  activeRootAgents: number
  queuedRootAgents: number
  sessionSpawnCount: number
  maxConcurrent: number
  maxPerSession: number
}

export class SubagentLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SubagentLimitError'
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function getMaxConcurrentSubagents(): number {
  return parsePositiveInt(
    process.env[MAX_CONCURRENT_ENV],
    DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  )
}

export function getMaxSubagentsPerSession(): number {
  return parsePositiveInt(
    process.env[MAX_PER_SESSION_ENV],
    DEFAULT_MAX_SUBAGENTS_PER_SESSION,
  )
}

function limitsDisabled(): boolean {
  return isEnvTruthy(process.env[DISABLE_LIMITS_ENV])
}

// Module-level state: one budget per CLI process (one interactive session).
let activeRootAgents = 0
let sessionSpawnCount = 0

type Waiter = {
  resolve: (lease: SubagentSlotLease) => void
  reject: (error: Error) => void
  cleanup: () => void
}

const waiters: Waiter[] = []

// Marks the async execution chain of a running subagent so nested spawns can
// be told apart from root spawns.
const nestingStorage = new AsyncLocalStorage<true>()

function makeRootLease(): SubagentSlotLease {
  let released = false
  return {
    nested: false,
    release: () => {
      if (released) return
      released = true
      releaseRootSlot()
    },
  }
}

function releaseRootSlot(): void {
  // Hand the slot straight to the next live waiter instead of decrementing
  // and waking it, so a burst of releases cannot overshoot the limit.
  while (waiters.length > 0) {
    const waiter = waiters.shift()!
    waiter.cleanup()
    waiter.resolve(makeRootLease())
    return
  }
  activeRootAgents = Math.max(0, activeRootAgents - 1)
}

const NOOP_LEASE: SubagentSlotLease = { nested: false, release: () => {} }

/**
 * Reserve a subagent slot. Resolves when the agent may start executing.
 * Rejects with SubagentLimitError once the session spawn budget is exhausted,
 * or with an AbortError-named error if `signal` aborts while queued.
 */
export async function acquireSubagentSlot(
  signal?: AbortSignal,
): Promise<SubagentSlotLease> {
  if (limitsDisabled()) return NOOP_LEASE

  const maxPerSession = getMaxSubagentsPerSession()
  if (sessionSpawnCount >= maxPerSession) {
    throw new SubagentLimitError(
      `Subagent limit reached: ${maxPerSession} subagents have already been spawned in this session. Run /clear or raise ${MAX_PER_SESSION_ENV} to continue.`,
    )
  }
  sessionSpawnCount++

  if (nestingStorage.getStore() === true) {
    return { nested: true, release: () => {} }
  }

  if (signal?.aborted) {
    sessionSpawnCount = Math.max(0, sessionSpawnCount - 1)
    throw new AbortError('Subagent spawn cancelled before it started')
  }

  if (activeRootAgents < getMaxConcurrentSubagents()) {
    activeRootAgents++
    return makeRootLease()
  }

  return new Promise<SubagentSlotLease>((resolve, reject) => {
    const onAbort = () => {
      const index = waiters.indexOf(waiter)
      if (index !== -1) waiters.splice(index, 1)
      sessionSpawnCount = Math.max(0, sessionSpawnCount - 1)
      reject(
        new AbortError(
          'Subagent spawn cancelled while waiting for a concurrency slot',
        ),
      )
    }
    const waiter: Waiter = {
      resolve,
      reject,
      cleanup: () => {
        if (signal) signal.removeEventListener('abort', onAbort)
      },
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    waiters.push(waiter)
  })
}

/**
 * Run `fn` with the nesting marker set, so spawns it initiates are treated as
 * nested rather than as new root agents. Used by the runAgent wrapper around
 * every step of the inner generator.
 */
export function runWithSubagentNestingScope<T>(fn: () => T): T {
  return nestingStorage.run(true, fn)
}

export function getSubagentLimitSnapshot(): SubagentLimitSnapshot {
  return {
    activeRootAgents,
    queuedRootAgents: waiters.length,
    sessionSpawnCount,
    maxConcurrent: getMaxConcurrentSubagents(),
    maxPerSession: getMaxSubagentsPerSession(),
  }
}

/**
 * /clear starts a new session; the spawn budget restarts with it. Active
 * agents preserved across /clear keep their slots until they finish.
 */
export function resetSubagentSessionCounters(): void {
  sessionSpawnCount = 0
}

/** Test-only: clear all module state, including queued waiters. */
export function _resetSubagentLimitsForTest(): void {
  activeRootAgents = 0
  sessionSpawnCount = 0
  const pending = waiters.splice(0, waiters.length)
  for (const waiter of pending) {
    waiter.cleanup()
    waiter.reject(new Error('Subagent limit state reset'))
  }
}
