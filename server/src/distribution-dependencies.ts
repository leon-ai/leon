import { reportSetupProgress } from '@@/scripts/setup/setup-progress'
import setupToolsDependencies from '@@/scripts/setup/setup-tools-dependencies'
import setupSkills from '@@/scripts/setup/setup-skills/setup-skills'

// Only the staged version can change while the owner is still using the active server.
function progress(label: string): void {
  reportSetupProgress({ phase: 'task', id: 'dependencies', label })
}

await setupToolsDependencies(progress, { staging: true })
await setupSkills(progress, { staging: true })
