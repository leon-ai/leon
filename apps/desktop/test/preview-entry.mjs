// Only the Windows preview ships this entry. Set the home before importing
// profile-aware modules, including the bundled Desktop runtime.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const { setupPorts } = await import(new URL('./setup-ports.js', import.meta.url).href)

process.env.LEON_HOME = path.join(homedir(), '.leon-preview')
process.env.LEON_PROFILE = 'first-run'
delete process.env.LEON_CODEBASE_PATH
delete process.env.LEON_DESKTOP_SERVER
delete process.env.LEON_RUNTIME_HOME
delete process.env.LEON_PROFILE_TOKEN
delete process.env.LEON_PY_TCP_SERVER_PORT

const { getProfilePaths, dotenv } = await import('../runtime/bootstrap-runtime.mjs')
const { dotEnv } = getProfilePaths()
await mkdir(path.dirname(dotEnv), { recursive: true })

// Keep the same ports across restarts, including an interrupted first install.
try {
  const [port, pythonPort] = await setupPorts()
  await writeFile(dotEnv, `LEON_PORT=${port}\nLEON_PY_TCP_SERVER_PORT=${pythonPort}\n`, { flag: 'wx', mode: 0o600 })
} catch (error) {
  if (error.code !== 'EEXIST') {
    throw error
  }
}
const { LEON_PORT } = dotenv.parse(await readFile(dotEnv))
if (!LEON_PORT) {
  throw new Error('Missing Windows preview port.')
}
process.env.LEON_PORT = LEON_PORT
await import(new URL('./main.js', import.meta.url).href)
