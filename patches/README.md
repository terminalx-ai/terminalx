# Pinned terminal dependency patch

`@xterm__addon-webgl@0.19.0.patch` fixes the reproduced last-owner warm-up
cancellation defect in @xterm/addon-webgl 0.19.0 (package commit
f447274f430fd22513f6adbf9862d19524471c04).

TextureAtlas owns one IdleTaskQueue and clears it before disposing its canvases.
The existing shared-atlas cache still chooses when the last owner releases the
atlas; nonlast-owner release does not cancel warm-up. The queue is reused after
clearTexture/warmUp cycles so disposal owns all pending warm-up callbacks, not
only the most recently created queue. Live glyph generation is unchanged.

The patch includes TypeScript source AND both published runtime entries:
package.json `main` is lib/addon-webgl.js, `module` is lib/addon-webgl.mjs.
Source-only edits would not fix the shipped app. The minified runtime edits are
literal counterparts of the source change, not a runtime monkeypatch. Removed
sourceMappingURL directives prevent the unchanged upstream maps from providing
incorrect generated positions; original map files remain in the package but
are not advertised by these patched entries. A rebuilt matching source map is
not supplied. License notices remain intact.

pnpm-workspace.yaml selects this exact version; pnpm-lock.yaml binds the patch
SHA256 and patched importer/snapshot. patch-manifest.json pins original and
expected installed bytes. A private frozen offline install and all three output
hashes were verified on 2026-10-27. Verify BOTH runtime hashes before interpreting
the unchanged real-addon focused regression:

    pnpm vitest run src/lib/terminalWebgl.real.test.ts -t 'atlas held-idle lifecycle' --reporter=verbose --maxWorkers=1 --no-file-parallelism

Do not convert cancellation failures to expected failures or bypass inconclusive
reachability guards. The original six-case run produced4 pass/2 failures with
93 raster calls after disposal in each failing case. The patched six-case run
passed all six selected cases (seven unrelated cases excluded by the filter).
Full project checks remain outstanding. No native memory reduction or acceptance
follows from this patch.

# Patched copy of ureq 2.12.1

`src-tauri/vendor/ureq` is the crate ureq 2.12.1 as published on crates.io
(SHA256 02d1a66277ed75f640d608235660df48c8e3c19f3b4edb6a263315626cc3c01d) with
`ureq@2.12.1.patch` applied. `[patch.crates-io]` in src-tauri/Cargo.toml selects
it for the desktop and for terminalx-serve. Both licences are in the copy; its
examples, tests and repository files are left out.

Why: macOS refuses to change the timeouts of a socket once the server has closed
it with part of the request unread. ureq resets them after it has read an
answer, and panicked when that failed. Release builds abort on a panic, so one
answer could end the app. The two changed places drop the connection instead of
pooling it, and still hand over the complete answer.

ureq knows the fault: https://github.com/algesten/ureq/issues/1219. It is
repaired for 3.x in their #1220, released in 3.5.1; 2.12.1 is the last 2.x. The
copy goes when the app moves to ureq 3.5.1 or later.

What the copy differs in, and that it differs in nothing else:

    scripts/check-vendored-ureq.sh

The regression test is src-tauri/tests/ureq_closed_socket.rs.

# Bounded highlight cache in `@streamdown/code@1.1.1`

`@streamdown__code@1.1.1.patch` bounds the module-global `p = new Map()` token
cache in `@streamdown/code/dist/index.js` to 64 LRU entries and detaches its
100-character prefix and suffix key slices from the parent source string.

Why: upstream `@streamdown/code@1.1.1` inserts every cache miss into `p` with no
eviction and builds cache keys with `code.slice(0, 100)` and `code.slice(-100)`,
which retains the full parent code string in V8 and JavaScriptCore. Combined
with `src/lib/codeHighlight.ts` appending a unique call counter to avoid hash
collisions, every streaming highlight permanently leaked several kilobytes.
