# Contributing to TerminalX

## Checks

```sh
pnpm exec tsc --noEmit
pnpm vitest run
pnpm lint:type-scale
cd src-tauri && cargo clippy --all-targets -- -D warnings
cd src-tauri && cargo test
```

## Notes

- Isolate dev state with `TERMINALX_HOME=~/.raccoon-dev pnpm tauri:dev`.
- When `pnpm tauri:dev` is running, set `CARGO_TARGET_DIR=$PWD/target/check` for `cargo` commands.
- Validate commit messages with `node scripts/check-commit-msg.mjs <file>`.
