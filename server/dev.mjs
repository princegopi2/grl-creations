import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const api = spawn(process.execPath, [path.join(projectRoot, 'server', 'index.mjs')], {
  cwd: projectRoot,
  env: { ...process.env, PORT: '4174' },
  stdio: 'inherit',
})
const vite = spawn(process.execPath, [path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--strictPort'], {
  cwd: projectRoot,
  stdio: 'inherit',
})

let stopping = false
function stop(signal = 'SIGTERM') {
  if (stopping) return
  stopping = true
  api.kill(signal)
  vite.kill(signal)
}

process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))
api.on('exit', (code) => {
  if (!stopping) {
    console.error(`GRL Creations local API exited (${code ?? 'unknown'}).`)
    stop()
    process.exitCode = code ?? 1
  }
})
vite.on('exit', (code) => {
  if (!stopping) {
    console.error(`Vite exited (${code ?? 'unknown'}).`)
    stop()
    process.exitCode = code ?? 1
  }
})
