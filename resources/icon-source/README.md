# TerminalX Legacy icon sources

Release assets vendored and in-app mark adapted from `dudhatparesh/terminalx-app-v3` at commit
`6e07f4ba0ab39dd61ae7cfc69cb53380ad38a47a` (MIT; see `LICENSE`):

| Upstream path | Local source |
| --- | --- |
| `resources/build/icon.icns` | `resources/icon-source/legacy.icns` |
| `mobile/assets/icon.png` | `mobile/assets/icon.png` |
| `mobile/assets/adaptive-icon.png` | `mobile/assets/adaptive-icon.png` |
| `resources/icon-source/icon.icon/Assets/logo.svg` | `resources/icon-source/logo.svg` (adapted) |

The ICNS was built by Legacy's `resources/icon-source/generate.sh` from its
Icon Composer project. Its 16/32/64px slots are already trimmed; larger slots
retain the macOS inset. Keeping that compiled source avoids requiring Xcode
or regenerating the artwork differently on each machine.

The development badge geometry and colour follow Legacy's
`resources/icon-dev.png`: a 58px disc, 9px from the bottom/right of a 256px
canvas, filled `#ff6b2b`, with a white D and no outline.

The in-app `logo.svg` keeps the Legacy geometry's character. The arrow now
slightly overshoots the shared top and foot, and the cross and line share
both edges. The 16 and 24 point cuts have opaque crosses and whole underline
rows. The menu uses the 16 point cut centred in an 18 point template.

Edit the master and both small cuts there. Run `node scripts/sync-mark.mjs`
to derive the AppKit template and the portable paths used by Home and the
phone. Run it with `--check` to verify both.

The original Icon Composer project is absent. Keep the compiled Legacy icon,
mobile launchers and byte comparison intact until a separately reviewed icon
build is available. Record new provenance here and in
`THIRD-PARTY-NOTICES.md` before following `docs/RELEASING.md`.
