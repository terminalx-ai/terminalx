#!/usr/bin/env node
// Build the headless owner separately: Cargo feature unification must not pull
// desktop/WebView dependencies into it. Cargo's artifact message, not a guessed
// target directory, identifies the executable to package.
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

const root = path.resolve(import.meta.dirname, '..')
const HASH_CHUNK_BYTES = 1024 * 1024

export function buildPlan(args, env, host) {
  let target
  let profile
  let dev = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dev') dev = true
    else if (args[i] === '--target' || args[i] === '--profile') {
      const option = args[i]
      const value = args[++i]
      if (!value || value.startsWith('-')) throw new Error(`${option} requires a value`)
      if (option === '--target') target = value
      else profile = value
    } else throw new Error(`Unknown argument: ${args[i]}`)
  }
  if (env.TAURI_ENV_PLATFORM && !['darwin', 'linux', 'windows'].includes(env.TAURI_ENV_PLATFORM)) {
    throw new Error(`Local desktop runtime packaging is not supported for ${env.TAURI_ENV_PLATFORM}`)
  }
  if (env.TAURI_ENV_DEBUG && !['true', 'false'].includes(env.TAURI_ENV_DEBUG)) {
    throw new Error('Unrecognized Tauri debug profile')
  }
  if (dev && env.TAURI_ENV_DEBUG === 'false') throw new Error('The helper profile must match the Tauri build profile')
  // Tauri CLI Rust::env supplies the full target to hooks as
  // TAURI_ENV_TARGET_TRIPLE. Architecture/platform alone do not identify an ABI.
  const tauriTarget = env.TAURI_ENV_TARGET_TRIPLE
  if (target && tauriTarget && target !== tauriTarget) throw new Error('The helper target must match the Tauri target')
  const fallback = env.TAURI_ENV_ARCH && env.TAURI_ENV_PLATFORM === 'darwin'
    ? `${env.TAURI_ENV_ARCH}-apple-darwin`
    : env.TAURI_ENV_ARCH && env.TAURI_ENV_PLATFORM === 'linux'
      ? (host?.startsWith(`${env.TAURI_ENV_ARCH}-`) && host.includes('-linux-') ? host : `${env.TAURI_ENV_ARCH}-unknown-linux-gnu`)
      : env.TAURI_ENV_ARCH && env.TAURI_ENV_PLATFORM === 'windows' ? `${env.TAURI_ENV_ARCH}-pc-windows-msvc` : host
  target ??= tauriTarget ?? env.CARGO_BUILD_TARGET ?? fallback
  const macos = ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'universal-apple-darwin'].includes(target)
  const windows = /^(aarch64|x86_64)-pc-windows-msvc$/.test(target)
  if (!macos && !windows && !/^(aarch64|x86_64)-unknown-linux-(gnu|musl)$/.test(target)) {
    throw new Error(`Local desktop runtime packaging is not supported for ${target}`)
  }
  if ((env.TAURI_ENV_ARCH && env.TAURI_ENV_ARCH !== target.split('-')[0]) ||
      (env.TAURI_ENV_PLATFORM && env.TAURI_ENV_PLATFORM !== (macos ? 'darwin' : windows ? 'windows' : 'linux'))) {
    throw new Error('The helper architecture and platform must match the Tauri target')
  }
  const debug = dev || env.TAURI_ENV_DEBUG === 'true'
  profile ??= debug ? 'dev' : 'release'
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(profile)) throw new Error('Invalid Cargo profile')
  if (env.TAURI_ENV_DEBUG && profile !== (debug ? 'dev' : 'release')) {
    throw new Error('The helper profile must match the Tauri build profile')
  }
  const identity = env.APPLE_SIGNING_IDENTITY || '-'
  const production = env.TERMINALX_MAC_RELEASE === '1'
  if (production && !macos) throw new Error('A macOS release requires a macOS helper target')
  if (production && identity === '-') throw new Error('A production runtime requires APPLE_SIGNING_IDENTITY; ad-hoc signing is insufficient')
  return {
    targets: target === 'universal-apple-darwin' ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [target],
    profile, identity, production, macos, windows,
    identifier: dev ? 'com.terminalx.next.dev.local-runtime' : 'com.terminalx.next.local-runtime',
  }
}

function serveArtifacts(output) {
  return output.split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(message => message.reason === 'compiler-artifact' && message.target?.name === 'terminalx-serve' && message.executable)
}

export function cargoArtifact(output) {
  const artifacts = serveArtifacts(output)
  if (artifacts.length !== 1) throw new Error('Cargo did not report exactly one terminalx-serve executable')
  return artifacts[0].executable
}

export function cargoArtifacts(output, targets) {
  if (targets.length === 1) return [cargoArtifact(output)]
  const artifacts = serveArtifacts(output)
  if (artifacts.length !== targets.length) {
    throw new Error(`Cargo reported ${artifacts.length} terminalx-serve executables, expected ${targets.length}`)
  }
  const byTarget = new Map()
  for (const artifact of artifacts) {
    // Multi-target Cargo invocations always pass --target <triple>, placing each
    // executable at <target-dir>/<triple>/<profile>/<binary>.
    const segments = artifact.executable.split(/[/\\]+/).filter(Boolean)
    const triple = segments.length >= 3 ? segments[segments.length - 3] : undefined
    if (!triple || !targets.includes(triple) || byTarget.has(triple)) {
      throw new Error(`Cargo reported an unexpected terminalx-serve executable path: ${artifact.executable}`)
    }
    byTarget.set(triple, artifact.executable)
  }
  return targets.map(target => {
    const executable = byTarget.get(target)
    if (!executable) throw new Error(`Cargo did not report a terminalx-serve executable for ${target}`)
    return executable
  })
}

export function cargoBuildArgs(manifestPath, plan, targetOrTargets, { host, env = {} } = {}) {
  const targets = Array.isArray(targetOrTargets) ? targetOrTargets : [targetOrTargets]
  const args = [
    'build', '--manifest-path', manifestPath,
    '--locked', '--features', 'local-ui', '--profile', plan.profile,
  ]
  // Native host builds omit --target so Cargo reuses target/<profile>
  // dependencies with `tauri dev` / `tauri build` instead of compiling every
  // dependency a second time under target/<host>/<profile>.
  const nativeHostTarget = plan.targets.length === 1 && targets.length === 1 &&
    Boolean(host) && targets[0] === host && !env.CARGO_BUILD_TARGET
  if (!nativeHostTarget) {
    for (const target of targets) args.push('--target', target)
  }
  args.push('--message-format=json-render-diagnostics')
  return args
}

export function runtimeStampPath(env = process.env, repoRoot = root) {
  const configured = env.CARGO_TARGET_DIR?.trim()
  const base = configured
    ? path.resolve(path.join(repoRoot, 'src-tauri'), configured)
    : path.join(repoRoot, 'src-tauri/target')
  return path.join(base, '.local-runtime-stamp.json')
}

export function sha256File(filePath) {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
  try {
    let bytesRead = 0
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function fileDigest(filePath, digestCache) {
  if (digestCache?.has(filePath)) return digestCache.get(filePath)
  const digest = { size: statSync(filePath).size, sha256: sha256File(filePath) }
  digestCache?.set(filePath, digest)
  return digest
}

export function isRuntimeFresh({ executables, destination, stampPath, plan, thumbprint = '', entitlementsPath, digestCache }) {
  // Always re-stage and re-sign production / Authenticode release builds so
  // timestamps and signatures are freshly verified every release.
  if (plan.production || Boolean(plan.windows && thumbprint)) return false
  if (!existsSync(destination)) return false
  const transformsOutput = executables.length > 1 || plan.macos
  if (!transformsOutput) {
    const source = executables[0]
    const destStat = statSync(destination)
    if (!plan.windows && (destStat.mode & 0o111) === 0) return false
    const sourceDigest = fileDigest(source, digestCache)
    if (destStat.size !== sourceDigest.size) return false
    return sha256File(destination) === sourceDigest.sha256
  }
  if (!stampPath || !existsSync(stampPath)) return false
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    const entitlementsSha256 = plan.macos && entitlementsPath && existsSync(entitlementsPath)
      ? fileDigest(entitlementsPath, digestCache).sha256
      : ''
    if (stamp.profile !== plan.profile || stamp.identity !== plan.identity || stamp.production !== plan.production ||
        stamp.identifier !== plan.identifier || stamp.thumbprint !== thumbprint ||
        stamp.entitlementsSha256 !== entitlementsSha256 ||
        JSON.stringify(stamp.targets) !== JSON.stringify(plan.targets)) {
      return false
    }
    if (!Array.isArray(stamp.inputs) || stamp.inputs.length !== executables.length) return false
    for (let i = 0; i < executables.length; i++) {
      const current = fileDigest(executables[i], digestCache)
      if (stamp.inputs[i]?.size !== current.size || stamp.inputs[i]?.sha256 !== current.sha256) return false
    }
    if (statSync(destination).size !== stamp.destSize) return false
    return sha256File(destination) === stamp.destSha256
  } catch {
    return false
  }
}

export function writeRuntimeStamp({ executables, destination, stampPath, plan, thumbprint = '', entitlementsPath, inputDigests, digestCache }) {
  if (!stampPath) return
  const dest = fileDigest(destination)
  const entitlementsSha256 = plan.macos && entitlementsPath && existsSync(entitlementsPath)
    ? fileDigest(entitlementsPath, digestCache).sha256
    : ''
  const inputs = inputDigests ?? executables.map(executable => fileDigest(executable, digestCache))
  const payload = {
    inputs,
    profile: plan.profile,
    targets: plan.targets,
    identity: plan.identity,
    production: plan.production,
    identifier: plan.identifier,
    thumbprint,
    entitlementsSha256,
    destSize: dest.size,
    destSha256: dest.sha256,
  }
  mkdirSync(path.dirname(stampPath), { recursive: true })
  writeFileSync(stampPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status})`)
  return result.stdout
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function runWithRetry(command, args, {
  maxAttempts = 4,
  baseDelayMs = 2000,
  runFn = run,
  sleepFn = defaultSleep,
  logWarn = (message) => console.warn(message),
  ...runOptions
} = {}) {
  const attempts = Math.max(1, maxAttempts)
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await runFn(command, args, runOptions)
    } catch (error) {
      lastError = error
      if (attempt < attempts) {
        const delayMs = baseDelayMs * (2 ** (attempt - 1))
        logWarn(`Local runtime: ${command} attempt ${attempt}/${attempts} failed (${error.message}); retrying in ${delayMs}ms`)
        await sleepFn(delayMs)
      }
    }
  }
  throw lastError
}

async function main() {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new Error('The local desktop helper requires macOS, Linux or Windows')
  const host = run('rustc', ['-vV']).match(/^host: (.+)$/m)?.[1]
  const plan = buildPlan(process.argv.slice(2), process.env, host)
  const env = { ...process.env }
  if (plan.macos) env.SDKROOT = run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).trim()
  const manifestPath = path.join(root, 'src-tauri/serve/Cargo.toml')
  const cargoCwd = path.join(root, 'src-tauri')
  // Run Cargo inside src-tauri/ so it loads src-tauri/.cargo/config.toml
  // (e.g. rust-lld on Windows) and matches the dependency hashes `tauri dev`
  // and `tauri build` produce from the same directory. Multi-target builds
  // pass every --target in one Cargo invocation so shared build scripts and
  // proc-macros compile once.
  const cargoOutput = run('cargo', cargoBuildArgs(manifestPath, plan, plan.targets, { host, env }), {
    cwd: cargoCwd, env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const executables = cargoArtifacts(cargoOutput, plan.targets)
  const directory = path.join(root, 'src-tauri/target/local-runtime')
  const destination = path.join(directory, plan.windows ? 'terminalx-serve.exe' : 'terminalx-serve')
  const stampPath = runtimeStampPath(env, root)
  const entitlementsPath = path.join(root, 'src-tauri/Entitlements.plist')
  const thumbprint = process.env.TERMINALX_WINDOWS_CERTIFICATE_THUMBPRINT || ''
  // Cache input executable/entitlements digests across freshness checking and
  // stamp writing so large unstripped binaries are never hashed twice.
  const digestCache = new Map()
  // Avoid touching target/local-runtime when the binary is unchanged: build.rs
  // watches that directory, so rewriting an identical file invalidates Cargo
  // and forces a full raccoon rebuild on every `pnpm tauri:dev` launch.
  if (isRuntimeFresh({ executables, destination, stampPath, plan, thumbprint, entitlementsPath, digestCache })) {
    console.log(`Local runtime: ${destination} (${plan.targets.join(', ')}, ${plan.profile}, up to date)`)
    return
  }
  mkdirSync(directory, { recursive: true })
  const staging = path.join(directory, `.terminalx-serve-${randomUUID()}`)
  try {
    if (executables.length === 1) copyFileSync(executables[0], staging)
    else run('lipo', ['-create', ...executables, '-output', staging], { stdio: 'inherit' })
    if (!plan.windows) chmodSync(staging, 0o755)
    if (plan.macos) {
      const signing = ['--force', '--sign', plan.identity, '--identifier', plan.identifier,
        '--options', 'runtime', '--entitlements', entitlementsPath]
      if (plan.production) signing.push('--timestamp')
      // Retry timestamped production signing against transient Apple TSA failures.
      await runWithRetry('codesign', [...signing, staging], {
        maxAttempts: plan.production ? 4 : 1,
        stdio: 'inherit',
      })
      run('codesign', ['--verify', '--strict', staging], { stdio: 'inherit' })
    }
    // A signed Windows release (release-desktop.yml) signs the runtime as Tauri signs the app: it is a resource,
    // which the bundler leaves as it is. Without a certificate the runtime stays unsigned, as in every other build.
    if (plan.windows && thumbprint) {
      const timestamp = process.env.TERMINALX_WINDOWS_TIMESTAMP_URL
      if (!timestamp) throw new Error('TERMINALX_WINDOWS_TIMESTAMP_URL is required with a certificate thumbprint')
      const signtool = process.env.TERMINALX_SIGNTOOL || 'signtool'
      await runWithRetry(signtool, ['sign', '/sha1', thumbprint, '/fd', 'sha256', '/tr', timestamp, '/td', 'sha256', staging], {
        maxAttempts: 4,
        stdio: 'inherit',
      })
      run(signtool, ['verify', '/pa', staging], { stdio: 'inherit' })
    }
    renameSync(staging, destination)
    writeRuntimeStamp({ executables, destination, stampPath, plan, thumbprint, entitlementsPath, digestCache })
    console.log(`Local runtime: ${destination} (${plan.targets.join(', ')}, ${plan.profile}, ${plan.macos ? (plan.production ? 'release signing' : 'development signing') : plan.windows ? 'Windows executable' : 'Linux executable'})`)
  } finally {
    rmSync(staging, { force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
