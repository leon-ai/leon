import { app } from 'electron'
import { serveComputerUsePointer } from '../computer-use-pointer'

// This process has no application UI, navigation or access to the Desktop
// session. The parent's pipe closes even if the worker exits unexpectedly.
app.dock?.hide()
process.stdin.once('end', () => app.quit())
process.stdin.resume()
void app.whenReady().then(() => serveComputerUsePointer()).catch(() => app.quit())
