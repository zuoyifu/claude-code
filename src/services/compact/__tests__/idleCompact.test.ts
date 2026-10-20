import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_IDLE_COMPACT_AFTER_MINUTES,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  formatIdleCompactNotice,
  IDLE_COMPACT_DISABLE_HINT,
  resolveIdleCompactConfig,
  shouldIdleCompact,
  type IdleCompactConfig,
} from '../idleCompact.js'

const MINUTE = 60_000

function config(overrides: Partial<IdleCompactConfig> = {}): IdleCompactConfig {
  return {
    enabled: true,
    minTokens: 100,
    idleThresholdMs: 10 * MINUTE,
    ...overrides,
  }
}

describe('resolveIdleCompactConfig', () => {
  test('defaults: enabled, 200K tokens, 54 minutes', () => {
    const resolved = resolveIdleCompactConfig({}, {})
    expect(resolved).toEqual({
      enabled: true,
      minTokens: DEFAULT_IDLE_COMPACT_MIN_TOKENS,
      idleThresholdMs: DEFAULT_IDLE_COMPACT_AFTER_MINUTES * MINUTE,
    })
  })

  test('env overrides token and time thresholds', () => {
    const resolved = resolveIdleCompactConfig(
      {},
      {
        CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '1000',
        CLAUDE_CODE_IDLE_COMPACT_AFTER_MINUTES: '5',
      },
    )
    expect(resolved.minTokens).toBe(1000)
    expect(resolved.idleThresholdMs).toBe(5 * MINUTE)
  })

  test('invalid or non-positive env values fall back to defaults', () => {
    const resolved = resolveIdleCompactConfig(
      {},
      {
        CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '0',
        CLAUDE_CODE_IDLE_COMPACT_AFTER_MINUTES: 'soon',
      },
    )
    expect(resolved.minTokens).toBe(DEFAULT_IDLE_COMPACT_MIN_TOKENS)
    expect(resolved.idleThresholdMs).toBe(
      DEFAULT_IDLE_COMPACT_AFTER_MINUTES * MINUTE,
    )
  })

  test('settings.json false disables idle compaction', () => {
    expect(resolveIdleCompactConfig({ settingsValue: false }, {}).enabled).toBe(
      false,
    )
  })

  test('/config false disables idle compaction', () => {
    expect(resolveIdleCompactConfig({ globalValue: false }, {}).enabled).toBe(
      false,
    )
  })

  test('DISABLE_IDLE_COMPACT env kill switch disables idle compaction', () => {
    expect(
      resolveIdleCompactConfig({}, { DISABLE_IDLE_COMPACT: '1' }).enabled,
    ).toBe(false)
  })

  test('explicit true keeps it enabled', () => {
    const resolved = resolveIdleCompactConfig(
      { settingsValue: true, globalValue: true },
      {},
    )
    expect(resolved.enabled).toBe(true)
  })
})

describe('shouldIdleCompact', () => {
  test('rejects when disabled', () => {
    expect(
      shouldIdleCompact(config({ enabled: false }), {
        idleMs: 60 * MINUTE,
        tokenCount: 1_000_000,
        messageCount: 10,
      }),
    ).toBe(false)
  })

  test('rejects an empty conversation', () => {
    expect(
      shouldIdleCompact(config(), {
        idleMs: 60 * MINUTE,
        tokenCount: 1_000_000,
        messageCount: 0,
      }),
    ).toBe(false)
  })

  test('rejects when idle below the threshold', () => {
    expect(
      shouldIdleCompact(config(), {
        idleMs: 9 * MINUTE,
        tokenCount: 1_000_000,
        messageCount: 10,
      }),
    ).toBe(false)
  })

  test('rejects when the conversation is below the token minimum', () => {
    expect(
      shouldIdleCompact(config(), {
        idleMs: 60 * MINUTE,
        tokenCount: 99,
        messageCount: 10,
      }),
    ).toBe(false)
  })

  test('fires when idle exactly at the threshold and tokens at the minimum', () => {
    expect(
      shouldIdleCompact(config(), {
        idleMs: 10 * MINUTE,
        tokenCount: 100,
        messageCount: 10,
      }),
    ).toBe(true)
  })

  test('fires when both conditions are comfortably exceeded', () => {
    expect(
      shouldIdleCompact(config(), {
        idleMs: 60 * MINUTE,
        tokenCount: 500_000,
        messageCount: 42,
      }),
    ).toBe(true)
  })
})

describe('formatIdleCompactNotice', () => {
  test('reports before/after token counts and the disable hint', () => {
    const notice = formatIdleCompactNotice(220_000, 12_000)
    expect(notice.startsWith('Idle compaction: ')).toBe(true)
    expect(notice).toContain('220k')
    expect(notice).toContain('12k')
    expect(notice).toContain('→')
    expect(notice).toContain(IDLE_COMPACT_DISABLE_HINT)
  })
})
