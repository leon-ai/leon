const RUNTIME_NAMES: Record<string, string> = { node: 'Node.js', python: 'Python' }

/**
 * Keep program names consistent in the compact launcher and onboarding plan.
 */
export function runtimeName(name: string): string {
  return RUNTIME_NAMES[name] ?? name
}
