# TerminalX Self-Hosted Deployment Guide (`terminalx-serve`)

Deploy the headless `terminalx-serve` runtime on your own infrastructure with hardened containers, optional `Noise_NK` end-to-end encrypted relaying, 1Password Connect secret injection, and RFC 9449 DPoP scoped authentication.

## 1. Multi-Arch Docker Image (`linux/amd64` + `linux/arm64`)

Build the headless runtime (`--no-default-features`, zero WebView/GTK/audio dependencies) from the repository root:

```bash
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -f infra/self-hosted/Dockerfile.serve \
  -t ghcr.io/terminalx/terminalx-serve:latest \
  .
```

Image hardening defaults:
- Runs strictly as non-root UID/GID `10001:10001` (`terminalx`).
- Compatible with `--read-only` root filesystem (`TERMINALX_HOME=/var/lib/terminalx`, `XDG_RUNTIME_DIR=/run/terminalx`).
- Uses `tini` as PID 1 for clean signal forwarding and child-process reaping.
- Built-in `HEALTHCHECK` validating binary execution and state directory readiness.

## 2. Docker Compose Quickstart

Start `terminalx-serve` alone (direct loopback listener on port `6768`):

```bash
docker compose -f infra/self-hosted/docker-compose.yml up -d
```

Start with the optional self-hosted `Noise_NK` relay service:

```bash
TERMINALX_RELAY_ENDPOINT="wss://relay.example.internal:8443" \
  docker compose -f infra/self-hosted/docker-compose.yml --profile relay up -d
```

Compose hardening defaults:
- `read_only: true` with dedicated `tmpfs` mounts (`/run/terminalx`, `/tmp`).
- `cap_drop: [ALL]` and `security_opt: ["no-new-privileges:true"]`.
- Explicit memory (`2G`) and PID (`512`) limits.

## 3. Enterprise Secrets (1Password Connect) & DPoP Scoped Auth

TerminalX resolves `op://<vault>/<item>[/<section>]/<field>` references on demand only after explicit operator approval (`SecretRequestCard`), injecting values directly into isolated child-process environments (`ChildEnvInjection`) so raw secrets **never enter LLM context, transcripts, or serialized IPC payloads**.

Configure 1Password Connect via environment variables or a mounted secret file:

```bash
OP_CONNECT_HOST="https://connect.example.internal:8443"
OP_CONNECT_TOKEN_FILE="/run/secrets/op_connect_token"
```

> **Security note:** Plaintext `http://` Connect URLs are rejected except on loopback (`127.0.0.1` / `localhost` / `::1`) sidecars.

For remote machines and delegated sub-agents, enable RFC 9449 DPoP proof verification (`typ: "dpop+jwt"`, ES256/EdDSA JWK thumbprint binding, `ath` access-token hash binding, and single-use `jti` replay protection) paired with monotonic scope narrowing so delegated tokens can only hold a strict subset of parent scopes.

## 4. Declarative NixOS Module

Import [`nixos/terminalx-serve.nix`](./nixos/terminalx-serve.nix) in your NixOS host configuration:

```nix
{ pkgs, ... }:
{
  imports = [ ./infra/self-hosted/nixos/terminalx-serve.nix ];

  services.terminalx-serve = {
    enable = true;
    package = pkgs.terminalx-serve;
    projectRoot = "/srv/workspaces";
    memoryMax = "4G";

    relay = {
      enable = true;
      endpoint = "wss://relay.example.internal:8443";
      linkFile = "/run/secrets/terminalx-relay-link.json";
      noisePublicKeyFile = "/etc/terminalx/noise-relay.pub";
    };

    onePasswordConnect = {
      enable = true;
      host = "https://connect.example.internal:8443";
      environmentFile = "/run/secrets/terminalx-op-connect.env";
    };
  };
}
```

The NixOS unit enforces `DynamicUser = true`, `ProtectSystem = "strict"`, `ProtectHome = true`, `PrivateTmp = true`, `NoNewPrivileges = true`, `CapabilityBoundingSet = ""`, and `MemoryMax`. Never store `OP_CONNECT_TOKEN` or relay link files in the Nix store; provision them via `sops-nix` or `agenix`.
