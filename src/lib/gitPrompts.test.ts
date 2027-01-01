import { describe, expect, it } from "vitest";
import { setPrefs } from "./prefs";
import { buildCommitAndPushPrompt, buildCreatePrPrompt, createPrInstructions, buildPullLatestPrompt, githubCompareUrl, gitlabNewMergeRequestUrl } from "./gitPrompts";

describe("gitPrompts (PRO-253)", () => {
  it("builds a Create PR prompt with commit, push -u, diff review, <80 char title, <=5 sentences, and PR template guidance", () => {
    const prompt = buildCreatePrPrompt({
      branch: "raccoon/add-stack",
      base: "main",
      remote: "origin",
      templatePath: ".github/pull_request_template.md",
      extraInstructions: "Include a testing section with exact commands.",
    });
    expect(prompt).toContain("git push -u origin raccoon/add-stack");
    expect(prompt).toContain("git diff origin/main...HEAD");
    expect(prompt).toContain("gh pr create --base main");
    expect(prompt).toContain("under 80 characters");
    expect(prompt).toContain("five sentences");
    expect(prompt).toContain(".github/pull_request_template.md");
    expect(prompt).toContain("Include a testing section with exact commands.");
    expect(prompt).not.toContain("--draft");
  });

  it("supports draft PRs and user-provided title/body verbatim", () => {
    const prompt = buildCreatePrPrompt({
      branch: "feat/x",
      base: "develop",
      draft: true,
      title: "Fix retry race",
      body: "Custom body text",
    });
    expect(prompt).toContain("draft pull request");
    expect(prompt).toContain("gh pr create --base develop --draft");
    expect(prompt).toContain('Use this exact title: "Fix retry race".');
    expect(prompt).toContain("Custom body text");
  });

  it("tells the agent that it may stack pull requests only while the person lets agents do it", () => {
    expect(buildCreatePrPrompt({ extraInstructions: "Name the tests." })).not.toContain("gh stack");
    expect(createPrInstructions("")).toBe("");
    setPrefs({ useStackedPrs: true });
    try {
      const prompt = buildCreatePrPrompt({ extraInstructions: "Name the tests." });
      expect(prompt).toMatch(/Additional PR instructions:\nName the tests\.\n\nYou may split this work .*`gh stack`/);
      expect(createPrInstructions("  ")).toMatch(/^You may split/);
    } finally {
      setPrefs({ useStackedPrs: false });
    }
  });

  it("builds a Commit and push prompt that ends with push -u", () => {
    const prompt = buildCommitAndPushPrompt("feat/login", "upstream");
    expect(prompt).toContain("commit");
    expect(prompt).toContain("git push -u upstream feat/login");
  });

  it("builds Pull latest prompts honoring pull.rebase", () => {
    const rebasePrompt = buildPullLatestPrompt({ branch: "feat/a", target: "origin/main", rebase: true, dirty: true });
    expect(rebasePrompt).toContain("Rebase `feat/a` onto `origin/main`");
    expect(rebasePrompt).toContain("Preserve all uncommitted");

    const mergePrompt = buildPullLatestPrompt({ branch: "feat/a", target: "origin/main", rebase: false });
    expect(mergePrompt).toContain("Merge `origin/main` into `feat/a`");
  });

  it("builds GitHub compare URLs from HTTPS, SSH, and ssh:// remotes", () => {
    expect(githubCompareUrl("https://github.com/acme/app.git", "main", "raccoon/fix-bug")).toBe(
      "https://github.com/acme/app/compare/main...raccoon/fix-bug?expand=1",
    );
    expect(githubCompareUrl("git@github.com:acme/app.git", "release/1.0", "feat/a b")).toBe(
      "https://github.com/acme/app/compare/release/1.0...feat/a%20b?expand=1",
    );
    expect(githubCompareUrl("ssh://git@github.enterprise.local/team/repo.git", "main", "topic")).toBe(
      "https://github.enterprise.local/team/repo/compare/main...topic?expand=1",
    );
    expect(githubCompareUrl("/local/repo.git", "main", "topic")).toBeNull();
  });
});

describe("GitLab's new merge request link", () => {
  it("keeps the whole project path, nested groups too, from HTTPS and SSH remotes", () => {
    expect(gitlabNewMergeRequestUrl("https://gitlab.com/acme/app.git", "raccoon/fix-bug")).toBe(
      "https://gitlab.com/acme/app/-/merge_requests/new?merge_request[source_branch]=raccoon/fix-bug",
    );
    expect(gitlabNewMergeRequestUrl("git@gitlab.example.com:acme/platform/app.git", "feat/a b")).toBe(
      "https://gitlab.example.com/acme/platform/app/-/merge_requests/new?merge_request[source_branch]=feat/a%20b",
    );
    expect(gitlabNewMergeRequestUrl("ssh://git@gitlab.example.com/team/sub/repo.git", "topic")).toBe(
      "https://gitlab.example.com/team/sub/repo/-/merge_requests/new?merge_request[source_branch]=topic",
    );
  });

  it("builds nothing without a project path or a branch", () => {
    expect(gitlabNewMergeRequestUrl("/local/repo.git", "topic")).toBeNull();
    expect(gitlabNewMergeRequestUrl("https://gitlab.com/app.git", "topic")).toBeNull();
    expect(gitlabNewMergeRequestUrl("https://gitlab.com/acme/app.git", " ")).toBeNull();
    expect(gitlabNewMergeRequestUrl(null, "topic")).toBeNull();
  });
});
