import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import {
  appName,
  buildUniversalBinary,
  codesignArgs,
  computeHelperFingerprint,
  hashSwiftInputs,
  helperStampPath,
  infoPlist,
  isHelperFresh,
  resolveHelperConfig,
  runCodesignWithRetry,
  writeHelperStamp,
} from './build-computer-macos.mjs'

function makeFixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'computer-macos-test-'))
  const packagePath = path.join(dir, 'native', 'computer-use-macos')
  mkdirSync(path.join(packagePath, 'Sources', 'Core'), { recursive: true })
  mkdirSync(path.join(dir, 'src-tauri', 'icons-dev'), { recursive: true })
  mkdirSync(path.join(dir, 'src-tauri', 'icons'), { recursive: true })
  writeFileSync(path.join(packagePath, 'Package.swift'), '// swift-tools-version: 6.0\n')
  writeFileSync(path.join(packagePath, 'Sources', 'Core', 'main.swift'), 'print("v1")\n')
  writeFileSync(path.join(dir, 'src-tauri', 'icons-dev', 'icon.icns'), 'dev-icon-v1')
  writeFileSync(path.join(dir, 'src-tauri', 'icons', 'icon.icns'), 'rel-icon-v1')
  writeFileSync(path.join(dir, 'src-tauri', 'Entitlements.computer-use.plist'), '<plist>v1</plist>')
  return dir
}

function makeAssembledBundle(config, plistText, binaryBytes = 'helper-bin-v1') {
  mkdirSync(path.dirname(config.appExecutablePath), { recursive: true })
  writeFileSync(config.appExecutablePath, binaryBytes, { mode: 0o755 })
  writeFileSync(path.join(config.appPath, 'Contents', 'Info.plist'), plistText, 'utf8')
}

test('helper stamp stays fresh for unchanged dev inputs and invalidates on any source, metadata, or bundle change', () => {
  const repoRoot = makeFixtureRepo()
  try {
    const config = resolveHelperConfig({ args: ['--dev'], env: {}, repoRoot })
    assert.equal(config.outputDirName, 'release-dev')
    assert.equal(path.basename(config.appPath), appName)
    assert.equal(config.stampPath, helperStampPath(config.outputDir))

    const plistText = infoPlist({ bundleId: config.bundleId, displayName: config.displayName })
    const signingIdentity = 'DEV-CERT-HASH'
    const makeFingerprint = (overrides = {}) => computeHelperFingerprint({
      packagePath: config.packagePath,
      iconSource: config.iconSource,
      entitlementsPath: config.entitlementsPath,
      plistText,
      bundleId: config.bundleId,
      signingIdentity,
      universal: config.universal,
      dev: config.dev,
      macRelease: config.macRelease,
      ...overrides,
    })

    const initialFingerprint = makeFingerprint()
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: initialFingerprint,
      macRelease: false,
    }), false)

    makeAssembledBundle(config, plistText)
    writeHelperStamp({
      stampPath: config.stampPath,
      fingerprint: initialFingerprint,
      appExecutablePath: config.appExecutablePath,
    })
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: initialFingerprint,
      macRelease: false,
    }), true)

    // Production releases must always rebuild and re-sign even when the stamp matches.
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: initialFingerprint,
      macRelease: true,
    }), false)

    // Editing a Swift source file invalidates the fingerprint.
    writeFileSync(path.join(config.packagePath, 'Sources', 'Core', 'main.swift'), 'print("v2")\n')
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint(),
      macRelease: false,
    }), false)
    writeFileSync(path.join(config.packagePath, 'Sources', 'Core', 'main.swift'), 'print("v1")\n')
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint(),
      macRelease: false,
    }), true)

    // Changing signing identity, entitlements, icon, universal flag, or bundle id invalidates freshness.
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint({ signingIdentity: '-' }),
      macRelease: false,
    }), false)
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint({ universal: true }),
      macRelease: false,
    }), false)

    writeFileSync(config.entitlementsPath, '<plist>v2</plist>')
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint(),
      macRelease: false,
    }), false)
    writeFileSync(config.entitlementsPath, '<plist>v1</plist>')

    writeFileSync(config.iconSource, 'dev-icon-v2')
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: makeFingerprint(),
      macRelease: false,
    }), false)
    writeFileSync(config.iconSource, 'dev-icon-v1')

    // Tampering with the assembled executable or Info.plist invalidates freshness.
    writeFileSync(config.appExecutablePath, 'tampered-bin!', { mode: 0o755 })
    assert.equal(isHelperFresh({
      appPath: config.appPath,
      appExecutablePath: config.appExecutablePath,
      stampPath: config.stampPath,
      fingerprint: initialFingerprint,
      macRelease: false,
    }), false)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('hashSwiftInputs tracks Package.swift and nested Sources files while ignoring Finder metadata', () => {
  const repoRoot = makeFixtureRepo()
  try {
    const packagePath = path.join(repoRoot, 'native', 'computer-use-macos')
    const before = hashSwiftInputs(packagePath)
    writeFileSync(path.join(packagePath, 'Sources', '.DS_Store'), 'finder')
    assert.equal(hashSwiftInputs(packagePath), before)

    writeFileSync(path.join(packagePath, 'Package.swift'), '// swift-tools-version: 6.1\n')
    assert.notEqual(hashSwiftInputs(packagePath), before)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('codesign retries with bounded exponential backoff only when timestamping is active', async () => {
  const releaseArgs = codesignArgs('CERT-ID', '/tmp/Helper.app', {
    macRelease: true,
    entitlementsPath: '/tmp/Entitlements.plist',
  })
  assert.ok(releaseArgs.includes('--timestamp'))

  const sleeps = []
  let attempts = 0
  await runCodesignWithRetry(releaseArgs, {
    runFn: () => {
      attempts++
      return attempts < 3 ? { status: 1 } : { status: 0 }
    },
    sleepFn: async (ms) => { sleeps.push(ms) },
    logWarn: () => {},
  })
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [2000, 4000])

  // Exhausting all 4 attempts waits 2s, 4s, 8s and then fails.
  const allSleeps = []
  let exhaustedAttempts = 0
  await assert.rejects(
    runCodesignWithRetry(releaseArgs, {
      runFn: () => {
        exhaustedAttempts++
        return { status: 1 }
      },
      sleepFn: async (ms) => { allSleeps.push(ms) },
      logWarn: () => {},
    }),
    /status 1/,
  )
  assert.equal(exhaustedAttempts, 4)
  assert.deepEqual(allSleeps, [2000, 4000, 8000])

  // Local non-timestamped signing fails immediately without retrying.
  const devArgs = codesignArgs('-', '/tmp/Helper.app', { macRelease: false })
  assert.equal(devArgs.includes('--timestamp'), false)
  let devAttempts = 0
  await assert.rejects(
    runCodesignWithRetry(devArgs, {
      runFn: () => {
        devAttempts++
        return { status: 1 }
      },
      sleepFn: async () => { throw new Error('should not sleep') },
      logWarn: () => {},
    }),
    /status 1/,
  )
  assert.equal(devAttempts, 1)
})

test('universal Swift helper builds both architectures concurrently in isolated scratch dirs before lipo', async () => {
  const packagePath = '/fixture/native/computer-use-macos'
  const binaryPath = '/fixture/out/terminalx-computer-use-macos'
  const active = new Set()
  let peakConcurrency = 0
  const swiftCalls = []
  const lipoCalls = []

  const built = await buildUniversalBinary({
    packagePath,
    binaryPath,
    spawnAsyncFn: async (command, args) => {
      swiftCalls.push({ command, args })
      const triple = args[args.indexOf('--triple') + 1]
      active.add(triple)
      peakConcurrency = Math.max(peakConcurrency, active.size)
      await new Promise((resolve) => setTimeout(resolve, 60))
      active.delete(triple)
    },
    runSyncFn: (command, args) => {
      lipoCalls.push({ command, args })
    },
  })

  assert.equal(peakConcurrency, 2)
  assert.equal(swiftCalls.length, 2)
  const scratchPaths = swiftCalls.map((call) => call.args[call.args.indexOf('--scratch-path') + 1])
  assert.equal(new Set(scratchPaths).size, 2)
  assert.deepEqual(built, [
    path.join(packagePath, '.build', 'scratch-arm64-apple-macosx', 'arm64-apple-macosx', 'release', 'terminalx-computer-use-macos'),
    path.join(packagePath, '.build', 'scratch-x86_64-apple-macosx', 'x86_64-apple-macosx', 'release', 'terminalx-computer-use-macos'),
  ])
  assert.deepEqual(lipoCalls, [{ command: 'lipo', args: ['-create', ...built, '-output', binaryPath] }])
})
