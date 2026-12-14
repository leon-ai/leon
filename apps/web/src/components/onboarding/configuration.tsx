export const CONFIGURATION_STEPS = [
  { id: 'download', label: 'Server', message: 'I’m downloading my server...' },
  { id: 'verifying', label: 'Verification', message: 'I’m checking the download...' },
  { id: 'extracting', label: 'Unpacking', message: 'I’m unpacking my server...' },
  { id: 'provisioning', label: 'Runtimes', message: 'I’m getting the programs I need...' },
  { id: 'prepare', label: 'Profile', message: 'I’m setting myself up on your computer...' },
  { id: 'vibes', label: 'Vibes', message: 'I’m getting the artwork for your space...' },
  { id: 'tools', label: 'Tools and skills', message: 'I’m preparing my tools and skills...' },
  { id: 'start', label: 'Startup', message: 'I’m starting my server...' },
  { id: 'model', label: 'Intelligence' },
  { id: 'ready', label: 'Ready' }
] as const

export type ConfigurationStep = typeof CONFIGURATION_STEPS[number]['id']
