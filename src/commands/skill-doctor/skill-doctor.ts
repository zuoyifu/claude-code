import { getProjectRoot } from '../../bootstrap/state.js'
import { getSkillToolCommands } from '../../commands.js'
import { estimateSkillFrontmatterTokens } from '../../skills/loadSkillsDir.js'
import type { Command, LocalCommandCall } from '../../types/command.js'
import { getCommandName } from '../../types/command.js'
import { getGlobalConfig } from '../../utils/config.js'
import { getSettingSourceName } from '../../utils/settings/constants.js'

const MAX_ROWS = 25
const MAX_UNUSED_NAMES = 20

export type SkillUsageEntry = {
  usageCount: number
  lastUsedAt: number
}

export type SkillDoctorRow = {
  name: string
  source: string
  tokens: number
  usageCount: number
  lastUsedAt?: number
}

function getSourceLabel(cmd: Command & { type: 'prompt' }): string {
  if (
    cmd.source === 'plugin' ||
    cmd.source === 'mcp' ||
    cmd.source === 'bundled'
  ) {
    return cmd.source
  }
  if (cmd.source === 'builtin') {
    return 'builtin'
  }
  return getSettingSourceName(cmd.source)
}

function formatCount(value: number): string {
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function skillCount(count: number): string {
  return `${count} ${count === 1 ? 'skill' : 'skills'}`
}

function formatLastUsed(lastUsedAt: number | undefined, now: number): string {
  if (lastUsedAt === undefined) return 'never'
  const days = Math.floor((now - lastUsedAt) / (1000 * 60 * 60 * 24))
  if (days <= 0) return 'today'
  if (days === 1) return '1d ago'
  return `${days}d ago`
}

/**
 * Builds the report rows from the commands visible to the model.
 * Pure so the sorting/filtering can be tested without loading real skills.
 */
export function buildSkillDoctorRows(
  skills: Command[],
  usage: Record<string, SkillUsageEntry>,
): SkillDoctorRow[] {
  return skills
    .filter((cmd): cmd is Command & { type: 'prompt' } => cmd.type === 'prompt')
    .map(cmd => {
      // Usage is recorded under the name the user invoked, which may be the
      // user-facing alias rather than the skill directory name.
      const entry = usage[cmd.name] ?? usage[getCommandName(cmd)]
      return {
        name: getCommandName(cmd),
        source: getSourceLabel(cmd),
        tokens: estimateSkillFrontmatterTokens(cmd),
        usageCount: entry?.usageCount ?? 0,
        lastUsedAt: entry?.lastUsedAt,
      }
    })
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
}

export function formatSkillDoctorReport(
  rows: SkillDoctorRow[],
  now: number = Date.now(),
): string {
  if (rows.length === 0) {
    return 'No model-visible skills are loaded in this session.'
  }

  const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0)
  const unused = rows.filter(row => row.usageCount === 0)
  const unusedTokens = unused.reduce((sum, row) => sum + row.tokens, 0)
  const lines: string[] = []

  lines.push(
    `Skill context report — ${skillCount(rows.length)}, ~${formatCount(totalTokens)} tokens in the system prompt listing`,
  )
  lines.push(
    'Half of these tokens are the skill name/description/whenToUse that the model sees before any skill is loaded.',
  )
  lines.push('')
  lines.push('TOKENS  USES     LAST USED  SOURCE   SKILL')

  const shown = rows.slice(0, MAX_ROWS)
  for (const row of shown) {
    lines.push(
      `${formatCount(row.tokens).padStart(6)}  ${String(row.usageCount).padStart(4)}x  ${formatLastUsed(row.lastUsedAt, now).padEnd(9)}  ${row.source.padEnd(8)} ${row.name}`,
    )
  }

  if (rows.length > shown.length) {
    const hidden = rows.length - shown.length
    lines.push(`… and ${hidden} more ${hidden === 1 ? 'skill' : 'skills'}`)
  }

  lines.push('')
  if (unused.length === 0) {
    lines.push('Every loaded skill has been used at least once.')
  } else {
    const share =
      totalTokens === 0 ? 0 : Math.round((unusedTokens / totalTokens) * 100)
    lines.push(
      `Never used: ${skillCount(unused.length)}, ~${formatCount(unusedTokens)} tokens (${share}% of the listing)`,
    )
    const names = unused.slice(0, MAX_UNUSED_NAMES).map(row => row.name)
    const suffix = unused.length > names.length ? ', …' : ''
    lines.push(`  ${names.join(', ')}${suffix}`)
    lines.push(
      "Remove or disable skills you do not use to cut every request's prompt cost.",
    )
  }

  return lines.join('\n')
}

export const call: LocalCommandCall = async () => {
  const skills = await getSkillToolCommands(getProjectRoot())
  const rows = buildSkillDoctorRows(skills, getGlobalConfig().skillUsage ?? {})
  return { type: 'text', value: formatSkillDoctorReport(rows) }
}
