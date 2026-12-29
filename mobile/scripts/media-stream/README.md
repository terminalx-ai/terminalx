# Mobile range cache validation

The new `TxMedia` Expo module supplies an app-private loopback HTTP URL to the existing native video player. The URL binds only `127.0.0.1`, uses an unpredictable per-view path, and supports GET, HEAD, single byte ranges, suffix ranges, 206 and 416. It never opens a new host-side public media endpoint. The existing paired connection performs every authorized `session.mediaPreview` or version-pinned `artifacts.get` read, whether routed over LAN or relay. Cloud workspace files use the existing version-checked `fs.read` API with the additive `mediaRange: true` option for audio/video.

The downloader requests up to 262,143 bytes per block, stores each block once and prioritizes missing ranges during playback or seeking. Both paired RPCs round binary reads down to a multiple of three bytes. Matching that boundary avoids a second request for a single leftover byte on every block. Smaller relay frames can still split a block across multiple requests. The remaining blocks continue downloading during viewing. Native reads wait for committed blocks, not merely the length of a sparse file. Only a complete file is renamed out of `.partial` and made available for replay or sharing. The player keeps its source when downloading completes; the next view can use the finished file. Neither the player path nor its read-ahead assembles a large video in JS memory.

Closing an incomplete viewer, changing host/session, eviction, unmount, abort, changed media metadata, invalid ranges and write failures close the server and remove partial storage. Late RPC responses are ignored. Retry creates a fresh download. Finished caches are bounded by the owning view and checked for OS eviction before reuse; a failed existence check is a cache miss. Published artifact selections refresh the manifest for latest, reuse an unchanged immutable version, and pin that version for transfer; they are not a permanent offline library. A process killed without cleanup can leave cache files for the OS to evict; these files are never rediscovered as completed downloads.

## Preview retention and cancellation

Paired and cloud preview loaders keep the selected transcript or artifact preview alive by path, including when a stream completes and its URI changes. Pending transfers and retained selections do not count toward the inactive cache limit (12 entries by default). Completed inactive entries still evict in insertion/update order; releasing a selection applies that limit again. Closing or switching a viewer cancels its unfinished load. Session cleanup releases all cached streams and files, including retained selections.

Canceling a cloud document stops subsequent range reads and prevents a `/workspace/` absolute-path fallback or version-conflict retry. An already-sent request may finish, but its result cannot restore the canceled preview; late cache files are removed. Ordinary uncanceled workspace fallback remains supported.

Bare, relative and Windows attachment references recognize MP3, M4A, AAC, WAV, OGG, FLAC, AIFF, CAF and USDZ, subject to the existing path and link restrictions. Extension-only chat audio carries audio MIME metadata, so artifact selection waits for a tap before downloading it. Inline and streamed playback share case-insensitive MIME-to-suffix handling, and cached RTF documents retain `.rtf`.

## Preview behavior and limits

- **A new native app build is required on both platforms.** Expo Go or an old installed development client cannot acquire these capabilities via a JS update. No new package dependency was added; the module uses platform libraries and ExpoModulesCore already in the app.
- iOS uses [Quick Look](https://developer.apple.com/documentation/QuickLook/QLPreviewController) for completed documents it can preview. Android renders PDFs in-app with [PdfRenderer](https://developer.android.com/reference/android/graphics/pdf/PdfRenderer), one bounded page at a time, with Previous/Next controls. Android's other document formats use an installed system viewer via a read-granted content URI, with an actionable Share or save fallback if none exists. Share uses a real file URI on iOS and FileProvider content URI on Android. Automatically selected artifact documents show Open preview without launching a viewer. A tapped transcript document can open directly. Audio uses the native player with playback controls, and completed audio files can be shared or saved.
- Markdown/text retain the existing inline renderer; HTML/SVG do not bypass the existing text/sandbox rules. Images and host-extracted thumbnails retain their existing loading paths. The #2208 host token/path resolution and issue-media handling remain intact. Issue descriptions/comments retain their existing external web-link handling; media already resolved into session/chat attachments reaches the same loader. No tracker-specific authentication path was replaced.
- Streaming depends on the device's codecs/container support, not just the extension. No transcoding is performed. MP4/MOV can request an index at the tail before playing. Unsupported codecs can still be downloaded and shared. PDF preview waits for the complete document; Android's bounded page preview is not a full PDF editor/search/form/zoom implementation, and protected or damaged PDFs can fail with a fallback.
- Background **read-ahead during viewing** is supported. Background **OS execution** is not promised: iOS/Android may suspend JS, the paired socket, and the local server after switching apps or locking the device. Keep TerminalX visible to finish a download. A stalled request times out after 30 seconds; reopen/retry after interruption. There is no background transfer service.
- Existing range-capable paired hosts work without a public URL. New hosts add a cheap size/modification-time revision to reject changes during a download; older hosts without that field cannot detect same-size edits. Legacy hosts which reject offset reads must be updated. Updated cloud hosts accept `fs.read({ mediaRange: true })` for recognized audio/video up to 8 GiB. Each read remains bounded by `PART_BYTES` (384 KiB; the mobile pump requests 256 KiB), uses the same participant authorization and confined path resolution, and checks the metadata revision before and after reading. This opt-in mode omits the whole-file hash and content etag; it cannot be used for optimistic editor writes. Ordinary editor reads/writes retain the 32 MiB limit and etag semantics. Older hosts still apply their 32 MiB limit and first-read hash; larger cloud media requires an updated runtime. Team-artifact delivery retains its existing provider limits.

## Source coverage

| Source | Progressive playback through the new cache | Remaining limit |
| --- | --- | --- |
| Paired session files and `chat-media:` tokens, over LAN or relay | Yes, using `session.mediaPreview` offset reads | Requires a range-capable host and a native module build; older hosts lack same-size mutation detection. |
| Local published artifacts | Yes, using version-pinned `artifacts.get` ranges | The existing 25 MiB artifact publishing limit, authorization and supported containers still apply. Larger session files use the paired file path. |
| Cloud workspace video/audio with recognized extensions | Yes, using version-pinned `fs.read`; `/workspace/` paths are normalized | Updated runtimes allow bounded `mediaRange` reads up to 8 GiB without hashing the entire file. Older hosts retain the 32 MiB limit and first-read hash. |
| Cloud extensionless files or unrecognized video extensions | No progressive routing | The current cloud loader selects streaming by known extension. These files retain the existing full-file reader or are not recognized as media links. |
| Team artifacts | No new progressive transport | `teamArtifacts.get` retains its existing bounded inline/provider response. Local-artifact streaming does not imply team-artifact streaming. |
| External issue/tracker links | No new authenticated range/cache path | Existing web-link behavior remains; imported session attachments use the paired path above. |
| Direct public HTTP(S) player URLs | Native player behavior only | This change does not add background completion or shared disk caching to arbitrary external URLs. |

## Automated checks

From the repository root:

```sh
pnpm --dir mobile exec tsc --noEmit
pnpm exec tsc --noEmit
pnpm --dir mobile test src/data/media-preview-lifecycle.test.tsx src/data/host-api.streaming.test.ts src/data/media-stream.test.ts src/data/host-api.test.ts src/data/use-transcript-tools.test.tsx src/data/use-artifacts-customizations.test.tsx src/ui/transcript-tools/NativeDocumentActions.test.tsx src/ui/transcript-tools/MediaPreviewRow.test.tsx src/ui/transcript-tools/VideoPreview.test.tsx src/data/media-path.test.ts src/pro631-transcript-tools-ui.test.tsx src/pro641-artifacts-settings-ui.test.tsx src/data/phase4-host-api.test.ts src/transport/connection.test.ts
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-default-features --lib media_
node mobile/scripts/media-stream/check-player.mjs
```

The player check requires macOS, Xcode command-line tools and ffmpeg. It generates a silent synthetic 90-second H.264 fixture (~45 MB), throttles native cache writes to one block every 80 ms, plays through AVPlayer, seeks to 60 seconds before completion, compares the complete cached bytes and replays locally. It runs both front-index and tail-index MP4s and checks HTTP suffix/HEAD/invalid ranges and partial-file cleanup. Temporary files are removed on exit.

The Kotlin server check can also run on a JVM without an emulator:

```sh
kotlinc mobile/modules/tx-media/android/src/main/java/expo/modules/txmedia/MediaCache.kt mobile/scripts/media-stream/MediaCacheCheck.kt -include-runtime -d /tmp/terminalx-media-check.jar
java -jar /tmp/terminalx-media-check.jar
```

Native module build checks after Expo prebuild and dependency installation:

```sh
# From mobile/android, with JAVA_HOME and ANDROID_HOME set locally:
./gradlew :tx-media:compileDebugKotlin --no-daemon
# From the repository root:
xcodebuild -project mobile/ios/Pods/Pods.xcodeproj -scheme TxMedia -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath mobile/dist/media-ios-build build
```

## Observed evidence

Validated on 2026-12-29, from base `9abdca1a14720c2a3005a96b99a403ae899627dc`:

- The initial targeted mobile run passed 215 tests in 15 files; mobile and root TypeScript checks passed. Eight relevant Rust media tests passed with the headless library build.
- Both new host-api streaming regressions failed against the original `host-api.ts` because no early player source was delivered; they passed with this implementation.
- Front-index MP4: playback at 2,621,440 / 45,006,695 bytes; successful 60-second seek at 2,883,584 bytes; all remaining bytes arrived; complete cache replay advanced with zero host reads.
- Tail-index MP4: playback at 3,325,799 / 45,006,695 bytes; 60-second seek at 3,587,943 bytes; complete cache replay advanced with zero host reads.
- Swift and Kotlin actual HTTP cache tests passed. Kotlin's check requests an unfilled seek block, supplies that block, and receives the exact requested bytes before the file is complete. The native Android module and iOS simulator module both built successfully.
- The JS/component tests cover early delivery through existing authenticated RPCs, version-pinned artifacts, limited relay-sized chunks, seek priority, no repeated block writes, cache replay, cancellation/late responses, invalid/changed/truncated data, disk failure, retry, source continuity, PDF auto-preview, native Share and unsupported-format fallback. The host tests cover confinement, opaque paths, document/audio MIME handling, relay envelope sizes and revision changes.
- The [light and dark comparison](evidence/document-controls-light-dark.png) shows the production document controls at 320 pixels per column. The fallback message also wrapped without clipping at 360 pixels. The [390-pixel dark view](evidence/document-controls-dark.png) comes from the fixture served by `node mobile/scripts/media-stream/visual.mjs`. The browser fixtures simulate native preview availability.

The AVPlayer evidence runs the production Swift cache on macOS. It is not a physical iPhone/Android measurement, a live paired-device relay bandwidth test, or a native PDF UI interaction. Native PDF integration is covered by module builds and component regressions, with independent simulator/emulator interaction evidence below. Physical-device playback and presentation, background suspension and the full shipped application build remain untested. No existing simulator, device pairing, or other session was modified.

## Additional supplied-fixture and cloud verification

The two silent 75-second H.264 fixtures each contain 14,117,458 bytes. The `moov` atom appears at byte 32 in `faststart.mp4` and byte 14,094,572 in `trailer.mp4`.

| Fixture | Bytes received when playback advanced | Bytes received at the successful 60-second seek | Completed local replay |
| --- | ---: | ---: | --- |
| `faststart.mp4` | 2,883,584 | 3,145,728 | Passed, zero host reads |
| `trailer.mp4` | 3,369,554 | 3,631,698 | Passed, zero host reads |

Both runs used the production Swift loopback cache and AVPlayer with the same 80 ms/block throttle, received all remaining bytes, checked exact cached contents, and passed suffix/HEAD/invalid-range and partial-file cleanup checks. These remain macOS native-cache checks, separate from a phone's actual paired/relay connection.

Three additional cloud-hook regressions verify early playable state before EOF, version-pinned reads, a tail-seek request ahead of sequential read-ahead, no duplicate block fetches, completed-cache replay with no further RPCs, an older host's 32 MiB refusal, and the missing-native-module error without attempting a whole-video JS read. The focused follow-up run passed 23 tests and mobile TypeScript checking passed. No production changes were needed for these fixtures.

## Simulator and emulator checks

After rebuilding both native modules, the final playback checks used the 14,117,458-byte tail-index MP4 in isolated test apps.

| Player | First frame | Bytes received at first frame | Bytes received at 60-second seek |
| --- | ---: | ---: | ---: |
| iOS simulator, AVPlayer | 1.51 s | 1,534,594 | 2,321,023 |
| Android emulator, Media3 | 2.62 s | 1,534,594 | 2,845,309 |

Both completed caches matched the source byte for byte. Android replayed the file after the HTTP listener closed. Both platforms opened a two-page PDF and supported navigation in both directions. Quick Look also opened a Word document on iOS 18.3.

The follow-up regressions cover automatic PDF selection without presentation, explicit native opening, chat video/audio progress and cancellation, withholding Share until the completed local file exists, stale cached metadata and player selection changes, generation invalidation before cached selections, cancellation while checking a cache file, late success/failure/stream callbacks, manifest revalidation and immutable-version reuse, explicit retries, disk-cache eviction/error, and PDF version pinning/incomplete-file cleanup. A 64 MiB cloud-hook test enters playable state and cancels after two bounded requests. Real host tests read and tail-seek a file above 32 MiB, reject changed revisions and escaped paths, retain the normal editor limit, omit media etags, and enforce the 8 GiB media ceiling.

The new cloud range option adds no public endpoint, relay bypass, or filesystem privilege. Disk space and native codec support still limit playback. Native audio controls and routing are covered by component tests; audio output on a physical device was not measured. Latest artifact checks fetch the small manifest again, not the full media payload. Failure and cancellation no longer cause the artifact browser's automatic first selection to loop.

All 240 focused mobile tests and 44 shared media and editor tests passed. Root and mobile TypeScript checks passed. The headless filesystem and Rust media filters passed 15 and 9 tests respectively, with one test in both sets.

## Playback identity review

The player now receives the stable stream object from transcript and artifact previews. It retains an existing source only when that same stream completes, the incoming URI is its completed file, and the currently playing URI is the source supplied by that stream. No URL scheme or host prefix identifies a download. Other selections and later cache replays use their incoming source.

The unchanged cleartext guard and player/preview integration checks passed: 39 tests across four files, plus mobile TypeScript. A regression first demonstrated stale-source retention for an unrelated source carrying old cache metadata, then passed with explicit stream identity. Additional regressions cover different streams sharing a cache path and a source that does not belong to the supplied stream.

The full mobile suite passed 2,881 tests and skipped two. The one failing subtitle assertion in `conversation-screen.test.tsx` also failed on the unchanged base commit. It expects the project and machine names together, while the UI places the branch name between them.

## Preview lifetime follow-up

Regression checks cover a two-block paired/cloud video completing while 12 image loads are pending, continued playback as those images finish, inactive eviction after viewer release, multiple retainers and session/unmount cleanup. Cloud document cancellation covers relative, `/workspace/` and absolute paths, interrupted fallback, conflict retry, and late cache-file deletion. Metadata checks cover all eight audio extensions, USDZ path detection, case/parameter handling, RTF cache suffixes, explicit audio selection and actionable range/metadata errors.

The follow-up passed 208 focused mobile tests, 13 shared file-reader tests and both TypeScript checks. The full mobile suite passed 2,942 tests with two existing skips and the known subtitle assertion failure. No native code changed; this follow-up did not repeat native builds or device playback measurements. The [light and dark attachment controls](evidence/attachment-cards-light-dark.png) show the production audio/USDZ cards and retry messages in a React Native Web fixture with sample paths and error responses. Audio cards say “Tap to play” and the narrow error cards show the retry direction once.

The native integration follow-up passes a normalized bare MIME type to `native.create` while retaining the original host MIME metadata for transfer consistency checks. In local tests, the Swift and Kotlin caches each accepted and wrote all 14 audio and video cases. Three inputs included codec parameters. The tests used the production cache classes and synthetic bytes. They did not exercise playback on physical phones or a live relay.
