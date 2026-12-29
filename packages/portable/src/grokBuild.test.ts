import { describe, expect, it } from "vitest";
import {
  describeGrokBuildSseFrame,
  formatArtifactBytes,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  grokBuildStatusLabel,
  grokBuildStatusTone,
  isGrokBuildActiveStatus,
  isGrokBuildTerminalStatus,
  isSafeHttpsUrl,
  normalizeGrokBuildRepository,
  parseGrokBuildSseBuffer,
  validateGrokBuildLaunch,
} from "./grokBuild";

describe("grokBuild portable helpers", () => {
  it("normalizes GitHub repository URLs and rejects invalid ones", () => {
    expect(normalizeGrokBuildRepository("https://github.com/acme/widgets.git")).toBe("https://github.com/acme/widgets");
    expect(normalizeGrokBuildRepository("  https://github.com/acme/widgets  ")).toBe("https://github.com/acme/widgets");
    expect(normalizeGrokBuildRepository("https://gitlab.com/acme/widgets")).toBeNull();
    expect(normalizeGrokBuildRepository("https://github.com/../widgets")).toBeNull();
    expect(grokBuildRepoShortName("https://github.com/acme/widgets.git")).toBe("acme/widgets");
  });

  it("enforces Ubuntu-only branch selection and prompt limits on launch validation", () => {
    expect(
      validateGrokBuildLaunch({
        repository: "https://github.com/acme/widgets",
        platform: "ubuntu",
        branch: "feature/test",
        prompt: "Run tests",
      }),
    ).toEqual({});

    expect(
      validateGrokBuildLaunch({
        repository: "https://github.com/acme/widgets",
        platform: "macos",
        branch: "main",
        prompt: "Build app",
      }).branch,
    ).toMatch(/Ubuntu/);

    expect(
      validateGrokBuildLaunch({
        repository: "https://github.com/acme/widgets",
        platform: "windows",
        branch: "",
        prompt: "Build app",
      }),
    ).toEqual({});

    expect(
      validateGrokBuildLaunch({
        repository: "not-a-repo",
        platform: "macos",
        prompt: "   ",
      }),
    ).toMatchObject({
      repository: expect.any(String),
      prompt: expect.any(String),
    });
  });

  it("maps platform labels, statuses, tones, and error messages", () => {
    expect(grokBuildPlatformLabel("macos")).toBe("macOS");
    expect(grokBuildPlatformLabel("windows")).toBe("Windows");
    expect(grokBuildPlatformLabel("ubuntu")).toBe("Ubuntu");

    expect(grokBuildStatusLabel("launching")).toBe("Starting");
    expect(grokBuildStatusLabel("creating")).toBe("Starting VM");
    expect(grokBuildStatusTone("running")).toBe("working");
    expect(grokBuildStatusTone("finished")).toBe("done");
    expect(grokBuildStatusTone("error")).toBe("attention");
    expect(isGrokBuildActiveStatus("waiting")).toBe(true);
    expect(isGrokBuildActiveStatus("finished")).toBe(false);
    expect(isGrokBuildTerminalStatus("archived")).toBe(true);

    expect(grokBuildErrorMessage("grok_build_branch_unsupported")).toMatch(/Ubuntu/);
    expect(grokBuildErrorMessage("grok_build_platform_unavailable")).toMatch(/beta operating system/);
    expect(grokBuildErrorMessage("cloud_provider_rate_limited", { retryAfterSeconds: 30 })).toMatch(/30 seconds/);
    expect(grokBuildErrorMessage("cloud_provider_secure_input_unavailable")).toMatch(/Secure system credential input/);
    expect(grokBuildErrorMessage("account_signed_out")).toMatch(/Sign in/);
    expect(grokBuildErrorMessage("account_context_changed")).toMatch(/account or organization changed/);
    expect(grokBuildErrorMessage("cloud_organization_unavailable")).toMatch(/organization is no longer available/);
    expect(grokBuildErrorMessage("cloud_workspace_unavailable")).toMatch(/try again without changing anything, so that a second one is not started/);
    expect(grokBuildErrorMessage("sso_reauth_required")).toMatch(/SSO sign-in/);

    expect(isSafeHttpsUrl("https://cursor.com/agents")).toBe(true);
    expect(isSafeHttpsUrl("http://cursor.com/agents")).toBe(false);
    expect(isSafeHttpsUrl("tel:+15551234567")).toBe(false);
    expect(isSafeHttpsUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpsUrl("https://example.com/a b")).toBe(false);
    expect(isSafeHttpsUrl(null)).toBe(false);
  });

  it("parses incremental SSE frames and describes events cleanly", () => {
    const chunk = [
      "id: ev-1\nevent: status\ndata: {\"status\":\"RUNNING\"}\n\n",
      "event: heartbeat\ndata: {}\n\n",
      "id: ev-2\nevent: assistant\ndata: {\"delta\":\"Testing on macOS VM\"}\n\n",
      "event: tool_call\ndata: {\"toolName\":\"bash\",\"command\":\"pnpm test\"}\n\n",
      "event: assistant\ndata: {\"delta\":\"incomp",
    ].join("");

    const { frames, rest } = parseGrokBuildSseBuffer(chunk);
    expect(frames).toHaveLength(4);
    expect(rest).toBe("event: assistant\ndata: {\"delta\":\"incomp");

    expect(describeGrokBuildSseFrame(frames[0]!)).toEqual({ kind: "status", text: "Status: Running" });
    expect(describeGrokBuildSseFrame(frames[1]!)).toBeNull();
    expect(describeGrokBuildSseFrame(frames[2]!)).toEqual({ kind: "assistant", text: "Testing on macOS VM" });
    expect(describeGrokBuildSseFrame(frames[3]!)).toEqual({ kind: "tool_call", text: "bash: pnpm test" });
    expect(formatArtifactBytes(1536)).toBe("1.5 KB");
  });
});
