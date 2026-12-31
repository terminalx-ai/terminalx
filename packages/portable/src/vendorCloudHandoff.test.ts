import { describe, expect, it } from "vitest";
import { agentBrandColor, agentName, lookupAgent } from "./agentMarks";
import { continuationPrompt, VENDOR_CLOUD_HANDOFF_NOTE } from "./continuation";

describe("vendor cloud agent marks and continuation handoff", () => {
  it("maps claude-cloud and codex-cloud to their parent brand marks and cloud display names", () => {
    expect(lookupAgent("claude-cloud")?.path).toBe(lookupAgent("claude")?.path);
    expect(lookupAgent("codex-cloud")?.path).toBe(lookupAgent("codex")?.path);
    expect(agentBrandColor("claude-cloud")).toBe(agentBrandColor("claude"));
    expect(agentName("claude-cloud")).toBe("Claude (Cloud)");
    expect(agentName("codex-cloud")).toBe("Codex (Cloud)");
  });

  it("includes the cloud file-sync note when handing off between local and vendor cloud", () => {
    const prompt = continuationPrompt(
      {
        sessionId: "s-1",
        tabId: "t-1",
        title: "Investigate auth",
        provider: "claude",
        providerSessionId: null,
        cwd: "/repo",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: "Check login",
        lastUpdate: "Checked login",
        partialCapture: "User: Check login\nAssistant: Checked login",
      },
      "focused",
      undefined,
      { vendorCloud: true },
    );
    expect(prompt).toContain(VENDOR_CLOUD_HANDOFF_NOTE);
  });
});
