import { describe, expect, test } from 'bun:test'
import type { Command, PromptCommand } from 'src/types/command.js'
import {
  buildSkillDoctorRows,
  formatSkillDoctorReport,
  type SkillUsageEntry,
} from '../skill-doctor.js'

function makeSkill(
  name: string,
  description: string,
  options: {
    source?: PromptCommand['source']
    whenToUse?: string
    loadedFrom?: Command['loadedFrom']
    userFacingName?: () => string
  } = {},
): Command {
  return {
    type: 'prompt',
    name,
    description,
    whenToUse: options.whenToUse,
    userFacingName: options.userFacingName,
    source: options.source ?? 'userSettings',
    loadedFrom: options.loadedFrom ?? 'skills',
    progressMessage: '',
    contentLength: 0,
    getPromptForCommand: async () => [],
  }
}

const NOW = Date.UTC(2026, 9, 21, 12, 0, 0)
const DAY = 24 * 60 * 60 * 1000

describe('buildSkillDoctorRows', () => {
  test('sorts by estimated context cost, then by name', () => {
    const skills = [
      makeSkill('short', 'tiny'),
      makeSkill('long', 'a much longer description that costs more tokens', {
        whenToUse: 'Use this when you need the expensive skill',
      }),
    ]

    const rows = buildSkillDoctorRows(skills, {})

    expect(rows[0]?.name).toBe('long')
    expect(rows[1]?.name).toBe('short')
    expect(rows[0]!.tokens).toBeGreaterThan(rows[1]!.tokens)
  })

  test('maps usage and leaves unused skills at zero', () => {
    const usage: Record<string, SkillUsageEntry> = {
      used: { usageCount: 7, lastUsedAt: NOW - 2 * DAY },
    }
    const rows = buildSkillDoctorRows(
      [makeSkill('used', 'desc'), makeSkill('unused', 'desc')],
      usage,
    )

    const used = rows.find(row => row.name === 'used')
    const unused = rows.find(row => row.name === 'unused')
    expect(used?.usageCount).toBe(7)
    expect(used?.lastUsedAt).toBe(NOW - 2 * DAY)
    expect(unused?.usageCount).toBe(0)
    expect(unused?.lastUsedAt).toBeUndefined()
  })

  test('finds usage recorded under the user-facing name', () => {
    const skill = makeSkill('narrator-ai-cli', 'desc', {
      userFacingName: () => 'narrator-ai',
    })
    const rows = buildSkillDoctorRows([skill], {
      'narrator-ai': { usageCount: 4, lastUsedAt: NOW },
    })

    expect(rows[0]?.name).toBe('narrator-ai')
    expect(rows[0]?.usageCount).toBe(4)
  })

  test('ignores local commands that are not prompt skills', () => {
    const localCommand: Command = {
      type: 'local',
      name: 'heapdump',
      description: 'not a skill',
      supportsNonInteractive: true,
      load: async () => ({ call: async () => ({ type: 'text', value: '' }) }),
    }

    expect(buildSkillDoctorRows([localCommand], {})).toEqual([])
  })

  test('labels sources', () => {
    const rows = buildSkillDoctorRows(
      [
        makeSkill('a', 'desc', { source: 'plugin' }),
        makeSkill('b', 'desc', { source: 'policySettings' }),
        makeSkill('c', 'desc', { source: 'projectSettings' }),
      ],
      {},
    )
    const byName = new Map(rows.map(row => [row.name, row.source]))

    expect(byName.get('a')).toBe('plugin')
    expect(byName.get('b')).toBe('managed')
    expect(byName.get('c')).toBe('project')
  })
})

describe('formatSkillDoctorReport', () => {
  test('reports totals and never-used skills', () => {
    const rows = buildSkillDoctorRows(
      [
        makeSkill('used', 'desc'),
        makeSkill('unused-one', 'desc'),
        makeSkill('unused-two', 'desc'),
      ],
      { used: { usageCount: 3, lastUsedAt: NOW - DAY } },
    )

    const report = formatSkillDoctorReport(rows, NOW)

    expect(report).toContain('3 skills')
    expect(report).toContain('Never used: 2 skills')
    expect(report).toContain('unused-one, unused-two')
    expect(report).toContain('1d ago')
    expect(report).toContain('never')
  })

  test('says so when every skill has been used', () => {
    const rows = buildSkillDoctorRows([makeSkill('used', 'desc')], {
      used: { usageCount: 1, lastUsedAt: NOW },
    })

    expect(formatSkillDoctorReport(rows, NOW)).toContain(
      'Every loaded skill has been used at least once.',
    )
  })

  test('caps the table and reports the remainder', () => {
    const skills = Array.from({ length: 30 }, (_, i) =>
      makeSkill(`skill-${i.toString().padStart(2, '0')}`, 'd'.repeat(40)),
    )
    const rows = buildSkillDoctorRows(skills, {})

    const report = formatSkillDoctorReport(rows, NOW)

    expect(report).toContain('… and 5 more skills')
    expect(report).toContain('skill-00')
    expect(report).not.toContain('skill-29')
  })

  test('caps the never-used name list', () => {
    const skills = Array.from({ length: 25 }, (_, i) =>
      makeSkill(`skill-${i.toString().padStart(2, '0')}`, 'desc'),
    )
    const rows = buildSkillDoctorRows(skills, {})

    const report = formatSkillDoctorReport(rows, NOW)
    const unusedLine = report
      .split('\n')
      .find(line => line.startsWith('  skill-00'))!

    expect(report).toContain('Never used: 25 skills')
    expect(unusedLine).toContain('skill-19')
    expect(unusedLine).not.toContain('skill-20')
    expect(unusedLine).toContain(', …')
  })

  test('uses singular wording for a single skill', () => {
    const rows = buildSkillDoctorRows([makeSkill('only', 'desc')], {})

    const report = formatSkillDoctorReport(rows, NOW)

    expect(report).toContain('1 skill,')
    expect(report).toContain('Never used: 1 skill,')
  })

  test('handles no loaded skills', () => {
    expect(formatSkillDoctorReport([], NOW)).toBe(
      'No model-visible skills are loaded in this session.',
    )
  })
})
