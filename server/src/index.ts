import { LEON_PROFILE_NAME } from '@/leon-roots'
import { setLinuxProcessName } from '@@/bridges/runtime/nodejs/process-name.js'

const title = `leon-${LEON_PROFILE_NAME}`

// Linux process monitors can cache the first name they see while the server loads.
setLinuxProcessName(title)
const { bootstrap } = await import('./server')
void bootstrap(title)
