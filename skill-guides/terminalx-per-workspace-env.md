---
name: terminalx-per-workspace-env
description: >-
  Configure, scaffold, and diagnose per-workspace environment recipes in
  `terminalx.yaml`, including user-owned `exe.dev` SSH-native persistent VMs.
---

# Per-Workspace Environment Recipes (`terminalx.yaml`)

TerminalX lets a repository declare reusable per-workspace environment recipes under
`environmentRecipes` in `terminalx.yaml`. The built-in `exe.dev` driver (`exe-dev`) is a
strict thin wrapper over your local OpenSSH client (`ssh exe.dev ...` and `ssh <vm>.exe.xyz`).

## Ownership & Safety Model

- **You own your account, SSH keys, and billing.** TerminalX never stores `exe.dev` API tokens,
  never embeds credentials in `terminalx.yaml`, and never manages provider billing.
- **Dry-run by default.** `terminalx vm recipe doctor <recipe-id>` validates configuration,
  lifecycle scripts, `*.exe.xyz` preview URLs, `ssh`, `~/.ssh/config`, and local SSH keys
  without provisioning VMs or incurring any cost. Live SSH probing only runs when you
  explicitly pass `--provision`.
- **Strict preview URL boundaries.** For `provider: exe.dev`, `previewUrlTemplate` defaults to
  `https://{vm}.exe.xyz` (and port-aware `https://{vm}.exe.xyz:{port}`) and must always resolve
  strictly to `https://*.exe.xyz`.

## Commands

Both commands run locally without requiring the TerminalX desktop app to be running. Add
`--json` for structured output.

```text
terminalx vm recipe scaffold exe.dev [--repo-path PATH] [--name ID] [--json]
terminalx vm recipe doctor RECIPE_ID [--repo-path PATH] [--provision] [--json]
```

## Quick Start (`exe.dev`)

1. Ensure you have a local OpenSSH key (for example `~/.ssh/id_ed25519`) registered with your
   own `exe.dev` account (`ssh exe.dev`).
2. Scaffold the recipe and executable thin-wrapper lifecycle hooks in your repository:

   ```text
   terminalx vm recipe scaffold exe.dev --name exe-dev
   ```

   This writes `terminalx.yaml` and executable scripts under `.terminalx/recipes/exe-dev/`:
   `create.sh`, `resume.sh`, `suspend.sh`, `destroy.sh`, and `setup.sh`.

3. Validate the setup locally (zero cost, no VMs created):

   ```text
   terminalx vm recipe doctor exe-dev
   ```

4. Optionally run a live SSH probe once local checks pass:

   ```text
   terminalx vm recipe doctor exe-dev --provision
   ```

## Example `terminalx.yaml`

```yaml
schemaVersion: 1
environmentRecipes:
  exe-dev:
    provider: exe.dev
    description: Persistent SSH-native workspace VM on exe.dev
    sshHost: exe.dev
    baseImage: ubuntu-24.04
    vmNamePrefix: exe-dev
    remotePort: 6768
    previewUrlTemplate: "https://{vm}.exe.xyz"
    lifecycle:
      create: .terminalx/recipes/exe-dev/create.sh
      resume: .terminalx/recipes/exe-dev/resume.sh
      suspend: .terminalx/recipes/exe-dev/suspend.sh
      destroy: .terminalx/recipes/exe-dev/destroy.sh
      setup: .terminalx/recipes/exe-dev/setup.sh
```

## Troubleshooting `vm recipe doctor`

- **`terminalx_yaml` failed**: Run `terminalx vm recipe scaffold exe.dev` in the repo root, or
  check syntax against `schemas/terminalx-yaml.schema.json`.
- **`preview_url_template` failed**: For `exe.dev`, use `https://{vm}.exe.xyz` or
  `https://{vm}.exe.xyz:{port}`. Non-HTTPS schemes, query strings, credentials, and non-`exe.xyz`
  domains are rejected.
- **`lifecycle_scripts` failed**: Ensure every referenced path stays inside the repository
  (no `..` traversal) and has executable permissions (`chmod +x .terminalx/recipes/<id>/*.sh`).
- **`ssh_keys` failed**: Create a key with `ssh-keygen -t ed25519` or point `~/.ssh/config`
  at your existing key using `IdentityFile`.
