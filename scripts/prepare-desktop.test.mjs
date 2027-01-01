import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { test } from 'vitest'
import { buildTasks, parseMode, runParallel } from './prepare-desktop.mjs'

function memoryStream() {
  let text = ''
  return {
    write(chunk) { text += String(chunk) },
    toString() { return text },
  }
}

test('parseMode requires exactly one of --build or --dev', () => {
  assert.equal(parseMode(['--build']), 'build')
  assert.equal(parseMode(['--dev']), 'dev')
  assert.throws(() => parseMode([]), /missing required mode/)
  assert.throws(() => parseMode(['--build', '--dev']), /not both/)
  assert.throws(() => parseMode(['--unknown']), /unknown argument/)
})

test('buildTasks wires five parallel steps for build and honors TERMINALX_SKIP_PREBUILD_TSC', () => {
  const normal = buildTasks('build', { env: {}, repoRoot: '/repo', nodeExec: '/usr/bin/node', platform: 'darwin' })
  assert.equal(normal.after, null)
  assert.deepEqual(
    normal.parallel.map((task) => task.name),
    ['terminalx-launcher', 'agent-browser', 'computer-macos', 'local-runtime', 'frontend'],
  )
  assert.deepEqual(normal.parallel.find((task) => task.name === 'frontend').args, ['build'])

  const skippedTsc = buildTasks('build', {
    env: { TERMINALX_SKIP_PREBUILD_TSC: '1' },
    repoRoot: '/repo',
    nodeExec: '/usr/bin/node',
    platform: 'darwin',
  })
  assert.deepEqual(skippedTsc.parallel.find((task) => task.name === 'frontend').args, ['exec', 'vite', 'build'])
})

test('buildTasks wires four parallel native prep steps followed by pnpm dev in dev mode', () => {
  const dev = buildTasks('dev', { env: {}, repoRoot: '/repo', nodeExec: '/usr/bin/node', platform: 'darwin' })
  assert.deepEqual(
    dev.parallel.map((task) => task.name),
    ['terminalx-launcher', 'agent-browser', 'computer-macos', 'local-runtime'],
  )
  assert.ok(dev.parallel.find((task) => task.name === 'terminalx-launcher').args.includes('--dev'))
  assert.ok(dev.parallel.find((task) => task.name === 'computer-macos').args.includes('--dev'))
  assert.ok(dev.parallel.find((task) => task.name === 'local-runtime').args.includes('--dev'))
  assert.deepEqual(dev.after, { name: 'vite-dev', command: 'pnpm', args: ['dev'], shell: false })

  const winDev = buildTasks('dev', { env: {}, repoRoot: 'C:\\repo', nodeExec: 'node.exe', platform: 'win32' })
  assert.equal(winDev.after.shell, true)
})

test('runParallel overlaps independent tasks instead of running them serially', async () => {
  const out = memoryStream()
  const err = memoryStream()
  const sleepScript = 'setTimeout(() => { console.log(process.argv[1]); }, 150)'
  const tasks = ['one', 'two', 'three'].map((name) => ({
    name,
    command: process.execPath,
    args: ['-e', sleepScript, name],
    shell: false,
  }))

  const started = performance.now()
  const results = await runParallel(tasks, { stdout: out, stderr: err })
  const elapsedMs = performance.now() - started

  assert.equal(results.length, 3)
  assert.ok(results.every((result) => result.ok))
  // Three 150ms tasks run serially take >= 450ms; overlapped they finish well below 380ms.
  assert.ok(elapsedMs < 380, `expected parallel overlap (<380ms), took ${Math.round(elapsedMs)}ms`)
  assert.match(out.toString(), /one/)
  assert.match(out.toString(), /two/)
  assert.match(out.toString(), /three/)
  assert.equal(err.toString(), '')
})

test('runParallel propagates failures with exit code and buffered diagnostics', async () => {
  const out = memoryStream()
  const err = memoryStream()
  const tasks = [
    { name: 'ok-task', command: process.execPath, args: ['-e', 'console.log("fine")'], shell: false },
    { name: 'bad-task', command: process.execPath, args: ['-e', 'console.error("boom-reason"); process.exit(7)'], shell: false },
  ]

  await assert.rejects(
    runParallel(tasks, { stdout: out, stderr: err }),
    (error) => {
      assert.match(error.message, /bad-task/)
      assert.equal(error.exitCode, 7)
      assert.equal(error.failures.length, 1)
      return true
    },
  )
  assert.match(err.toString(), /bad-task failed \(exit 7/)
  assert.match(err.toString(), /boom-reason/)
})
