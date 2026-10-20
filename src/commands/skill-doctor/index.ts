import type { Command } from '../../commands.js'

const skillDoctor = {
  type: 'local',
  name: 'skill-doctor',
  description:
    'Show which loaded skills go unused and what they cost in context',
  supportsNonInteractive: true,
  load: () => import('./skill-doctor.js'),
} satisfies Command

export default skillDoctor
