import { describe, expect, it } from "vitest";
import { graphitePrUrl, openPrTargetLabel, prExternalUrl } from "./prUrl";

describe("prUrl (PRO-255)", () => {
  const gh = "https://github.com/acme/app/pull/42";
  const linear = "https://linear.app/acme/issue/ENG-42/fix-login";

  it("maps github.com PR URLs to Graphite PR URLs", () => {
    expect(graphitePrUrl(gh)).toBe("https://app.graphite.dev/github/pr/acme/app/42");
    expect(graphitePrUrl("https://ghe.example.com/acme/app/pull/42")).toBeNull();
  });

  it("opens PRs in GitHub, Linear, or Graphite with clean fallbacks", () => {
    expect(prExternalUrl(gh, "github", linear)).toBe(gh);
    expect(prExternalUrl(gh, "linear", linear)).toBe(linear);
    expect(prExternalUrl(gh, "linear", null)).toBe(gh);
    expect(prExternalUrl(gh, "graphite", linear)).toBe("https://app.graphite.dev/github/pr/acme/app/42");
    expect(prExternalUrl("https://ghe.example.com/acme/app/pull/42", "graphite")).toBe("https://ghe.example.com/acme/app/pull/42");
  });

  it("gives readable button labels for each target", () => {
    expect(openPrTargetLabel("github")).toBe("Open on GitHub");
    expect(openPrTargetLabel("linear")).toBe("Open in Linear");
    expect(openPrTargetLabel("graphite")).toBe("Open in Graphite");
  });
});

describe("prUrl on GitLab", () => {
  const mr = "https://gitlab.com/acme/platform/app/-/merge_requests/7";

  it("names the forge on the button, GitHub unchanged", () => {
    expect(openPrTargetLabel("github", "github")).toBe("Open on GitHub");
    expect(openPrTargetLabel("graphite", "github")).toBe("Open in Graphite");
    expect(openPrTargetLabel("github", "gitlab")).toBe("Open on GitLab");
    expect(openPrTargetLabel("linear", "gitlab")).toBe("Open in Linear");
    // Graphite reviews GitHub's pull requests only: a merge request opens on GitLab.
    expect(openPrTargetLabel("graphite", "gitlab")).toBe("Open on GitLab");
    expect(prExternalUrl(mr, "graphite")).toBe(mr);
  });
});
