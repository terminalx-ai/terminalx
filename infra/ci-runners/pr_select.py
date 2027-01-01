#!/usr/bin/env python3
"""Select fast PR CI lanes from the merge-base diff without weakening coverage.

Reuses `macos-rust.py`'s audited path rules so PR selection shares the same
cross-tree dependency graph as `main` CI. Root inputs (lockfile, tsconfig,
Vite config, schemas, test setup, workflows) force full Vitest instead of
diff-reachable `--changed`. Pure documentation diffs skip heavy lanes.
"""

import argparse
import importlib.util
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_selector():
    spec = importlib.util.spec_from_file_location("macos_rust", HERE / "macos-rust.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# Root inputs whose change can affect any frontend test regardless of import graph.
ROOT_INPUTS = (
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.node.json",
    "vite.config.ts",
    ".nvmrc",
    "patches/",
    "schemas/",
    "src/test/",
    ".github/workflows/",
    "infra/ci-runners/",
)

# Policy / workflow paths that require the CI policy unittest suite on PRs.
CI_POLICY_PATHS = (
    ".github/workflows/",
    "infra/ci-runners/",
    "scripts/release/",
    "scripts/webkit/run-all.mjs",
    "scripts/test_icons.py",
    "resources/icon-source/",
    "src-tauri/.config/nextest.toml",
)

# Documentation-only files/folders that never affect builds, runtime, or tests.
# CHANGELOG.md is intentionally excluded because desktop sources import it.
DOCS_ONLY_EXACT = {"README.md", "CONTRIBUTING.md", "AGENTS.md", "CLAUDE.md", "LICENSE", "SECURITY.md", "CODE_OF_CONDUCT.md"}
DOCS_ONLY_PREFIXES = ("docs/",)


def is_doc_only_path(path: str) -> bool:
    return path in DOCS_ONLY_EXACT or any(path.startswith(prefix) for prefix in DOCS_ONLY_PREFIXES)


JS_SOURCE_EXTS = (".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", ".cjs")


def is_import_graph_tracked(path: str) -> bool:
    """Whether Vitest `--changed` reliably traces dependents of `path` via JS/TS imports."""
    return path.startswith(("src/", "packages/")) and path.endswith(JS_SOURCE_EXTS)


# Paths whose Vitest `--changed` dependents can reach tests that spawn `zsh`
# (specifically `src/lib/terminalDrop.test.ts` -> `src/lib/terminalDrop.ts` ->
# `src/lib/platform.ts` -> `packages/portable/src/platformProfiles.ts`).
NEEDS_ZSH_PREFIXES = (
    "src/lib/terminal",
    "src/components/terminal",
    "src/lib/platform",
    "packages/portable/src/platformProfiles",
)


def select_pr(base: str, head: str, changed: list[str] | None = None) -> dict[str, str]:
    selector = load_selector()
    if changed is None:
        merge_base, changed = selector.changed_files(base, head)
        found = selector.answers(base, head)
    else:
        merge_base = base
        found = {name: [p for p in changed if selector.matches(p, rules)] for name, rules in selector.RULES.items()}

    docs_only = bool(changed) and all(is_doc_only_path(p) for p in changed)
    frontend_paths = found.get("frontend", [])
    # Any non-JS/TS file that selects frontend (CSS, Rust contract files like
    # events.rs/lib.rs, schemas, fixtures, CHANGELOG.md) is read via fs.readFileSync
    # rather than Vite's module graph, so force the full Vitest suite.
    non_js_frontend = any(not is_import_graph_tracked(p) for p in frontend_paths)
    root_inputs = non_js_frontend or any(selector.matches(p, ROOT_INPUTS) for p in changed)
    ci_policy = any(selector.matches(p, CI_POLICY_PATHS) for p in changed)
    needs_zsh = root_inputs or any(p.startswith(NEEDS_ZSH_PREFIXES) for p in changed)

    return {
        "merge_base": merge_base,
        "docs_only": "true" if docs_only else "false",
        "frontend": "true" if (not docs_only and bool(found.get("frontend"))) else "false",
        "phone": "true" if (not docs_only and bool(found.get("phone"))) else "false",
        "rust": "true" if (not docs_only and bool(found.get("rust"))) else "false",
        "ci_policy": "true" if (not docs_only and ci_policy) else "false",
        "root_inputs": "true" if (not docs_only and root_inputs) else "false",
        "needs_zsh": "true" if (not docs_only and needs_zsh) else "false",
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--head", default="HEAD")
    args = parser.parse_args(argv)

    outputs = select_pr(args.base, args.head)
    for key, value in outputs.items():
        print(f"{key}={value}")
    if github_output := os.environ.get("GITHUB_OUTPUT"):
        with open(github_output, "a", encoding="utf-8") as stream:
            for key, value in outputs.items():
                stream.write(f"{key}={value}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
