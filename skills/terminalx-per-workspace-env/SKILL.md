---
name: terminalx-per-workspace-env
description: >-
  Set up, review, debug, or validate TerminalX per-workspace environment recipes
  declared in `terminalx.yaml` (`environmentRecipes`), including user-owned
  `exe.dev` SSH-native persistent VMs, `*.exe.xyz` preview URLs, lifecycle
  scripts, and `terminalx vm recipe doctor` / `terminalx vm recipe scaffold`.
---

# TerminalX per-workspace environment recipes

This file is a discovery stub, not the usage guide. The full, version-matched guide is served by
the `terminalx` binary itself.

Use this skill when setting up or troubleshooting `terminalx.yaml` `environmentRecipes`,
scaffolding an `exe.dev` persistent VM recipe, verifying SSH/script prerequisites with
`terminalx vm recipe doctor`, or resolving `*.exe.xyz` preview URLs.

## Resolve the executable once

Use the first executable that exists, then keep using it for this session:

1. `terminalx` on `PATH`.
2. `tnx` on `PATH`.
3. `/Applications/TerminalX.app/Contents/MacOS/terminalx` when the app is installed there.

If none exists, ask the reader to open TerminalX → Settings → General and install the command
line tool. Do not guess a different executable.

## Load the full guide before editing recipes

```text
terminalx skills get terminalx-per-workspace-env
```

Read it first, then scaffold or run `terminalx vm recipe doctor <recipe-id>`.
