# Releasing TerminalX

## One-time setup

- Updater signing keys live at `~/.tauri/raccoon.key` (private) and
  `~/.tauri/raccoon.key.pub`, made once with `pnpm tauri signer generate -w
  ~/.tauri/raccoon.key`. The public key is already in
  `src-tauri/tauri.conf.json` under `plugins.updater.pubkey`. Losing the
  private key means shipped builds can never verify a later update; keep a
  copy somewhere safe.
- The private key is encrypted with the password chosen when it was
  generated. That password is never written down here or anywhere else in the
  repository — it is supplied to a build through
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, out of whatever password manager or
  CI secret holds it.
- Release builds are signed with a **Developer ID Application** certificate,
  whose private key is in the login keychain. The release scripts use
  `APPLE_SIGNING_IDENTITY` when it is set, and otherwise the one Developer ID
  Application identity `security find-identity -v -p codesigning` lists; with
  none or several they stop and say so. No identity or team ID is written in
  the repository.
- Notarization uses an **App Store Connect API key** (Users and Access →
  Integrations → Team Keys, role Developer). Its `.p8` file stays where it was
  downloaded; `~/.appstoreconnect/terminalx-notary.json` (or the file named by
  `TERMINALX_NOTARY_CONFIG`) says where it is:

  ```json
  { "keyPath": "<path to AuthKey_<key ID>.p8>", "keyId": "<key ID>", "issuerId": "<issuer ID>" }
  ```

  The scripts read the key file's path, ID and issuer from there at run time.
  The key, its ID and the issuer never go in the repository, which is public.
- `scripts/release/` reads the updater key from `~/.tauri/raccoon.key` (or
  `TERMINALX_UPDATER_KEY`) and its password from
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Every step stops with a message naming
  the missing file or variable when a credential is absent.
- Runtime releases (`terminalx-serve` for headless servers) are signed with an
  OpenSSH Ed25519 key at `~/.tauri/terminalx-runtime-signing`, separate from
  the updater key. See [Signing runtime releases](#signing-runtime-releases).
- `plugins.updater.endpoints` in `tauri.conf.json` points at
  `https://github.com/terminalx-ai/raccoon/releases/latest/download/latest.json`
  — the `latest.json` below, attached to whichever GitHub Release is marked
  latest. Change it if the repository moves; nothing else about the feed
  depends on the host.

## Run the dev build

```sh
pnpm tauri:dev
```

That is `tauri dev --config src-tauri/tauri.dev.conf.json`. The extra config is
a merge patch over `tauri.conf.json`. Its app identity overrides include:

| Key | Dev value | What it moves |
| --- | --- | --- |
| `productName` | `TerminalX Dev` | The Dock label, the app menu, ⌘-Tab |
| `identifier` | `com.terminalx.next.dev` | macOS permission grants and per-app state |
| `bundle.icon` | `icons-dev/*` | The Dock icon: the app icon with an orange circular "D" badge |
| `plugins.deep-link.desktop.schemes` | `["terminalx-dev"]` | Launch and sign-in links belong to Dev alone |

So a dev build and an installed release can sit in the Dock together and stay
apart at a glance.

The release identity is `TerminalX` / `com.terminalx.next`, and it registers
`terminalx://`. The bundle identifier deliberately keeps its `.next` suffix
because the predecessor owns `com.terminalx`; macOS cannot install two apps
with the same identifier. The release handler continues to recognize
`terminalx-next://` URLs for old installs, but the bundle no longer registers
that scheme. Dev registers and accepts only `terminalx-dev://`. Callback URIs
are selected from the Tauri bundle identity, including when a Dev bundle is
built with Cargo's release profile.

The server must accept `terminalx-dev://auth/callback` before this app change
ships. Deploy the coordinated console/API change in `dudhatparesh/terminalx-saas`
first. Dev authorize requests include `app=dev`; `legacy=1` is reserved for
callers that need a Legacy hand-off. Both flags affect button visibility only.
No flag means only **Open TerminalX**. The main button always uses `terminalx://`.

Previously installed Dev bundles may have left a `terminalx://` registration
in macOS Launch Services. Test with updated Dev and release bundles; stale
registrations from old Dev bundles or other local copies may need clearing.

The separate identifier is what keeps the two from stepping on each other in
macOS itself. TCC keys microphone and speech-recognition consent by bundle
identifier, so `TerminalX Dev` gets its own rows under Privacy & Security:
revoking or re-prompting dev leaves the installed release alone, and vice
versa. Anything else macOS scopes per identifier (saved window state, launch
services registration) is likewise separate.

What the identifier does *not* move is TerminalX's own data. The store still
lives in `~/.raccoon` for both builds, and `TERMINALX_HOME` is still the only
thing that points it elsewhere:

```sh
TERMINALX_HOME=~/.raccoon-dev pnpm tauri:dev
```

Two notes on the mechanics:

- The Dock icon comes from the config alone, no Rust involved. In a dev build
  Tauri embeds the `.icns` named in `bundle.icon` and hands it to
  `setApplicationIconImage` once the app is ready, which is why `tauri dev`
  shows a real icon even though it runs a bare binary with no `.app` around it.
- Cargo re-runs the Tauri build script when `TAURI_CONFIG` changes, and the
  `--config` flag sets it. Alternating `pnpm tauri:dev` and `pnpm tauri build`
  in the same target directory therefore rebuilds the crate each time; give
  the release build its own `CARGO_TARGET_DIR` (below) to avoid that.

`pnpm tauri build` reads only `tauri.conf.json`, so the shipped bundle keeps
the unbadged Legacy icon, the `TerminalX` name, and the `com.terminalx.next`
identifier.

### Regenerating the app icons

The source artwork and all generated assets are committed. A fresh clone needs
neither an installed predecessor nor Xcode to regenerate desktop/Tauri assets.
On macOS, with `iconutil`, Pillow (`python3 -m pip install Pillow==11.1.0`), and
repo dependencies (`pnpm install`), run:

```sh
python3 scripts/badge-dev-icon.py
APP_VARIANT=production pnpm --dir mobile exec expo prebuild --platform ios --no-install --no-clean
python3 scripts/test_icons.py
```

`resources/icon-source/legacy.icns` is the unmodified compiled Legacy icon;
its provenance and update procedure are in `resources/icon-source/README.md`.
Release copies it byte-for-byte, preserving the trimmed 16/32/64px Finder
slots and the safe-area inset in larger macOS slots. Dev badges each native
slot with Legacy's orange disc and white "D", then trims the small slots.
The script also saves the inset `app-icon.png` / `app-icon-dev.png` masters.
Windows ICOs and Linux/Store PNGs are generated from trimmed desktop artwork.
Do not run `tauri icon` directly into the committed directories: that would
replace the macOS slot treatment and generate mobile icons from desktop art.

`mobile/assets/icon.png` and `adaptive-icon.png` are the original Legacy
mobile sources. The script makes their dev variants and regenerates **both**
Tauri mobile sets from these mobile assets. iOS uses an opaque, full-bleed
background; Android uses the transparent foreground with `#111111` behind it.
The mobile badge stays inside the system mask's safe area.

Expo reads these paths through `mobile/app.json`. `mobile/app.config.js` selects
the D-badged assets when `APP_VARIANT=development`, as set by the EAS development
profile and `pnpm --dir mobile ios`. Preview/default builds remain unbadged.
This follows [Expo's app variant configuration](https://docs.expo.dev/build-reference/variants/).
Refresh an existing native project with prebuild whenever changing variants;
JavaScript reloads cannot update an installed home-screen icon.

The release Xcode `AppIcon.appiconset` is committed; the rest of `mobile/ios`
remains generated and ignored. After checking a dev prebuild, run the production
prebuild command above to restore the release catalog before committing.
Commit the sources, desktop sets, mobile assets, and release catalog together.
The same source, macOS fonts, Pillow, and pinned Tauri CLI yield the same pixels.

### Validate the delivered icons

Install Pillow (`python3 -m pip install Pillow==11.1.0`). CI runs the source
checks, packaged-metadata regression tests, and an isolated Expo prebuild →
Apple `actool` check. The latter switches production → development → production
to catch native catalog reuse; it requires Xcode with a compatible simulator
runtime. Its compiled catalogs are test fixtures, not installable app builds.

Before publishing, verify the **final extracted artifact**, not only the source
tree or a neighboring build directory:

```sh
# macOS: extract the updater archive, or select the .app on the mounted DMG.
python3 scripts/verify_packaged_icons.py macos /path/to/extracted/TerminalX.app

# iOS: extract the IPA with Archive Utility/ditto and select Payload/TerminalX.app.
python3 scripts/verify_packaged_icons.py ios /path/to/Payload/TerminalX.app
# For a development artifact:
python3 scripts/verify_packaged_icons.py ios /path/to/TerminalX.app --variant development
```

The verifier follows `Info.plist`'s selected icon filenames and checks bundle
identity. iOS checks reject blank, transparent, padded, wrong-artwork, and
wrong-badge PNGs, including Apple-optimized device PNGs. macOS requires the
selected ICNS to match Legacy exactly (or the dev ICNS for development).
An unsupported catalog-only layout fails instead of reporting success without
checking pixels. `Assets.car` is required and hashed; its internal renditions
and system rendering still need the visual check below.

Save the JSON result with the artifact's SHA-256, source commit, dirty-tree
status, resolved Expo config, variant, build command/profile, and installation
method. Record the source commit **at build time**; the current checkout and
file timestamps cannot establish an older artifact's source commit. Keep
signing credentials and device/account identifiers out of shared reports.

Complete the [fresh-install and upgrade matrix](testing/issue-166-icons.md)
before claiming the installed icon is fixed. A passing asset check cannot
prove which artifact is installed on a phone or what Dock/Finder currently
displays. `pnpm --dir mobile ios:simulator` now fixes `APP_VARIANT=production`
through prebuild/build and verifies packaged icons before installing; install
Pillow before using it. The development `ios` command still uses its D badge.

## The phone app on Android

To build a **local test APK**, run the following commands from `mobile/`.
Keep this preview APK off the public download links.

```sh
APP_VARIANT=preview pnpm exec expo prebuild --platform android --clean
cd android && ./gradlew assembleRelease
```

`--clean` deletes `mobile/android/` first, so anything changed there by hand
(`local.properties`, signing) goes with it. The Windows build notes are in
[mobile/README.md](../mobile/README.md#android). The EAS `production` profile
in `mobile/eas.json` builds an app bundle instead of an APK.

The version comes from `mobile/app.json` (`eas.json` sets
`appVersionSource` to `local`). `ios.buildNumber` and `android.versionCode`
rise together for every store build: Play refuses a `versionCode` it has seen,
and `mobile/src/state/app-version.test.ts` fails when the two differ.

### Signing APKs for GitHub

The publisher runs `APP_VARIANT=production` during clean Android prebuild and
waits for `./gradlew assembleRelease` before attaching any APK or checksum.
Keep that order and stop on any failure, including on a retry. Never upload a
file left behind by a failed build. Skipping tests does not skip the signer check.

1. On an isolated release builder, provision the approved APK signing key
   through Gradle's signing configuration outside the generated project.
   The test below exercises the Android plugin's injected signing properties
   with disposable keys. Only trust credentials from the release builder.
   Keep the keystore and passwords out of source control, logs and command lines.
   The generated project's default debug signer cannot be used for publication.
2. Set `TERMINALX_ANDROID_APK_CERT_SHA256` in the Gradle environment to the
   SHA-256 fingerprint of the approved **public signing certificate** as 64 hex
   digits without colons. Get the fingerprint from the trusted release record.
   Never derive the expected value from the candidate download.
3. Use a clean production prebuild and run `assembleRelease`. The task verifies
   the final `app-release.apk` with Android's APK verifier. It requires one valid
   signature from the pinned certificate and rejects Android Debug even if pinned.
   Confirm both download names have the verified APK's digest after upload.

Prebuild protects release APKs by default. Only explicit development and preview
profiles omit the check. The Play Store app bundle uses a separate signing and
submission path. The release APK check does not cover `bundleRelease`.

To test the gate, start in the repository root with the Android SDK, platform
36, a JDK and the project's Gradle dependencies cached. Set `ANDROID_HOME`
and point the command at the Gradle executable matching the Android wrapper.
It assembles a tiny app offline in a temporary directory with disposable keys.

```sh
pnpm --dir mobile exec tsx scripts/check-apk-signing.mjs /path/to/gradle
```

### Moving existing APK installs to a production signer

* Inventory the installed package name, signing certificate and version code
  for each channel. Test both a clean install and an update from the last public
  APK on a disposable device with local data and a paired test machine.
* Android checks [signing continuity](https://developer.android.com/studio/publish/app-signing)
  when installing an update. Where the approved signer matches, use a higher
  version code and verify data and pairing survive the update.
* For existing debug-signed builds, hold the automatic update and the latest
  download alias until a migration is tested. Do not promote the debug key.
  Prefer a distinct application ID for a side-by-side transition. Test the
  new pairing, account access and local data transfer before retiring the old app.
  If retaining the same ID requires a fresh install, explain the data-loss risk
  and verify an export and restore path before asking anyone to uninstall.
  Leave the old installation in place if data cannot be recovered.
* Publish upgrade instructions before moving the download alias. If validation
  fails, pause distribution. Do not replace historical assets or silently change
  the pinned certificate.

### Android icons

The splash screen (`expo-splash-screen` in `app.json`) draws the white glyph
from `assets/adaptive-icon.png` on `#111111`, the launcher icon's background,
and expo-router hides it once the first screen is up. The same glyph is the
themed icon layer (`android.adaptiveIcon.monochromeImage`) that Android 13 and
later tint; the development build keeps it, since a monochrome layer shows only
shape and the D badge would be a blank disc.

## Build

A release is built, notarized and published by the release pipeline below.
A plain local build, signed ad hoc and not notarized, is:

```sh
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/raccoon.key)"
read -rs TAURI_SIGNING_PRIVATE_KEY_PASSWORD  # the password set at key generation
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD
pnpm tauri build
```

`pnpm tauri build` first builds and signs the computer-use helper
(`pnpm build:computer-macos`, see [COMPUTER-USE.md](COMPUTER-USE.md)), then
runs `tsc && vite build`, compiles the Rust side in release mode, and writes
to `src-tauri/target/release/bundle/`:

| Path | What |
| --- | --- |
| `macos/TerminalX.app` | The app, signed ad hoc (`signingIdentity: "-"`); a release build signs it with the Developer ID and notarizes it |
| `macos/TerminalX.app/Contents/MacOS/terminalx` | A tiny launcher for the app's built-in CLI command family |
| `macos/TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app` | The signed computer-use helper that owns the Accessibility and Screen Recording grants |
| `dmg/TerminalX_<version>_aarch64.dmg` | Disk image for distribution |
| `macos/TerminalX.app.tar.gz` | Updater artifact |
| `macos/TerminalX.app.tar.gz.sig` | Its signature, made with the private key |

Tauri derives the `.app`, `.dmg`, updater archive, and signature names from
`productName`. The matching signature source and artifact URL inside
`latest.json` must use these exact TerminalX filenames too.

Building into a separate target directory keeps a running `pnpm tauri:dev`
undisturbed: prefix the command with
`CARGO_TARGET_DIR=$PWD/src-tauri/target/release-build`.

## Cut a version

A release is built from its own branch, `release/<version>`, cut from `main`.
PRs keep merging to `main` while a release runs (about an hour, longer under
load); none of them reach the branch, and none of them can stop the release.

1. Cut the branch. `cut` fetches, creates `release/<version>` from the current
   `origin/main` and checks it out in its own worktree,
   `.raccoon/worktrees/release-<version>` (`--worktree` puts it elsewhere), so
   the main checkout stays free:

   ```sh
   python3 -I scripts/release/release.py cut 1.2.3
   ```

2. In that worktree, bump `version` in `package.json`,
   `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` (keep all three
   equal), then refresh the lock entry with `cargo update -p raccoon` in
   `src-tauri`. The About tab reads `tauri.conf.json`; `terminalx --version`,
   the pairing handshake and the agent client hellos read `CARGO_PKG_VERSION`
   from `Cargo.toml`.
3. Add a section to `CHANGELOG.md`; the About tab renders it in the app.
4. Commit "Prepare TerminalX <version> release" on the branch and run the
   release pipeline (next section) from the worktree. It tags `v<version>`
   itself, after every check has passed.

A fix the release needs (for example for a red `main`) goes on the branch in
its own commit before the release commit; it reaches `main` with the rest of
the branch. Push it to `main` as well when `main` is red for everyone else.

Releasing straight from `main` still works the old way: `prepare` on `main`
requires it to contain `origin/main`, and `publish` pushes `main` itself, so a
merge during the run makes the push fail.

## The release pipeline

`scripts/release/release.py` builds, notarizes, verifies, scans and publishes
a release, then merges it back into `main`. Run it from the root of the
release worktree, on `release/<version>`, on the version and changelog commit.
Its working directory is the git-ignored `.raccoon/release-<version>/` of that
worktree, and the Cargo target directory is
`~/Library/Caches/terminalx-release` (reused across releases so compiled Rust
dependencies stay warm while `build` clears `release/bundle/{dmg,macos}` before
every build; `TERMINALX_RELEASE_TARGET_DIR` moves it):

```sh
python3 -I scripts/release/release.py prepare
$EDITOR .raccoon/release-<version>/notes.md      # the GitHub release notes
python3 -I scripts/release/release.py publish --dry-run   # after the steps below
python3 -I scripts/release/release.py all        # check through merge-back
```

The notes name the base main commit the branch was cut from:
`release-context.json`'s `baseMainCommit`.

`all` runs the steps in this order and stops at the first failure. Each step
can also be run by name. Each one writes a record, and a later step refuses to
run on a record that is missing, failed, or for another commit:

| Step | What it does | Record |
| --- | --- | --- |
| `prepare` | Requires a clean `release/<version>` cut from `main` (or a clean `main` that contains `origin/main`), equal versions in the three files and a `## <version>` changelog section; records the branch, the commit it was cut from (`baseMainCommit`) and the source commit. Every later step refuses another branch or a head that moved | `release-context.json` |
| `check` | The project's checks on that commit: TypeScript, frontend and mobile tests, these scripts' tests, icons, the frontend build, WebKit layout, Swift, Clippy, desktop Rust tests and the runtime (serve) tests (pass `--resume` to skip steps already recorded as passing for this commit) | `release-checks.json`, `<check>.log` |
| `build` | `pnpm tauri build --bundles app,dmg` with the Developer ID identity, the updater key and the App Store Connect key. Tauri notarizes and staples the app before it packages the DMG and the updater archive. A rejected notarization fails the build | `build-metadata.json`, `build.log` |
| `notarize` | Requires the app to be stapled and rated `Notarized Developer ID`, submits the DMG with `notarytool --wait`, staples it and checks it with `stapler validate` and `spctl`; records the stapled DMG's SHA-256 | `notarization.json`, `notarization-dmg-log.json` |
| `verify` | Extracts the updater archive and mounts the DMG: Developer ID signatures on the app, helper, runtime, launcher and DMG; stapled tickets on the DMG, on the app inside it and on the app inside the updater archive; version, bundle ID, icons, entitlements, runtime self-test, updater signature; and the same files in the DMG as in the archive | `artifact-verification.json` |
| `assemble` | Collects the six assets (below) and checks them | `assets/` |
| `scan` | The secret scan (below) | `secret-scan.json` |
| `publish` | Checks every record again, then tags, pushes the branch and the tag atomically (a release branch and its tag are new refs, so merges to `main` cannot refuse them), uploads a draft release, downloads it back and compares it byte for byte, and only then marks it Latest | `upload-verification.json`, `release-result.json` |
| `verify-live` | Downloads what users and installed apps now get: the update feed, its archive and signature, and the stable DMG link. Each must match the published file, and the downloaded DMG must still be stapled and rated `Notarized Developer ID` | `live-verification.json` |
| `merge-back` | Merges the tagged commit into the current `origin/main` with `--no-ff`, in a scratch worktree, and pushes the merge commit; never rebases the tag. A conflict that is only the new changelog section is resolved (entries `main` gained since the cut stay under Unreleased). Any other conflict, or a `main` that moves under three merges in a row, opens a "Release TerminalX <version>" pull request instead, to merge with a merge commit. Nothing to do for a release built from `main` | `merge-back.json` |

Nothing is pushed or uploaded unless the checks, the build, notarization and
stapling of the app and the DMG, artifact verification and the secret scan
have all passed on the pinned commit. The published DMG must also be the one
whose SHA-256 the notarize step recorded. `publish --dry-run` runs all of
those gates and prints the tag, push and `gh release` commands without running
them; `--dry-run` applies to no other step, since building and notarizing
submit to Apple.

After `merge-back`, remove the release worktree and delete the local branch
(`git worktree remove .raccoon/worktrees/release-<version>`, `git branch -D
release/<version>`); the branch stays on origin with its tag. Copy anything
you want to keep from its `.raccoon/release-<version>/` first.

If `publish` stops after it pushed (a failed upload, a download that did not
match), fix the cause and run `publish` again. The push is then a no-op, and
the draft release the first run left is reused: assets that are not this
release's are deleted from it, and its notes and assets are replaced
(`gh release upload --clobber`) before it is downloaded and compared again.
Nothing is marked Latest until that comparison passes. Once the release is
published (no longer a draft), `publish` refuses to touch it; run
`verify-live` to check what it serves.

`python3 -I scripts/release/release.py check-dmg <path>` is read-only. It
validates the stapled tickets on any DMG and on the app inside it, and runs
Gatekeeper's assessment of both. Run it on a downloaded release to confirm
what a new Mac will see.

The scripts need Python 3.9 or newer; the `python3` macOS ships
(`/usr/bin/python3`) is 3.9, and an older one stops at once with a message
naming the minimum. Their tests need the same Python and `git`, and run on
macOS or not: git runs for real in scratch repositories, and every other
command goes through a fake runner. The `check` step runs them before every
release; run them after changing `scripts/release/`, with the system Python
as well as any newer one:

```sh
python3 -m unittest discover -s scripts/release -p 'test_*.py'
/usr/bin/python3 -m unittest discover -s scripts/release -p 'test_*.py'
```

### Release assets and the stable download link

Every release uploads six files:

| Asset | What |
| --- | --- |
| `TerminalX_<version>_aarch64.dmg` | The notarized, stapled disk image |
| `TerminalX-latest-aarch64.dmg` | The same DMG, byte for byte, under a name that never changes |
| `TerminalX.app.tar.gz` | The updater archive (the same notarized, stapled app) |
| `TerminalX.app.tar.gz.sig` | Its updater signature |
| `latest.json` | The update feed document (next section) |
| `SHA256SUMS` | SHA-256 of the other five |

Because the fixed-name copy is attached to every release, this link always
downloads the newest notarized build. The README links to it, and so should
every download button on the website: a link to a versioned DMG goes stale at
the next release.

<https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg>

`assemble`, `publish` and `verify-live` each require the two DMGs to be
identical and listed in `SHA256SUMS`. The in-app updater installs the app
from `TerminalX.app.tar.gz`. `verify` checks that this is the same stapled app
the DMG holds, so the download link and the updater ship the same notarized
build.

### The secret scan

The repository and its releases are public. `scan` looks through everything a
release publishes: every file version in the commits on top of the
`origin/main` that `prepare` recorded (including one a later commit deletes,
since the push publishes it too) and their messages, the release notes, every
asset, every file inside the updater archive, and every file in the mounted
DMG.

Every file is searched byte for byte, binary or not. Containers the scan can
read are opened in memory, as deep as they nest, and their members searched
the same way: zip, tar, gzip, bzip2 and xz, PNG (compressed text chunks and
the image stream) and icns. Nothing is extracted to disk. A file the scan
cannot look inside is a finding: a corrupt or encrypted archive, one nested
more than 8 deep or expanding past 2 GiB, a format it does not open (7z, RAR,
zstd, LZ4, LZFSE, xar, WOFF2, an Apple disk image) and any other
high-entropy data. The only formats deliberately left closed are listed, each
with its reason, in `ALLOWED_OPAQUE` in `scripts/release/txrelease/content.py`:
JPEG, GIF, WebP and JPEG 2000 images, MP4/QuickTime/HEIC/AVIF and WebM video,
whose coded data holds only samples and whose metadata is stored as plain
bytes, and Mach-O and ELF executables, whose code and strings are plain bytes.
A high-entropy file in any other format fails with a message saying so; to
publish it, recognise its format in `sniff()` in the same file and either open
it (`OPENERS`) or allow it (`ALLOWED_OPAQUE`) with a reason, in a reviewed
change. The release DMG
itself is the one exception: its compressed image is searched as bytes and its
files are read by mounting it. Compressed data inside a file that is otherwise
not compressed is searched only as bytes: notably the frontend that Tauri
compresses (Brotli) into the app executable, which is built from this
repository's own `src/` and its locked dependencies. So the frontend build
must never be given a secret: today it reads no environment beyond Vite's own
`MODE`, `DEV` and `BASE_URL`, and a `VITE_` variable added later would ship in
the app where this scan cannot see it.

In a commit, a pattern or home-path match that the same file already holds on
`origin/main` is already public and is not reported again; this machine's own
secrets always are. It searches for:

- this machine's own secrets, read at run time and never printed: the App
  Store Connect key body, key ID and issuer ID, the updater signing key and
  its password, the `gh` token, and the Linear API key in
  `~/.raccoon/settings.json`;
- the current user's home directory path, in commits and notes only (built
  binaries legitimately embed build paths);
- private key blocks and GitHub, Linear, Anthropic/OpenAI, AWS and Slack
  token patterns.

It records only where a match is and which kind it is, never the value.
`publish` refuses a scan that found anything, that did not include the assets,
that ran on another commit, that did not start at the `origin/main` `prepare`
recorded, or that is older than any asset or the notes. To
check a branch before a release, scan only its commits:

```sh
python3 -I scripts/release/release.py scan --commits-only --base origin/main
```

## Publish the update feed

The updater fetches one JSON document and compares `version` with the
running app. The `assemble` step writes it as `latest.json`, and `publish`
attaches it to the GitHub Release alongside the other assets and marks that
release latest. The endpoint's `/releases/latest/download/` resolves to
whichever release that is:

```json
{
  "version": "0.2.0",
  "notes": "One line the update dialog can show.",
  "pub_date": "2026-09-02T00:00:00Z",
  "platforms": {
    "darwin-aarch64": {
      "signature": "<contents of TerminalX.app.tar.gz.sig>",
      "url": "https://github.com/terminalx-ai/raccoon/releases/download/v0.2.0/TerminalX.app.tar.gz"
    }
  }
}
```

The artifact URL names its own tag rather than `latest`, so an installer
already downloading keeps working after the next release moves the pointer.

The app sends `X-Raccoon-Channel: stable|beta` with the request. GitHub
Releases serves one document to everyone and ignores the header; a feed
hosted somewhere that reads headers could serve a different document per
channel.

Release builds check shortly after launch and every four hours. Readers can
also check manually in Settings → About. An available update appears in the
sidebar and a dismissible notice; installation requires Update and relaunch.
Development builds skip the background checks.

## Windows and Linux

`.github/workflows/release-desktop.yml` builds the Windows installer (NSIS) and
the Linux packages (AppImage, deb, rpm) for a release. It runs when a release
is published (stable `vX.Y.Z` tags only), after `release.py` has published the
macOS assets, or by hand (`gh workflow run release-desktop.yml`, optionally
with `-f tag=vX.Y.Z -f publish=true`). Run by hand without a tag, it builds and
tests the selected branch, and signs and publishes nothing: an updater
signature is only ever made for a tagged release.

Each build is tested before anything is kept: on Windows the installer is run
silently, the app, its sidecar, CLI shims, bundled runtime and computer-use
script are checked, the `terminalx://` scheme must be registered, and the
uninstaller must remove the app, the scheme and TerminalX's CLI shim while
keeping a file of the same name that is not TerminalX's; on Linux the deb and rpm are
read and the AppImage extracted, each holding the runtime, which must start.

Windows and Linux have update feeds of their own, so the macOS assets and
`latest.json` are never touched: `latest-windows.json` and `latest-linux.json`,
written by `scripts/release/desktop-feed.py` (tests in `test_desktop_feed.py`).
`tauri.windows.conf.json` and `tauri.linux.conf.json` point the updater at them.
They are attached last, after the installers and their `.sig` files, with
`SHA256SUMS-desktop` and fixed-name copies
(`TerminalX-latest-x64-setup.exe`, `TerminalX-latest-amd64.AppImage`,
`TerminalX-latest-amd64.deb`, `TerminalX-latest-x86_64.rpm`). Until they are
attached, an installed Windows or Linux app finds no update for its system and
says nothing; that is not an error.

What the workflow needs, as repository secrets and variables:

- `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the
  updater key above. Without them the installers are built and tested and kept
  as the run's artifacts, and nothing is published: an installed app takes
  only a signed update. The key is used in one step of its own job, which runs
  no build scripts, and every signature is checked against the public key in
  `tauri.conf.json`. Whether the key goes into GitHub at all is the owner's
  call; otherwise the artifacts can be signed locally with `pnpm tauri signer
  sign` and attached by hand with the feeds `desktop-feed.py` writes.
- `WINDOWS_CERTIFICATE` (a base64 PFX) and `WINDOWS_CERTIFICATE_PASSWORD`, with
  the variable `WINDOWS_TIMESTAMP_URL`: Authenticode. With them Tauri signs the
  app, its sidecars and the installer, and `scripts/build-local-runtime.mjs`
  the bundled runtime. Without them the installer is unsigned and Windows
  SmartScreen names no publisher.

The Windows installer installs per user (`%LOCALAPPDATA%TerminalX`), with no
administrator prompt, so updates install passively. Uninstalling removes the
CLI shims Settings > Install CLI wrote, and only those
(`src-tauri/windows/hooks.nsh`); an update keeps them.

## The cloud runtime (`terminalx-serve`)

Cloud workspaces run the headless `terminalx-serve` binary, not the desktop
app. The TerminalX cloud server downloads it from this repository's
**runtime-only prereleases**, which `.github/workflows/release-serve.yml`
publishes from `main`. They need no updater signing key, and desktop releases
do not carry the runtime at all.

### Runtime prereleases

After the CI workflow succeeds on a push to `main` (or when the workflow is
run by hand from `main`), the `plan` job publishes only if **all** of these
hold, and otherwise skips:

- the commit is on `main`: the current tip or an ancestor of it;
- it is a **strict descendant** of the newest runtime prerelease's commit (or
  there is none yet), so re-running an old CI or release run, or a CI run
  that finishes out of order, can never publish older code.

There is no path filter: the serve build also compiles files outside
`src-tauri/` (`src/lib/mediaTypes.json`, `src/lib/repo.ts`), and the
descendant rule already prevents duplicate publishes, so every newer `main`
commit that passes CI gets a runtime prerelease.

It then:

1. builds `src-tauri/serve` in release mode on Ubuntu 22.04 for x86-64 and
   arm64 (glibc floor 2.35 or lower: Ubuntu 22.04 and 24.04, Debian 12; the
   job log prints the highest `GLIBC_` symbol the binary needs);
2. runs each binary's `--self-test` (start, shell PTY, clean exit);
3. checks again, now serialized with every other publish, that the commit is
   `ahead` of the newest runtime prerelease (GitHub compare API), and creates
   a **prerelease** tagged
   `runtime-v<TerminalX version>-<commit's UTC committer time yyyymmddHHMMSS>-<7-char commit>`,
   e.g. `runtime-v0.2.37-20261120132310-68a8fb2` (the version in
   `src-tauri/Cargo.toml`, which `terminalx-serve --version` reports), with
   `terminalx-serve-linux-x64`, `terminalx-serve-linux-arm64`,
   `terminalx-serve-macos-arm64`, `terminalx-serve.json` and `SHA256SUMS`,
   **unsigned**;
4. deletes runtime prereleases (and their tags) beyond the newest 30, except
   the newest signed one, which headless servers install.

The timestamp is the commit's, not the run's, so a tag says when its code was
committed. Runtime prereleases are created with `--prerelease
--latest=false`, so they are never the release that
`/releases/latest/download/latest.json` resolves to and cannot affect the
desktop auto-updater. Pruning only ever touches prereleases whose tag matches
`^runtime-v[0-9]+\.[0-9]+\.[0-9]+-[0-9]{14}-[0-9a-f]{7}$`.

The build job runs every dependency's build script and the built binary, so
it gets a read-only token and no `GH_TOKEN`; only the publish job can write,
checkouts never persist credentials, and actions are pinned by commit SHA.

To publish by hand (for example when CI on `main` is red for an unrelated
reason), run the workflow from `main`; it applies the same rules:

```sh
gh workflow run release-serve.yml --ref main
```

### Signing runtime releases

Headless servers (`scripts/install/install.sh`, served as
`https://terminalx.ai/install.sh`, and `terminalx-serve update`) install only
runtime releases whose `SHA256SUMS` carries a valid SSH signature,
`SHA256SUMS.sig`, by the key in `scripts/install/allowed_signers`. CI cannot
sign: the key stays on the owner's machine, never on GitHub. Each release is
published unsigned and offered to headless servers only once it is signed.
Releases without a signature are skipped; the cloud server does not use it.

**Signing is the last step of every app release.** Until it is done a server
stays on the version signed before, and a new server gets that one. Sign once
the Linux jobs on the release's commit are green, from a checkout of `main`:

```sh
scripts/release/sign-runtime.py                 # the newest runtime prerelease
scripts/release/sign-runtime.py runtime-v0.2.27-20261115120000-abcdef0
scripts/release/sign-runtime.py --dry-run       # sign and check, upload nothing
```

It needs `gh` signed in with write access and OpenSSH 8.1 or later. The
script:

1. downloads the three binaries, `terminalx-serve.json` and `SHA256SUMS`;
2. checks that `SHA256SUMS` lists exactly those files and that each one
   matches, and that the manifest's version is the tag's;
3. signs `SHA256SUMS` with
   `ssh-keygen -Y sign -f ~/.tauri/terminalx-runtime-signing -n terminalx-runtime`
   (ssh-keygen asks for the key's passphrase; `--key` names another file);
4. verifies the signature as the installer will:
   `ssh-keygen -Y verify -f scripts/install/allowed_signers -I release@terminalx -n terminalx-runtime -s SHA256SUMS.sig < SHA256SUMS`;
5. uploads `SHA256SUMS.sig` to the release and checks that the release serves
   the same file.

A release that is already signed is left alone; `--resign` replaces its
signature. Sign before the next run can prune the release: pruning always keeps
the newest signed release, but deletes unsigned ones beyond the newest 30.

Only the signature is uploaded. If a release's assets do not match its
`SHA256SUMS`, the script refuses to sign it. Do not sign it by hand: publish a
new release.

A server never goes down a version. Each runtime writes its version into the
data directory (`written-by.json`), an older one exits with 78 there, and the
installer refuses one that is older than the data or than a setting in use
there. So a release that must be withdrawn is followed by a newer one, never
by the one before.

#### The signing key

Made once:

```sh
ssh-keygen -t ed25519 -C release@terminalx -f ~/.tauri/terminalx-runtime-signing
```

Give it a passphrase and keep a copy somewhere safe. The public half is in two
places that must stay equal (a Rust test and `scripts/install/test.sh` check):

- `scripts/install/allowed_signers`, as
  `release@terminalx namespaces="terminalx-runtime" ssh-ed25519 AAAA…`, with
  the same line embedded in `scripts/install/install.sh` (`TRUSTED_SIGNERS`);
- `RUNTIME_SIGNING_KEY` in `src-tauri/src/serve_cli/mod.rs`, which
  `terminalx-serve update` checks against.

Replacing the key means shipping a runtime and installer that trust the new
one before signing with it. An installed runtime only updates to releases
signed by a key it trusts.

#### Testing the installer

```sh
sh scripts/install/test.sh
```

runs offline in under a minute. It makes a throwaway key, builds fake releases
signed with `sign-runtime.py --local-dir`, serves them on 127.0.0.1, and checks
that a good release installs and swaps `current`. It also checks that a
tampered binary, a tampered `SHA256SUMS`, another key's signature and a missing
signature are each refused without changing the install. The installer's test
overrides (`TERMINALX_INSTALL_API_URL`, `TERMINALX_INSTALL_BASE_URL`,
`TERMINALX_INSTALL_TAG`, `TERMINALX_INSTALL_ALLOWED_SIGNERS`) print a warning
whenever they are used.

### `terminalx-serve.json` and the runtime protocol

```json
{ "version": "0.2.2", "protocol": 1, "commit": "<40-char sha>", "builtAt": "2026-09-29T12:18:10Z" }
```

`protocol` comes from `[package.metadata.terminalx] runtime-protocol` in
`src-tauri/serve/Cargo.toml`. A cloud server installs only runtimes whose
protocol lies between its `MIN_RUNTIME_PROTOCOL` and `MAX_RUNTIME_PROTOCOL`
(the protocol it implements). **Bump it whenever a runtime change needs a
matching server** (bootstrap, launch intents, the runtime API). Servers that
do not implement the new protocol yet keep their last compatible runtime until
they are upgraded to one whose `MAX_RUNTIME_PROTOCOL` includes it. Protocol 1 is the
first runtime with launch intents and the serve bootstrap.
Protocol 2 adds scheduled runs (PRO-37): the server's
`CLOUD_SCHEDULED_RUNS_MIN_RUNTIME_PROTOCOL` names it, and a server must accept
protocol 2 before a runtime built with it is released.
Protocol 4 adds ticket runs: a run may carry a GitHub issue and Autopilot
settings, and the runtime works on it, reports on it and asks the server to
merge a verified result. The server's `CLOUD_TICKET_RUNS_MIN_RUNTIME_PROTOCOL`
names it, and a server must accept protocol 4 before a runtime built with it is
released. Until then it keeps its last compatible runtime, which gets no
tickets.

The server only considers runtime prereleases. It picks the newest (by tag
timestamp) whose protocol is within the range it implements, and never
replaces its active runtime with a commit that is not a descendant of the
active one, unless an operator pins that exact release.

### Building it locally

To build it for x86-64 from an Apple Silicon Mac, cross-compile in Docker
rather than emulating amd64 (the linker segfaults under QEMU):

```sh
docker run --rm -v "$PWD":/src -w /src/src-tauri/serve rust:1-bookworm bash -c '
  dpkg --add-architecture amd64 && apt-get update &&
  apt-get install -y gcc-x86-64-linux-gnu libssl-dev:amd64 &&
  rustup target add x86_64-unknown-linux-gnu &&
  PKG_CONFIG_ALLOW_CROSS=1 CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
    cargo build --locked --release --bin terminalx-serve --target x86_64-unknown-linux-gnu'
```

Check its glibc floor before running it on an older host
(`x86_64-linux-gnu-objdump -T … | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1`;
2.34 as of 0.2.2). The release workflow's build is the one to ship.

## Notes

- The build script links clang's builtins archive (`libclang_rt.osx.a` from
  the active Xcode toolchain) because the local transcription engine's Metal
  code uses `@available` checks; without it a release link fails on
  `___isPlatformVersionAtLeast`. Command line tools alone may lack the
  archive; a full Xcode install has it.
- Microphone and speech usage strings live in `src-tauri/Info.plist`. Cargo
  only re-runs the Tauri build script when a declared input changes, so after
  editing that file force a rebuild (`touch src-tauri/tauri.conf.json`) or the
  dev binary keeps the old plist and macOS will kill the process on the first
  microphone or speech request.

- The bundle is signed with the hardened runtime, so microphone access needs
  the `com.apple.security.device.audio-input` entitlement from
  `src-tauri/Entitlements.plist` (wired in through
  `bundle.macOS.entitlements`). Without it macOS neither prompts nor records:
  no permission dialog appears, no Microphone row shows up under Privacy &
  Security, and CoreAudio hands the app an endless stream of zeroes, so every
  dictation comes back empty. The usage strings above are necessary but not
  sufficient once the runtime is hardened.

- `bundle.macOS.signingIdentity` stays `"-"` (ad hoc) in `tauri.conf.json`, so
  local builds need no certificate. Gatekeeper asks before opening such a build
  on another Mac. The `build` step overrides the identity with the Developer
  ID, and release builds are notarized and stapled, so they open without a
  warning. Releases have been notarized since 0.2.27; 0.2.25 and earlier were
  only signed.
- The `demo.html` page is dev-only; the production build ships `index.html`.

### Native CLI launcher

The macOS `Contents/MacOS/terminalx` sidecar is generated from
`native/terminalx-launcher/main.rs` by `pnpm build:terminalx-launcher`. Tauri's
build/dev hooks select its full target and profile; universal builds combine
both architecture slices. Direct desktop Cargo checks build the same real
launcher with Cargo's target. Generated executables are ignored, never committed.

The launcher executes its sibling `raccoon terminalx` without a forwarding
process. Its Mach-O signature is embedded in executable bytes, unlike the old
shell launcher's extended-attribute signature, which the updater's tar route
did not retain. Tauri signs the sidecar with the rest of the bundle. Verify the
**extracted updater payload**, not only the app before archiving, with
`codesign --verify --deep --strict`. Linux and Windows retain their existing
platform-specific CLI installation paths.

Run `pnpm test:terminalx-launcher` for forwarding, failure, signal and build-plan
coverage. `native/terminalx-launcher/test-archive.py` accepts an existing signed
bundle, generated launcher and the attested normal-Tauri archive replay probe;
it signs only a fresh disposable copy and verifies the extracted result.
