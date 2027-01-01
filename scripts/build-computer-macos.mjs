#!/usr/bin/env node
// Builds the macOS computer-use helper ("TerminalX Computer Use Helper.app") from
// native/computer-use-macos and signs it.
//
// The helper is its own app bundle on purpose: macOS keys Accessibility and
// Screen Recording consent to the bundle's code identity, so granting them
// once to the helper lets the TerminalX app, the terminalx CLI, and any agent
// shell use computer use without holding those permissions themselves.
//
//   node scripts/build-computer-macos.mjs          release identity (com.terminalx.next.computer-use.v2)
//   node scripts/build-computer-macos.mjs --dev    dev identity (com.terminalx.next.dev.computer-use.v2)
//
// The ids end in .v2 on purpose (PRO-90). Helpers released under the old ids
// trust whoever starts them, and macOS keys a permission to the signing
// identity, not the version: a new id is what makes the permission people gave
// the old helper not apply to this one, and lets the app take the old one away
// (LEGACY_HELPER_BUNDLE_IDS in src-tauri/src/computer/permissions.rs). Never
// build a helper under an old id.
//
// Environment:
//   TERMINALX_COMPUTER_MACOS_UNIVERSAL=1      build arm64 + x86_64 and lipo them
//   TERMINALX_COMPUTER_MACOS_SIGN_IDENTITY    codesign identity ("-" for ad hoc)
//   TERMINALX_MAC_RELEASE=1                   hardened runtime, timestamp, entitlements
//   TERMINALX_COMPUTER_MACOS_SKIP=1           do nothing (CI jobs without Xcode)
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { helperBundleId, legacyHelperBundleIds } from './computer-macos-identity.mjs'

const defaultRepoRoot = path.resolve(import.meta.dirname, '..')
const HASH_CHUNK_BYTES = 1024 * 1024
const UNIVERSAL_TRIPLES = ['arm64-apple-macosx', 'x86_64-apple-macosx']

export const appName = 'TerminalX Computer Use Helper.app'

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

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function helperStampPath(outputDir) {
  return path.join(outputDir, '.helper-stamp.json')
}

export function resolveHelperConfig({ args = process.argv.slice(2), env = process.env, repoRoot = defaultRepoRoot } = {}) {
  const packagePath = path.join(repoRoot, 'native', 'computer-use-macos')
  const dev = args.includes('--dev')
  const outputDirName = dev ? 'release-dev' : 'release'
  const outputDir = path.join(packagePath, '.build', outputDirName)
  const binaryPath = path.join(outputDir, 'terminalx-computer-use-macos')
  const appPath = path.join(outputDir, appName)
  const appExecutablePath = path.join(appPath, 'Contents', 'MacOS', 'terminalx-computer-use-macos')
  const appIconPath = path.join(appPath, 'Contents', 'Resources', 'AppIcon.icns')
  const iconSource = path.join(repoRoot, 'src-tauri', dev ? 'icons-dev' : 'icons', 'icon.icns')
  const entitlementsPath = path.join(repoRoot, 'src-tauri', 'Entitlements.computer-use.plist')
  const bundleId = helperBundleId({ dev, override: env.TERMINALX_COMPUTER_MACOS_BUNDLE_ID })
  const displayName = dev ? 'TerminalX Dev Computer Use Helper' : 'TerminalX Computer Use Helper'
  const universal = env.TERMINALX_COMPUTER_MACOS_UNIVERSAL === '1'
  const macRelease = env.TERMINALX_MAC_RELEASE === '1'
  return {
    repoRoot,
    packagePath,
    dev,
    outputDirName,
    outputDir,
    binaryPath,
    appPath,
    appExecutablePath,
    appIconPath,
    iconSource,
    entitlementsPath,
    bundleId,
    displayName,
    universal,
    macRelease,
    stampPath: helperStampPath(outputDir),
  }
}

function collectFilesSorted(rootDir, relativePrefix = '', out = []) {
  if (!existsSync(rootDir)) return out
  const entries = readdirSync(rootDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue
    const full = path.join(rootDir, entry.name)
    const rel = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      collectFilesSorted(full, rel, out)
    } else if (entry.isFile()) {
      out.push({ full, rel })
    }
  }
  return out
}

export function hashSwiftInputs(packagePath) {
  const hash = createHash('sha256')
  const files = []
  for (const manifest of ['Package.swift', 'Package.resolved']) {
    const full = path.join(packagePath, manifest)
    if (existsSync(full)) files.push({ full, rel: manifest })
  }
  collectFilesSorted(path.join(packagePath, 'Sources'), 'Sources', files)
  for (const { full, rel } of files) {
    hash.update(rel)
    hash.update('\0')
    hash.update(sha256File(full))
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function computeHelperFingerprint({
  packagePath,
  iconSource,
  entitlementsPath,
  plistText,
  bundleId,
  signingIdentity,
  universal,
  dev,
  macRelease,
  arch = universal ? 'universal' : process.arch,
  swiftVersion = '',
  sdkPath = '',
}) {
  return {
    swiftInputsSha256: hashSwiftInputs(packagePath),
    iconSha256: iconSource && existsSync(iconSource) ? sha256File(iconSource) : '',
    entitlementsSha256: entitlementsPath && existsSync(entitlementsPath) ? sha256File(entitlementsPath) : '',
    infoPlistSha256: sha256Text(plistText),
    bundleId,
    signingIdentity,
    universal: Boolean(universal),
    dev: Boolean(dev),
    macRelease: Boolean(macRelease),
    arch,
    swiftVersion,
    sdkPath,
  }
}

export function isHelperFresh({ appPath, appExecutablePath, appIconPath, stampPath, fingerprint, macRelease }) {
  // Always rebuild and re-sign production releases so timestamps and code
  // signatures are freshly generated and verified for every release.
  if (macRelease) return false
  const plistPath = path.join(appPath, 'Contents', 'Info.plist')
  const codeResourcesPath = path.join(appPath, 'Contents', '_CodeSignature', 'CodeResources')
  const resolvedIconPath = appIconPath ?? path.join(appPath, 'Contents', 'Resources', 'AppIcon.icns')
  if (
    !existsSync(appPath) ||
    !existsSync(appExecutablePath) ||
    !existsSync(plistPath) ||
    !existsSync(codeResourcesPath) ||
    !stampPath ||
    !existsSync(stampPath)
  ) {
    return false
  }
  try {
    const execStat = statSync(appExecutablePath)
    if (process.platform !== 'win32' && (execStat.mode & 0o111) === 0) return false
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    const fields = [
      'swiftInputsSha256',
      'iconSha256',
      'entitlementsSha256',
      'infoPlistSha256',
      'bundleId',
      'signingIdentity',
      'universal',
      'dev',
      'macRelease',
      'arch',
      'swiftVersion',
      'sdkPath',
    ]
    for (const field of fields) {
      if (stamp[field] !== fingerprint[field]) return false
    }
    if (sha256File(plistPath) !== fingerprint.infoPlistSha256) return false
    if (fingerprint.iconSha256) {
      if (!existsSync(resolvedIconPath) || sha256File(resolvedIconPath) !== fingerprint.iconSha256) {
        return false
      }
    } else if (existsSync(resolvedIconPath)) {
      return false
    }
    if (!stamp.codeResourcesSha256 || sha256File(codeResourcesPath) !== stamp.codeResourcesSha256) {
      return false
    }
    if (execStat.size !== stamp.executableSize) return false
    return sha256File(appExecutablePath) === stamp.executableSha256
  } catch {
    return false
  }
}

export function writeHelperStamp({ stampPath, fingerprint, appPath, appExecutablePath }) {
  if (!stampPath) return
  const resolvedAppPath = appPath ?? path.resolve(path.dirname(appExecutablePath), '..', '..')
  const codeResourcesPath = path.join(resolvedAppPath, 'Contents', '_CodeSignature', 'CodeResources')
  if (!existsSync(codeResourcesPath)) {
    throw new Error(`build-computer-macos: missing code signature seal at ${codeResourcesPath}`)
  }
  const execStat = statSync(appExecutablePath)
  const payload = {
    ...fingerprint,
    codeResourcesSha256: sha256File(codeResourcesPath),
    executableSize: execStat.size,
    executableSha256: sha256File(appExecutablePath),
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

export function codesignArgs(identity, targetPath, { macRelease = false, entitlementsPath } = {}) {
  if (macRelease && (!identity || identity === '-')) {
    throw new Error('build-computer-macos: TERMINALX_MAC_RELEASE=1 requires a Developer ID signing identity; ad-hoc "-" signing is refused')
  }
  const args = ['--force', '--deep', '--sign', identity]
  if (macRelease) {
    args.push('--options', 'runtime', '--timestamp', '--entitlements', entitlementsPath)
  }
  args.push(targetPath)
  return args
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function runSyncCommand(command, args) {
  return spawnSync(command, args, { stdio: 'inherit' })
}

function runAsyncCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (signal) {
        const err = new Error(`${command} terminated by signal ${signal}`)
        err.signal = signal
        reject(err)
        return
      }
      if (code !== 0) {
        const err = new Error(`${command} exited with status ${code ?? 1}`)
        err.status = code ?? 1
        reject(err)
        return
      }
      resolve()
    })
  })
}

export async function runCodesignWithRetry(args, {
  runFn = runSyncCommand,
  sleepFn = defaultSleep,
  maxAttempts = 4,
  baseDelayMs = 2000,
  logWarn = (message) => console.warn(message),
} = {}) {
  // Apple's timestamp authority occasionally returns transient 5xx/timeouts; retry
  // with bounded exponential backoff only when --timestamp is requested.
  const attempts = args.includes('--timestamp') ? Math.max(1, maxAttempts) : 1
  let lastResult = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await runFn('codesign', args)
    if (result?.signal) {
      const err = new Error(`codesign terminated by signal ${result.signal}`)
      err.signal = result.signal
      throw err
    }
    if (!result?.error && result?.status === 0) {
      return result
    }
    lastResult = result
    if (attempt < attempts) {
      const delayMs = baseDelayMs * (2 ** (attempt - 1))
      logWarn(`build-computer-macos: codesign attempt ${attempt}/${attempts} failed; retrying in ${delayMs}ms`)
      await sleepFn(delayMs)
    }
  }
  if (lastResult?.error) throw lastResult.error
  const err = new Error(`codesign failed with status ${lastResult?.status ?? 1}`)
  err.status = lastResult?.status ?? 1
  throw err
}

function defaultFindSigningIdentities() {
  const identities = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
  return identities.status === 0 ? (identities.stdout || '') : ''
}

function readToolchainLine(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0 || !result.stdout) return ''
  return result.stdout.split(/\r?\n/, 1)[0].trim()
}

// A real Apple Development identity gives the helper a designated requirement
// that survives rebuilds, so TCC keeps its grants across dev iterations. Ad hoc
// signing works too but every rebuild is a new identity to macOS.
export function resolveSigningIdentity(env = process.env, { findIdentities = defaultFindSigningIdentities } = {}) {
  const macRelease = env.TERMINALX_MAC_RELEASE === '1'
  const explicit = (env.TERMINALX_COMPUTER_MACOS_SIGN_IDENTITY || '').trim()
    || (env.APPLE_SIGNING_IDENTITY || '').trim()
  let identity = explicit
  if (!identity) {
    const stdout = findIdentities()
    if (stdout) {
      // Sign by certificate hash: a keychain can hold two certificates with the
      // same name, and codesign refuses an ambiguous name.
      const byKind = (kind) => stdout.match(new RegExp(`([0-9A-F]{40}) "[^"]*${kind}:[^"]+"`))?.[1]
      const development = byKind('Apple Development')
      if (!macRelease && development) {
        identity = development
      } else {
        identity = byKind('Developer ID Application') ?? byKind('Apple Distribution') ?? (macRelease ? '' : development) ?? '-'
      }
    } else {
      identity = '-'
    }
  }
  if (macRelease && (!identity || identity === '-')) {
    throw new Error('build-computer-macos: TERMINALX_MAC_RELEASE=1 requires a Developer ID signing identity; ad-hoc signing is refused')
  }
  return identity
}

export async function buildUniversalBinary({
  packagePath,
  binaryPath,
  triples = UNIVERSAL_TRIPLES,
  spawnAsyncFn = runAsyncCommand,
  runSyncFn = run,
} = {}) {
  // Give each architecture its own SwiftPM scratch directory so both triples
  // compile concurrently instead of serializing on .build/.lock.
  const built = await Promise.all(triples.map(async (triple) => {
    const scratchPath = path.join(packagePath, '.build', `scratch-${triple}`)
    await spawnAsyncFn('swift', ['build', '-c', 'release', '--package-path', packagePath, '--scratch-path', scratchPath, '--triple', triple])
    return path.join(scratchPath, triple, 'release', 'terminalx-computer-use-macos')
  }))
  runSyncFn('lipo', ['-create', ...built, '-output', binaryPath])
  return built
}

async function buildBinary(config) {
  mkdirSync(config.outputDir, { recursive: true })
  if (config.universal) {
    await buildUniversalBinary({
      packagePath: config.packagePath,
      binaryPath: config.binaryPath,
    })
    return
  }
  run('swift', ['build', '-c', 'release', '--package-path', config.packagePath])
  const built = path.join(config.packagePath, '.build', 'release', 'terminalx-computer-use-macos')
  if (built !== config.binaryPath) {
    copyFileSync(built, config.binaryPath)
  }
}

async function createHelperApp(config, signingIdentity, plistText) {
  const { appPath, appExecutablePath, appIconPath, binaryPath, iconSource, bundleId, macRelease, entitlementsPath } = config
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(path.dirname(appExecutablePath), { recursive: true })
  mkdirSync(path.dirname(appIconPath), { recursive: true })
  copyFileSync(binaryPath, appExecutablePath)
  chmodSync(appExecutablePath, 0o755)
  if (existsSync(iconSource)) {
    copyFileSync(iconSource, appIconPath)
  }
  writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), plistText, 'utf8')
  await runCodesignWithRetry(codesignArgs(signingIdentity, appPath, { macRelease, entitlementsPath }))
  run('codesign', ['--verify', '--deep', '--strict', appPath])
  // The bundle is rebuilt from nothing above, so no older helper can be left
  // inside it; check what was actually assembled all the same.
  const built = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(appPath, 'Contents', 'Info.plist')], { encoding: 'utf8' })
  const builtId = built.stdout?.trim()
  if (built.status !== 0 || builtId !== bundleId || legacyHelperBundleIds.includes(builtId)) {
    throw new Error(`build-computer-macos: the assembled helper declares "${builtId}", expected "${bundleId}"`)
  }
  // The signing identifier is what macOS keys a permission to; it must be the
  // same new id, not only the plist.
  const signed = spawnSync('codesign', ['-dv', appPath], { encoding: 'utf8' })
  const signedId = `${signed.stderr}${signed.stdout}`.match(/^Identifier=(.+)$/m)?.[1]?.trim()
  if (signed.status !== 0 || signedId !== bundleId) {
    throw new Error(`build-computer-macos: the helper is signed as "${signedId}", expected "${bundleId}"`)
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.signal) {
    const err = new Error(`${command} terminated by signal ${result.signal}`)
    err.signal = result.signal
    throw err
  }
  if (result.status !== 0) {
    const err = new Error(`${command} failed with status ${result.status ?? 1}`)
    err.status = result.status ?? 1
    throw err
  }
}

export function infoPlist({ bundleId, displayName }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>terminalx-computer-use-macos</string>
  <key>CFBundleIdentifier</key>
  <string>${escapePlist(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleName</key>
  <string>${escapePlist(displayName)}</string>
  <key>CFBundleDisplayName</key>
  <string>${escapePlist(displayName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>${escapePlist(displayName)} needs Accessibility permission to read and interact with app interfaces when you ask TerminalX to use apps.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>${escapePlist(displayName)} needs Screen Recording permission to capture app windows when you ask TerminalX to inspect your screen.</string>
</dict>
</plist>
`
}

function escapePlist(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export async function main(args = process.argv.slice(2), env = process.env) {
  if (process.platform !== 'darwin') {
    return { skipped: true }
  }
  if (env.TERMINALX_COMPUTER_MACOS_SKIP === '1') {
    if (env.TERMINALX_MAC_RELEASE === '1') {
      throw new Error('build-computer-macos: TERMINALX_COMPUTER_MACOS_SKIP cannot be combined with TERMINALX_MAC_RELEASE; a release must ship the helper')
    }
    console.warn('build-computer-macos: skipped; the app will report the computer-use helper as missing')
    return { skipped: true }
  }
  const config = resolveHelperConfig({ args, env })
  if (!existsSync(path.join(config.packagePath, 'Package.swift'))) {
    throw new Error(`build-computer-macos: missing Swift package at ${config.packagePath}`)
  }

  const signingIdentity = resolveSigningIdentity(env)
  const plistText = infoPlist({ bundleId: config.bundleId, displayName: config.displayName })
  const swiftVersion = readToolchainLine('swift', ['--version'])
  const sdkPath = readToolchainLine('xcrun', ['--sdk', 'macosx', '--show-sdk-path'])
  const fingerprint = computeHelperFingerprint({
    packagePath: config.packagePath,
    iconSource: config.iconSource,
    entitlementsPath: config.entitlementsPath,
    plistText,
    bundleId: config.bundleId,
    signingIdentity,
    universal: config.universal,
    dev: config.dev,
    macRelease: config.macRelease,
    arch: config.universal ? 'universal' : process.arch,
    swiftVersion,
    sdkPath,
  })

  // Skip deleting, rebuilding, and re-signing when inputs and assembled bundle
  // match the stamp: preserving mtimes avoids dirtying build.rs and keeps TCC
  // grants intact across local dev iterations.
  if (isHelperFresh({
    appPath: config.appPath,
    appExecutablePath: config.appExecutablePath,
    appIconPath: config.appIconPath,
    stampPath: config.stampPath,
    fingerprint,
    macRelease: config.macRelease,
  })) {
    console.log(`build-computer-macos: ${config.appPath} (${config.bundleId}, signed as ${signingIdentity}, up to date)`)
    return { fresh: true, appPath: config.appPath, bundleId: config.bundleId, signingIdentity }
  }

  await buildBinary(config)
  chmodSync(config.binaryPath, 0o755)
  await createHelperApp(config, signingIdentity, plistText)
  writeHelperStamp({
    stampPath: config.stampPath,
    fingerprint,
    appPath: config.appPath,
    appExecutablePath: config.appExecutablePath,
  })
  console.log(`build-computer-macos: ${config.appPath} (${config.bundleId}, signed as ${signingIdentity})`)
  return { fresh: false, appPath: config.appPath, bundleId: config.bundleId, signingIdentity }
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
  main().catch((error) => {
    if (error?.signal) {
      process.kill(process.pid, error.signal)
    }
    if (error?.message) {
      console.error(error.message)
    }
    process.exit(error?.status ?? 1)
  })
}
