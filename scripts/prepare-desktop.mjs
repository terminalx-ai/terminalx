#!/usr/bin/env node
// Runs Tauri's independent pre-build / pre-dev preparation tasks concurrently.
// Each helper script writes to its own output directory, so running them in
// parallel avoids serializing native builds, sidecar staging, and frontend bundling.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const defaultRepoRoot = path.resolve(import.meta.dirname, '..')

export function parseMode(args) {
  let mode = null
  for (const arg of args) {
    if (arg === '--build' || arg === '--dev') {
      const next = arg.slice(2)
      if (mode && mode !== next) {
        throw new Error('prepare-desktop: specify either --build or --dev, not both')
      }
      mode = next
    } else {
      throw new Error(`prepare-desktop: unknown argument "${arg}"`)
    }
  }
  if (!mode) {
    throw new Error('prepare-desktop: missing required mode flag (--build or --dev)')
  }
  return mode
}

export function buildTasks(mode, {
  env = process.env,
  repoRoot = defaultRepoRoot,
  nodeExec = process.execPath,
  platform = process.platform,
} = {}) {
  if (mode !== 'build' && mode !== 'dev') {
    throw new Error(`prepare-desktop: unsupported mode "${mode}"`)
  }
  const script = (name) => path.join(repoRoot, 'scripts', name)
  const devFlag = mode === 'dev' ? ['--dev'] : []
  const parallel = [
    { name: 'terminalx-launcher', command: nodeExec, args: [script('build-terminalx-launcher.mjs'), ...devFlag], shell: false },
    { name: 'agent-browser', command: nodeExec, args: [script('ensure-agent-browser.mjs')], shell: false },
    { name: 'computer-macos', command: nodeExec, args: [script('build-computer-macos.mjs'), ...devFlag], shell: false },
    { name: 'local-runtime', command: nodeExec, args: [script('build-local-runtime.mjs'), ...devFlag], shell: false },
  ]
  if (mode === 'build') {
    // Allow release pipelines that already ran `tsc` at the pinned commit to
    // skip a duplicate typecheck while still producing the full Vite bundle.
    const frontendArgs = env.TERMINALX_SKIP_PREBUILD_TSC === '1'
      ? ['exec', 'vite', 'build']
      : ['build']
    parallel.push({
      name: 'frontend',
      command: 'pnpm',
      args: frontendArgs,
      shell: platform === 'win32',
    })
    return { parallel, after: null }
  }
  return {
    parallel,
    after: {
      name: 'vite-dev',
      command: 'pnpm',
      args: ['dev'],
      shell: platform === 'win32',
    },
  }
}

function flushTaskOutput(result, { stdout, stderr }) {
  const duration = `${Math.round(result.durationMs)}ms`
  if (result.ok) {
    const output = result.stdout.trimEnd()
    const errorOutput = result.stderr.trimEnd()
    if (output) stdout.write(`[prepare-desktop:${result.name}] (${duration})\n${output}\n`)
    if (errorOutput) stderr.write(`[prepare-desktop:${result.name}] stderr (${duration})\n${errorOutput}\n`)
    return
  }
  const reason = result.error
    ? result.error.message
    : result.signal
      ? `signal ${result.signal}`
      : `exit ${result.code}`
  stderr.write(`=== [prepare-desktop] ${result.name} failed (${reason}, ${duration}) ===\n`)
  if (result.stdout) stderr.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`)
  if (result.stderr) stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`)
}

export async function runParallel(tasks, {
  cwd = defaultRepoRoot,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const active = new Set()
  const forwardSignal = (signal) => {
    for (const child of active) {
      try { child.kill(signal) } catch {}
    }
  }
  process.on('SIGINT', forwardSignal)
  process.on('SIGTERM', forwardSignal)
  try {
    const results = await Promise.all(tasks.map((task) => new Promise((resolve) => {
      const started = performance.now()
      const stdoutChunks = []
      const stderrChunks = []
      let child
      try {
        child = spawn(task.command, task.args, {
          cwd,
          env,
          shell: Boolean(task.shell),
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        const result = {
          name: task.name,
          ok: false,
          code: 1,
          signal: null,
          error,
          stdout: '',
          stderr: '',
          durationMs: performance.now() - started,
        }
        flushTaskOutput(result, { stdout, stderr })
        resolve(result)
        return
      }
      active.add(child)
      child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk))
      child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))
      let settled = false
      const finish = ({ code = null, signal = null, error = null }) => {
        if (settled) return
        settled = true
        active.delete(child)
        const result = {
          name: task.name,
          ok: !error && !signal && code === 0,
          code,
          signal,
          error,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          durationMs: performance.now() - started,
        }
        flushTaskOutput(result, { stdout, stderr })
        resolve(result)
      }
      child.on('error', (error) => finish({ code: 1, error }))
      child.on('close', (code, signal) => finish({ code, signal }))
    })))

    const failures = results.filter((result) => !result.ok)
    if (failures.length > 0) {
      const names = failures.map((failure) => failure.name).join(', ')
      const err = new Error(`prepare-desktop: failed tasks: ${names}`)
      err.failures = failures
      err.exitCode = failures.find((failure) => typeof failure.code === 'number' && failure.code > 0)?.code ?? 1
      throw err
    }
    return results
  } finally {
    process.off('SIGINT', forwardSignal)
    process.off('SIGTERM', forwardSignal)
  }
}

export function runForeground(task, { cwd = defaultRepoRoot, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(task.command, task.args, {
      cwd,
      env,
      shell: Boolean(task.shell),
      stdio: 'inherit',
    })
    const forwardSignal = (signal) => {
      try { child.kill(signal) } catch {}
    }
    process.on('SIGINT', forwardSignal)
    process.on('SIGTERM', forwardSignal)
    const cleanup = () => {
      process.off('SIGINT', forwardSignal)
      process.off('SIGTERM', forwardSignal)
    }
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('close', (code, signal) => {
      cleanup()
      resolve({ code, signal })
    })
  })
}

export async function prepareDesktop(args = process.argv.slice(2), options = {}) {
  const mode = parseMode(args)
  const { parallel, after } = buildTasks(mode, options)
  const results = await runParallel(parallel, options)
  if (!after) return { mode, results, after: null }
  const afterResult = await runForeground(after, options)
  if (afterResult.signal) {
    const err = new Error(`prepare-desktop: ${after.name} terminated by signal ${afterResult.signal}`)
    err.signal = afterResult.signal
    throw err
  }
  if (afterResult.code !== 0) {
    const err = new Error(`prepare-desktop: ${after.name} exited with status ${afterResult.code ?? 1}`)
    err.exitCode = afterResult.code ?? 1
    throw err
  }
  return { mode, results, after: afterResult }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isDirectRun()) {
  prepareDesktop().catch((error) => {
    if (error?.signal) {
      process.kill(process.pid, error.signal)
    }
    console.error(error?.message ?? String(error))
    process.exit(error?.exitCode ?? 1)
  })
}
