import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { AbortError } from '../errors.js'
import {
  _resetSubagentLimitsForTest,
  acquireSubagentSlot,
  getMaxConcurrentSubagents,
  getMaxSubagentsPerSession,
  getSubagentLimitSnapshot,
  resetSubagentSessionCounters,
  runWithSubagentNestingScope,
  SubagentLimitError,
  type SubagentSlotLease,
} from '../subagentLimits.js'

const ENV_KEYS = [
  'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS',
  'CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION',
  'CLAUDE_CODE_DISABLE_SUBAGENT_LIMITS',
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  _resetSubagentLimitsForTest()
})

afterEach(() => {
  _resetSubagentLimitsForTest()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

async function expectReject(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('Expected promise to reject')
}

describe('subagentLimits defaults', () => {
  test('uses 20 concurrent and 200 per-session defaults', () => {
    expect(getMaxConcurrentSubagents()).toBe(20)
    expect(getMaxSubagentsPerSession()).toBe(200)
  })

  test('reads positive integer env overrides', () => {
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '3'
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = '7'
    expect(getMaxConcurrentSubagents()).toBe(3)
    expect(getMaxSubagentsPerSession()).toBe(7)
  })

  test('ignores invalid env overrides', () => {
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '0'
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = 'nope'
    expect(getMaxConcurrentSubagents()).toBe(20)
    expect(getMaxSubagentsPerSession()).toBe(200)
  })
})

describe('session spawn budget', () => {
  test('rejects spawns once the per-session cap is reached', async () => {
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = '2'
    ;(await acquireSubagentSlot()).release()
    ;(await acquireSubagentSlot()).release()

    const error = await expectReject(acquireSubagentSlot())
    expect(error).toBeInstanceOf(SubagentLimitError)
    expect(error.message).toContain('2 subagents')
    expect(error.message).toContain('CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION')
    expect(getSubagentLimitSnapshot().sessionSpawnCount).toBe(2)
  })

  test('nested spawns still count toward the session budget', async () => {
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = '2'
    const root = await acquireSubagentSlot()
    const nested: SubagentSlotLease = await runWithSubagentNestingScope(() =>
      acquireSubagentSlot(),
    )
    nested.release()
    root.release()

    expect(getSubagentLimitSnapshot().sessionSpawnCount).toBe(2)
    expect(await expectReject(acquireSubagentSlot())).toBeInstanceOf(
      SubagentLimitError,
    )
  })

  test('/clear-style reset restarts the session budget', async () => {
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = '1'
    ;(await acquireSubagentSlot()).release()
    expect(await expectReject(acquireSubagentSlot())).toBeInstanceOf(
      SubagentLimitError,
    )

    resetSubagentSessionCounters()
    const lease = await acquireSubagentSlot()
    lease.release()
    expect(getSubagentLimitSnapshot().sessionSpawnCount).toBe(1)
  })
})

describe('concurrency gate', () => {
  test('queues root spawns until a slot is released', async () => {
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '1'
    const first = await acquireSubagentSlot()

    let secondResolved = false
    const secondPromise = acquireSubagentSlot().then(lease => {
      secondResolved = true
      return lease
    })

    await new Promise(resolve => setTimeout(resolve, 5))
    expect(secondResolved).toBe(false)
    expect(getSubagentLimitSnapshot()).toMatchObject({
      activeRootAgents: 1,
      queuedRootAgents: 1,
    })

    first.release()
    const second = await secondPromise
    expect(secondResolved).toBe(true)
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(1)

    second.release()
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(0)
    expect(getSubagentLimitSnapshot().queuedRootAgents).toBe(0)
  })

  test('release is idempotent', async () => {
    const lease = await acquireSubagentSlot()
    lease.release()
    lease.release()
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(0)
  })

  test('nested spawns inherit the ancestor slot instead of queueing', async () => {
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '1'
    const root = await acquireSubagentSlot()

    const nested = await runWithSubagentNestingScope(async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      return acquireSubagentSlot()
    })

    expect(nested.nested).toBe(true)
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(1)
    expect(getSubagentLimitSnapshot().queuedRootAgents).toBe(0)

    nested.release()
    root.release()
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(0)
  })

  test('aborting while queued rejects and refunds the session count', async () => {
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '1'
    const first = await acquireSubagentSlot()

    const controller = new AbortController()
    const queued = acquireSubagentSlot(controller.signal)
    await new Promise(resolve => setTimeout(resolve, 1))
    expect(getSubagentLimitSnapshot().queuedRootAgents).toBe(1)

    controller.abort()
    const error = await expectReject(queued)
    expect(error).toBeInstanceOf(AbortError)
    expect(error.message).toContain('cancelled')
    expect(getSubagentLimitSnapshot().queuedRootAgents).toBe(0)
    expect(getSubagentLimitSnapshot().sessionSpawnCount).toBe(1)

    first.release()
    expect(getSubagentLimitSnapshot().activeRootAgents).toBe(0)
  })

  test('aborting before queueing rejects without consuming a spawn', async () => {
    const controller = new AbortController()
    controller.abort()
    const error = await expectReject(acquireSubagentSlot(controller.signal))
    expect(error).toBeInstanceOf(AbortError)
    expect(error.message).toContain('cancelled')
    expect(getSubagentLimitSnapshot().sessionSpawnCount).toBe(0)
  })
})

describe('kill switch', () => {
  test('CLAUDE_CODE_DISABLE_SUBAGENT_LIMITS bypasses both limits', async () => {
    process.env.CLAUDE_CODE_DISABLE_SUBAGENT_LIMITS = '1'
    process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '1'
    process.env.CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION = '1'

    const a = await acquireSubagentSlot()
    const b = await acquireSubagentSlot()
    a.release()
    b.release()

    expect(getSubagentLimitSnapshot()).toMatchObject({
      activeRootAgents: 0,
      sessionSpawnCount: 0,
    })
  })
})
