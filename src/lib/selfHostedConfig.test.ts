import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../..");
const readInfra = (rel: string) => readFileSync(resolve(repoRoot, "infra/self-hosted", rel), "utf8");

describe("self-hosted deployment config invariants", () => {
  it("keeps read-only docker-compose HOME/TMPDIR on mounted tmpfs and uses a POSIX-safe relay healthcheck", () => {
    const compose = readInfra("docker-compose.yml");

    expect(compose).toContain("read_only: true");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toMatch(/cap_drop:\s*\r?\n\s*-\s*ALL/);

    // Writable tmpfs mounts at /run/terminalx and /tmp must match HOME and TMPDIR
    // (subpaths like /run/terminalx/home would be wiped empty by the tmpfs mount).
    expect(compose).toMatch(/^\s*HOME:\s*\/run\/terminalx\s*$/m);
    expect(compose).toMatch(/^\s*TMPDIR:\s*\/tmp\s*$/m);
    expect(compose).not.toContain("HOME: /run/terminalx/home");
    expect(compose).not.toContain("TMPDIR: /run/terminalx/tmp");

    // CMD-SHELL runs /bin/sh (dash on Debian slim), which does not support bash's /dev/tcp.
    expect(compose).not.toContain("/dev/tcp/");
    expect(compose).toContain("/proc/net/tcp");
  });

  it("types NixOS secret file options as strings so runtime paths are never copied into /nix/store", () => {
    const nix = readInfra("nixos/terminalx-serve.nix");

    expect(nix).toMatch(/linkFile\s*=\s*mkOption\s*\{\s*type\s*=\s*types\.nullOr\s+types\.str;/);
    expect(nix).toMatch(/noisePublicKeyFile\s*=\s*mkOption\s*\{\s*type\s*=\s*types\.nullOr\s+types\.str;/);
    expect(nix).toMatch(/environmentFile\s*=\s*mkOption\s*\{\s*type\s*=\s*types\.nullOr\s+types\.str;/);
    expect(nix).not.toContain("types.nullOr types.path");
  });

  it("publishes the terminalx-ai OCI source label and runs Dockerfile.serve as non-root UID 10001", () => {
    const dockerfile = readInfra("Dockerfile.serve");

    expect(dockerfile).toContain('org.opencontainers.image.source="https://github.com/terminalx-ai/terminalx"');
    expect(dockerfile).toContain("USER 10001:10001");
  });
});
