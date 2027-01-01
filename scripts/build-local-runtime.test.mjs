import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import {
  buildPlan,
  cargoArtifact,
  cargoArtifacts,
  cargoBuildArgs,
  isRuntimeFresh,
  runWithRetry,
  runtimeStampPath,
  sha256File,
  writeRuntimeStamp,
} from './build-local-runtime.mjs'

const host = 'aarch64-apple-darwin'

test('Tauri target and debug mode override host build defaults', () => {
  const plan = buildPlan([], { TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_DEBUG: 'true' }, host)
  assert.deepEqual(plan.targets, ['x86_64-apple-darwin'])
  assert.equal(plan.profile, 'dev')
  assert.throws(() => buildPlan(['--target', host], { TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_PLATFORM: 'darwin' }, host), /match the Tauri target/)
})

test('universal builds require both slices and explicit custom profiles survive', () => {
  const plan = buildPlan(['--target', 'universal-apple-darwin', '--profile', 'test-runtime'], {}, host)
  assert.deepEqual(plan.targets, [host, 'x86_64-apple-darwin'])
  assert.equal(plan.profile, 'test-runtime')
  assert.throws(() => buildPlan(['--profile', 'test-runtime'], { TAURI_ENV_DEBUG: 'false' }, host), /match the Tauri build profile/)
})

test('production cannot silently fall back to an ad-hoc signature', () => {
  assert.throws(() => buildPlan([], { TERMINALX_MAC_RELEASE: '1' }, host), /ad-hoc/)
  assert.equal(buildPlan([], { TERMINALX_MAC_RELEASE: '1', APPLE_SIGNING_IDENTITY: 'fixture-certificate' }, host).identity, 'fixture-certificate')
  assert.match(buildPlan(['--dev'], {}, host).identifier, /\.dev\./)
})

test('reject unsupported targets and malformed options rather than packaging the host binary', () => {
  assert.throws(() => buildPlan([], { TAURI_ENV_PLATFORM: 'win32', TAURI_ENV_ARCH: 'x86_64' }, host), /not supported/)
  assert.throws(() => buildPlan(['--dev'], { TAURI_ENV_DEBUG: 'false' }, host), /match the Tauri build profile/)
  assert.throws(() => buildPlan([], { TAURI_ENV_DEBUG: 'unexpected' }, host), /Unrecognized/)

  for (const args of [['--target', 'i686-pc-windows-msvc'], ['--target', 'riscv64gc-unknown-linux-gnu'], ['--profile'], ['--unknown'], ['--profile', '../release']]) {
    assert.throws(() => buildPlan(args, {}, host))
  }
})

test('Windows hooks build the 64-bit Windows runtime, unsigned', () => {
  for (const arch of ['x86_64', 'aarch64']) {
    const plan = buildPlan([], { TAURI_ENV_PLATFORM: 'windows', TAURI_ENV_ARCH: arch }, 'x86_64-pc-windows-msvc')
    assert.deepEqual(plan.targets, [`${arch}-pc-windows-msvc`])
    assert.equal(plan.windows, true)
    assert.equal(plan.macos, false)
  }
})

test('artifact selection uses the actual Cargo executable including custom target directories', () => {
  const artifact = { reason: 'compiler-artifact', target: { name: 'terminalx-serve' }, executable: '/private/custom/debug/terminalx-serve' }
  assert.equal(cargoArtifact([JSON.stringify({ reason: 'build-finished', success: true }), JSON.stringify(artifact)].join('\n')), artifact.executable)
  assert.throws(() => cargoArtifact(''), /exactly one/)
  assert.throws(() => cargoArtifact([JSON.stringify(artifact), JSON.stringify(artifact)].join('\n')), /exactly one/)
})

test('Linux desktop hooks select their actual target without Apple signing', () => {
  for (const target of ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu', 'x86_64-unknown-linux-musl']) {
    const plan = buildPlan([], { TAURI_ENV_PLATFORM: 'linux', TAURI_ENV_ARCH: target.split('-')[0], TAURI_ENV_DEBUG: 'true' }, target)
    assert.deepEqual(plan.targets, [target])
    assert.equal(plan.profile, 'dev')
    assert.equal(plan.macos, false)
  }
  assert.throws(() => buildPlan(['--target', host], { TAURI_ENV_PLATFORM: 'linux', TAURI_ENV_ARCH: 'x86_64' }, 'x86_64-unknown-linux-gnu'), /match the Tauri target/)
})


test('full targets preserve a requested musl ABI on a GNU host', () => {
  const gnu = 'x86_64-unknown-linux-gnu'
  const musl = 'x86_64-unknown-linux-musl'
  const dimensions = { TAURI_ENV_PLATFORM: 'linux', TAURI_ENV_ARCH: 'x86_64' }
  for (const [args, env] of [
    [[], { ...dimensions, CARGO_BUILD_TARGET: musl }],
    [['--target', musl], dimensions],
    [['--target', musl], { ...dimensions, CARGO_BUILD_TARGET: gnu }],
    [[], { ...dimensions, TAURI_ENV_TARGET_TRIPLE: musl, CARGO_BUILD_TARGET: gnu }],
  ]) assert.deepEqual(buildPlan(args, env, gnu).targets, [musl])
  assert.throws(() => buildPlan(['--target', gnu], { ...dimensions, TAURI_ENV_TARGET_TRIPLE: musl }, gnu), /match the Tauri target/)
  assert.deepEqual(buildPlan([], dimensions, gnu).targets, [gnu])
  assert.deepEqual(buildPlan([], dimensions, musl).targets, [musl])
})

test('full targets must independently match the Tauri architecture and platform', () => {
  for (const target of ['aarch64-unknown-linux-musl', 'x86_64-apple-darwin']) {
    const dimensions = { TAURI_ENV_PLATFORM: 'linux', TAURI_ENV_ARCH: 'x86_64' }
    for (const [args, env] of [
      [['--target', target], dimensions],
      [[], { ...dimensions, CARGO_BUILD_TARGET: target }],
      [[], { ...dimensions, TAURI_ENV_TARGET_TRIPLE: target }],
    ]) assert.throws(() => buildPlan(args, env, 'x86_64-unknown-linux-gnu'), /match the Tauri target/)
  }
  assert.deepEqual(buildPlan([], { TAURI_ENV_TARGET_TRIPLE: 'universal-apple-darwin', TAURI_ENV_ARCH: 'universal', TAURI_ENV_PLATFORM: 'darwin' }, host).targets, [host, 'x86_64-apple-darwin'])
})

test('cargoBuildArgs omits --target for native host builds so target/<profile> caches are shared', () => {
  const manifest = '/fixture/serve/Cargo.toml'
  const winHost = 'x86_64-pc-windows-msvc'
  const devPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'windows', TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_DEBUG: 'true' }, winHost)
  const nativeArgs = cargoBuildArgs(manifest, devPlan, winHost, { host: winHost, env: {} })
  assert.equal(nativeArgs.includes('--target'), false)

  // macOS and Linux native host builds also omit --target.
  const macPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'aarch64', TAURI_ENV_DEBUG: 'true' }, host)
  assert.equal(cargoBuildArgs(manifest, macPlan, host, { host, env: {} }).includes('--target'), false)
  const linuxHost = 'x86_64-unknown-linux-gnu'
  const linuxPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'linux', TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_DEBUG: 'true' }, linuxHost)
  assert.equal(cargoBuildArgs(manifest, linuxPlan, linuxHost, { host: linuxHost, env: {} }).includes('--target'), false)

  // Cross-compiling, explicit CARGO_BUILD_TARGET, or universal slices keep --target.
  const crossArgs = cargoBuildArgs(manifest, devPlan, 'aarch64-pc-windows-msvc', { host: winHost, env: {} })
  assert.deepEqual(crossArgs.slice(crossArgs.indexOf('--target'), crossArgs.indexOf('--target') + 2), ['--target', 'aarch64-pc-windows-msvc'])

  const envTargetArgs = cargoBuildArgs(manifest, devPlan, winHost, { host: winHost, env: { CARGO_BUILD_TARGET: winHost } })
  assert.equal(envTargetArgs.includes('--target'), true)

  const universalPlan = buildPlan(['--target', 'universal-apple-darwin'], {}, host)
  const sliceArgs = cargoBuildArgs(manifest, universalPlan, host, { host, env: {} })
  assert.equal(sliceArgs.includes('--target'), true)
})

test('isRuntimeFresh detects unchanged unsigned and stamped macOS dev outputs while never skipping signed releases', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'local-runtime-fresh-'))
  try {
    const src = path.join(dir, 'built.exe')
    const dest = path.join(dir, 'terminalx-serve.exe')
    const stampPath = path.join(dir, '.local-runtime-stamp.json')
    const entitlementsPath = path.join(dir, 'Entitlements.plist')
    writeFileSync(src, 'binary-v1')
    writeFileSync(entitlementsPath, '<plist>v1</plist>')

    const winPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'windows', TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_DEBUG: 'true' }, 'x86_64-pc-windows-msvc')
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: winPlan }), false)

    writeFileSync(dest, 'binary-v1')
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: winPlan }), true)

    // Signed Windows releases always re-sign.
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: winPlan, thumbprint: 'ABC123' }), false)

    writeFileSync(src, 'binary-v2')
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: winPlan }), false)

    // macOS dev outputs use the external stamp file so post-sign content diffs stay cached.
    const macPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'aarch64', TAURI_ENV_DEBUG: 'true' }, host)
    writeFileSync(dest, 'signed-binary-v2')
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: macPlan, entitlementsPath }), false)

    writeRuntimeStamp({ executables: [src], destination: dest, stampPath, plan: macPlan, entitlementsPath })
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: macPlan, entitlementsPath }), true)

    // Updating Entitlements.plist invalidates macOS dev freshness.
    writeFileSync(entitlementsPath, '<plist>v2</plist>')
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: macPlan, entitlementsPath }), false)

    // Production macOS releases always re-sign even with a matching stamp.
    const prodMacPlan = buildPlan([], { TERMINALX_MAC_RELEASE: '1', APPLE_SIGNING_IDENTITY: 'cert-id' }, host)
    writeRuntimeStamp({ executables: [src], destination: dest, stampPath, plan: prodMacPlan, entitlementsPath })
    assert.equal(isRuntimeFresh({ executables: [src], destination: dest, stampPath, plan: prodMacPlan, entitlementsPath }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('streaming sha256File matches full-buffer hashing across multi-megabyte files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'local-runtime-sha-'))
  try {
    const file = path.join(dir, 'large.bin')
    const data = Buffer.alloc(2 * 1024 * 1024 + 137, 0x5a)
    data[0] = 0x01
    data[data.length - 1] = 0xff
    writeFileSync(file, data)
    const expected = createHash('sha256').update(data).digest('hex')
    assert.equal(sha256File(file), expected)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtimeStampPath isolates stamps per CARGO_TARGET_DIR and falls back to src-tauri/target', () => {
  const repoRoot = '/fixture/repo'
  assert.equal(runtimeStampPath({}, repoRoot), path.join(repoRoot, 'src-tauri/target/.local-runtime-stamp.json'))
  assert.equal(
    runtimeStampPath({ CARGO_TARGET_DIR: '/custom/target-a' }, repoRoot),
    path.join('/custom/target-a', '.local-runtime-stamp.json'),
  )
  assert.equal(
    runtimeStampPath({ CARGO_TARGET_DIR: 'target/release-check' }, repoRoot),
    path.join(repoRoot, 'src-tauri', 'target/release-check', '.local-runtime-stamp.json'),
  )
})

test('multi-target builds pass every target in one Cargo invocation and match artifacts in target order', () => {
  const manifest = '/fixture/serve/Cargo.toml'
  const universalPlan = buildPlan(['--target', 'universal-apple-darwin'], {}, host)
  const args = cargoBuildArgs(manifest, universalPlan, universalPlan.targets, { host, env: {} })
  const targetFlags = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target') targetFlags.push(args[i + 1])
  }
  assert.deepEqual(targetFlags, ['aarch64-apple-darwin', 'x86_64-apple-darwin'])

  // Cargo may emit artifacts in any order; cargoArtifacts returns them in plan.targets order.
  const x64 = { reason: 'compiler-artifact', target: { name: 'terminalx-serve' }, executable: '/target/x86_64-apple-darwin/release/terminalx-serve' }
  const arm64 = { reason: 'compiler-artifact', target: { name: 'terminalx-serve' }, executable: '/target/aarch64-apple-darwin/release/terminalx-serve' }
  const output = [JSON.stringify(x64), JSON.stringify(arm64)].join('\n')
  assert.deepEqual(cargoArtifacts(output, universalPlan.targets), [arm64.executable, x64.executable])
  assert.throws(() => cargoArtifacts(JSON.stringify(arm64), universalPlan.targets), /expected 2/)
})

test('digestCache avoids re-hashing input executables when writing the runtime stamp', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'local-runtime-cache-'))
  try {
    const src = path.join(dir, 'serve')
    const dest = path.join(dir, 'staged-serve')
    const stampPath = path.join(dir, '.local-runtime-stamp.json')
    const entitlementsPath = path.join(dir, 'Entitlements.plist')
    writeFileSync(src, 'input-v1')
    writeFileSync(dest, 'staged-v1')
    writeFileSync(entitlementsPath, '<plist/>')
    const macPlan = buildPlan(['--dev'], { TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'aarch64', TAURI_ENV_DEBUG: 'true' }, host)
    const digestCache = new Map()
    digestCache.set(src, { size: 8, sha256: 'cached-input-digest' })

    writeRuntimeStamp({ executables: [src], destination: dest, stampPath, plan: macPlan, entitlementsPath, digestCache })
    const written = JSON.parse(readFileSync(stampPath, 'utf8'))
    assert.deepEqual(written.inputs, [{ size: 8, sha256: 'cached-input-digest' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runWithRetry applies bounded exponential backoff for timestamped signing commands', async () => {
  const sleeps = []
  let attempts = 0
  const output = await runWithRetry('codesign', ['--timestamp', '/tmp/bin'], {
    maxAttempts: 4,
    baseDelayMs: 2000,
    runFn: () => {
      attempts++
      if (attempts < 3) throw new Error('TSA timeout')
      return 'signed'
    },
    sleepFn: async (ms) => { sleeps.push(ms) },
    logWarn: () => {},
  })
  assert.equal(output, 'signed')
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [2000, 4000])

  const exhaustedSleeps = []
  let failedAttempts = 0
  await assert.rejects(
    runWithRetry('signtool', ['sign', '/tr', 'https://tsa.example'], {
      maxAttempts: 4,
      baseDelayMs: 2000,
      runFn: () => {
        failedAttempts++
        throw new Error('503 Service Unavailable')
      },
      sleepFn: async (ms) => { exhaustedSleeps.push(ms) },
      logWarn: () => {},
    }),
    /503/,
  )
  assert.equal(failedAttempts, 4)
  assert.deepEqual(exhaustedSleeps, [2000, 4000, 8000])
})
