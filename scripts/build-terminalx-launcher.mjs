#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

const root = path.resolve(import.meta.dirname, '..')
const HASH_CHUNK_BYTES = 1024 * 1024

export function buildPlan(args, env, host) {
  let explicit, dev = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dev') dev = true
    else if (args[i] === '--target' && args[i + 1] && !args[i + 1].startsWith('-')) explicit = args[++i]
    else throw new Error(`Invalid launcher build argument: ${args[i]}`)
  }
  if (env.TAURI_ENV_DEBUG && !['true', 'false'].includes(env.TAURI_ENV_DEBUG)) throw new Error('Invalid Tauri debug profile')
  if (dev && env.TAURI_ENV_DEBUG === 'false') throw new Error('Launcher profile must match Tauri')
  if (explicit && env.TAURI_ENV_TARGET_TRIPLE && explicit !== env.TAURI_ENV_TARGET_TRIPLE) throw new Error('Launcher target must match Tauri')
  const target = explicit ?? env.TAURI_ENV_TARGET_TRIPLE ?? env.CARGO_BUILD_TARGET ??
    (env.TAURI_ENV_PLATFORM === 'darwin' && env.TAURI_ENV_ARCH ? `${env.TAURI_ENV_ARCH}-apple-darwin` : host)
  const macos = /^(aarch64|x86_64|universal)-apple-darwin$/.test(target)
  const platform = macos ? 'darwin' : /-linux-(gnu|musl)$/.test(target) ? 'linux' : /-windows-(msvc|gnu)$/.test(target) ? 'windows' : undefined
  if (!platform || (env.TAURI_ENV_PLATFORM && env.TAURI_ENV_PLATFORM !== platform) ||
      (env.TAURI_ENV_ARCH && env.TAURI_ENV_ARCH !== target.split('-')[0])) throw new Error('Unsupported or mismatched launcher target')
  return { target, targets: target === 'universal-apple-darwin' ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [target],
    debug: dev || env.TAURI_ENV_DEBUG === 'true', skip: !macos }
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

export function launcherStampPath(directory, target) {
  return path.join(directory, `.terminalx-${target}.stamp.json`)
}

export function isLauncherFresh({ sourcePath, outputPath, stampPath, plan, rustcVersion }) {
  if (!existsSync(outputPath) || !existsSync(sourcePath) || !stampPath || !existsSync(stampPath)) {
    return false
  }
  try {
    const outputStat = statSync(outputPath)
    if (process.platform !== 'win32' && (outputStat.mode & 0o111) === 0) return false
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    if (
      stamp.target !== plan.target ||
      JSON.stringify(stamp.targets) !== JSON.stringify(plan.targets) ||
      stamp.debug !== plan.debug ||
      stamp.rustcVersion !== rustcVersion
    ) {
      return false
    }
    if (stamp.sourceSha256 !== sha256File(sourcePath)) return false
    if (outputStat.size !== stamp.outputSize) return false
    return sha256File(outputPath) === stamp.outputSha256
  } catch {
    return false
  }
}

export function writeLauncherStamp({ sourcePath, outputPath, stampPath, plan, rustcVersion, sourceSha256, outputDigest }) {
  if (!stampPath) return
  const resolvedSourceSha256 = sourceSha256 ?? sha256File(sourcePath)
  const resolvedOutput = outputDigest ?? { size: statSync(outputPath).size, sha256: sha256File(outputPath) }
  const payload = {
    sourceSha256: resolvedSourceSha256,
    target: plan.target,
    targets: plan.targets,
    debug: plan.debug,
    rustcVersion,
    outputSize: resolvedOutput.size,
    outputSha256: resolvedOutput.sha256,
  }
  mkdirSync(path.dirname(stampPath), { recursive: true })
  const staging = `${stampPath}.${randomUUID()}.tmp`
  try {
    writeFileSync(staging, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(staging, stampPath)
  } finally {
    rmSync(staging, { force: true })
  }
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.signal || result.status}`)
  return result.stdout.trim()
}

export function build(args = process.argv.slice(2), env = process.env, options = {}) {
  const rustc = env.RUSTC || 'rustc'
  const rustcVersion = run(rustc, ['-vV'], env)
  const host = rustcVersion.match(/^host: (.+)$/m)?.[1]
  const plan = buildPlan(args, env, host)
  // Platform overlays omit this sidecar and retain their existing CLI installers.
  if (plan.skip) return plan
  const directory = options.directory ?? path.join(root, 'src-tauri/binaries')
  const sourcePath = options.sourcePath ?? path.join(root, 'native/terminalx-launcher/main.rs')
  const outputPath = path.join(directory, `terminalx-${plan.target}`)
  const stampPath = options.stampPath ?? launcherStampPath(directory, plan.target)
  // Skip recompiling when source, toolchain, target, profile, and output binary match:
  // rewriting an identical sidecar advances its mtime and forces Cargo to re-run build.rs.
  if (isLauncherFresh({ sourcePath, outputPath, stampPath, plan, rustcVersion })) {
    return plan
  }
  const buildEnv = { ...env, SDKROOT: run('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], env) }
  mkdirSync(directory, { recursive: true })
  const staging = path.join(directory, `.terminalx-${randomUUID()}`)
  const slices = plan.targets.map((_, i) => `${staging}-${i}`)
  try {
    plan.targets.forEach((target, i) => {
      run(rustc, ['--edition=2021', '--crate-name', 'terminalx_launcher', '--target', target,
        '-C', `opt-level=${plan.debug ? 0 : 2}`, sourcePath, '-o', slices[i]], buildEnv)
    })
    run('lipo', ['-create', ...slices, '-output', staging], buildEnv)
    run('lipo', [staging, '-verify_arch', ...plan.targets.map(t => t.startsWith('aarch64') ? 'arm64' : 'x86_64')], buildEnv)
    renameSync(staging, outputPath)
    writeLauncherStamp({ sourcePath, outputPath, stampPath, plan, rustcVersion })
  } finally {
    for (const file of [staging, ...slices]) rmSync(file, { force: true })
  }
  return plan
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(build()) } catch (error) { console.error(error.message); process.exitCode = 1 }
}
