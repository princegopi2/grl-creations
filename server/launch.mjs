import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appUrl = 'http://127.0.0.1:5173'
const apiUrl = 'http://127.0.0.1:4174/api/health'

async function getServiceState() {
  try {
    const [web, api] = await Promise.all([
      fetch(appUrl, { signal: AbortSignal.timeout(1200) }),
      fetch(apiUrl, { signal: AbortSignal.timeout(1200) }),
    ])
    if (!web.ok || !api.ok) return 'stopped'
    const health = await api.json()
    if (health.ok !== true || health.storage !== 'local') return 'stopped'
    const generationDrafts = await fetch('http://127.0.0.1:4174/api/generation-drafts', { signal: AbortSignal.timeout(1200) })
    if (!generationDrafts.ok) return 'needs-update'
    const storage = await fetch('http://127.0.0.1:4174/api/storage', { signal: AbortSignal.timeout(1200) })
    return storage.ok ? 'ready' : 'needs-update'
  } catch {
    return 'stopped'
  }
}

function openBrowser() {
  const command = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', appUrl] : [appUrl]
  const browser = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
  browser.unref()
}

const currentState = await getServiceState()
if (currentState === 'ready') {
  console.log('GRL Creations is already running. Opening it in your browser.')
  openBrowser()
  process.exit(0)
}
if (currentState === 'needs-update') {
  console.log('GRL Creations is running, but its local service needs updating.')
  console.log('When no upload is running, press Ctrl+C in the other GRL Creations terminal, then double-click Start GRL Creations.bat again.')
  process.exit(1)
}

console.log('Starting GRL Creations. Leave this window open while you use the app.')
const service = spawn(process.execPath, [path.join(projectRoot, 'server', 'dev.mjs')], {
  cwd: projectRoot,
  env: process.env,
  stdio: 'inherit',
})

let serviceExited = false
let serviceCode = null
let serviceError = null
const serviceDone = new Promise((resolve) => {
  service.once('exit', (code, signal) => {
    serviceExited = true
    serviceCode = code
    resolve({ code, signal })
  })
  service.once('error', (error) => {
    serviceExited = true
    serviceError = error
    resolve({ error })
  })
})
const stopService = (signal) => {
  if (!serviceExited) service.kill(signal)
}
process.on('SIGINT', () => stopService('SIGINT'))
process.on('SIGTERM', () => stopService('SIGTERM'))

let ready = false
const startupDeadline = Date.now() + 30_000
while (!serviceExited && Date.now() < startupDeadline) {
  ready = (await getServiceState()) === 'ready'
  if (ready) {
    console.log(`GRL Creations is ready at ${appUrl}`)
    openBrowser()
    break
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
}

if (!serviceExited && !ready) {
  console.error('GRL Creations did not start within 30 seconds. Check the messages above, then close this window and try again.')
  service.kill('SIGINT')
  await serviceDone
  process.exitCode = 1
} else if (serviceExited) {
  console.error(`GRL Creations stopped before it was ready (${serviceError?.message ?? serviceCode ?? 'unknown exit code'}).`)
  process.exitCode = serviceCode ?? 1
} else {
  const result = await serviceDone
  process.exitCode = result.code ?? (result.signal || result.error ? 1 : 0)
}
