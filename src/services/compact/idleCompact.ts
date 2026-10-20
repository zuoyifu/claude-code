/**
 * Idle compaction: while the user is away, compact a large conversation
 * shortly before the server-side prompt cache (1h TTL) expires, so the next
 * message does not reprocess the entire prefix at full price.
 *
 * The trigger is wall-clock idle time rather than the context-window
 * autocompact threshold. A 200K-token conversation is worth compacting even
 * on a 1M-token window once the cache is cold; the query loop would keep it
 * while the user is active because the cached prefix is still cheap.
 *
 * The config is read from settings.json (`idleCompaction: false`), the
 * `/config` row (GlobalConfig), or DISABLE_IDLE_COMPACT. Token and time
 * thresholds are env-tunable so tests do not need to wait ~54 minutes.
 */

import { getGlobalConfig } from '../../utils/config.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { formatTokens } from '../../utils/format.js'
import { getInitialSettings } from '../../utils/settings/settings.js'

export const DEFAULT_IDLE_COMPACT_MIN_TOKENS = 200_000
// Fire six minutes before the one-hour prompt-cache TTL expires, leaving the
// summary request itself on a cached prefix.
export const DEFAULT_IDLE_COMPACT_AFTER_MINUTES = 54
export const IDLE_COMPACT_DISABLE_HINT =
  'Turn this off with /config → Idle compaction, or "idleCompaction": false in settings.json.'

export type IdleCompactConfig = {
  enabled: boolean
  minTokens: number
  idleThresholdMs: number
}

export type IdleCompactSources = {
  /** `idleCompaction` from settings.json. false wins over everything. */
  settingsValue?: unknown
  /** `idleCompaction` from the global config written by /config. */
  globalValue?: unknown
}

export type IdleCompactConditions = {
  idleMs: number
  tokenCount: number
  messageCount: number
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Pure resolver: takes the already-read config values so callers (and tests)
 * do not depend on disk state.
 */
export function resolveIdleCompactConfig(
  sources: IdleCompactSources,
  env: NodeJS.ProcessEnv = process.env,
): IdleCompactConfig {
  return {
    enabled:
      sources.settingsValue !== false &&
      sources.globalValue !== false &&
      !isEnvTruthy(env.DISABLE_IDLE_COMPACT),
    minTokens: parsePositiveInt(
      env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS,
      DEFAULT_IDLE_COMPACT_MIN_TOKENS,
    ),
    idleThresholdMs:
      parsePositiveInt(
        env.CLAUDE_CODE_IDLE_COMPACT_AFTER_MINUTES,
        DEFAULT_IDLE_COMPACT_AFTER_MINUTES,
      ) * 60_000,
  }
}

export function getIdleCompactConfig(): IdleCompactConfig {
  const settings = getInitialSettings() as {
    idleCompaction?: unknown
  }
  return resolveIdleCompactConfig({
    settingsValue: settings.idleCompaction,
    globalValue: getGlobalConfig().idleCompaction,
  })
}

/**
 * Pure decision: idle long enough AND large enough to be worth compacting.
 * The caller is responsible for the "no turn in flight" preconditions.
 */
export function shouldIdleCompact(
  config: IdleCompactConfig,
  conditions: IdleCompactConditions,
): boolean {
  if (!config.enabled) return false
  if (conditions.messageCount <= 0) return false
  if (conditions.idleMs < config.idleThresholdMs) return false
  return conditions.tokenCount >= config.minTokens
}

export function formatIdleCompactNotice(
  preCompactTokens: number,
  postCompactTokens: number,
): string {
  return `Idle compaction: ${formatTokens(preCompactTokens)} → ${formatTokens(postCompactTokens)} tokens. ${IDLE_COMPACT_DISABLE_HINT}`
}
