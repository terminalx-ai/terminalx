import { describe, expect, it } from "vitest";
import { forgeName, forgeOfPrUrl, isGitlab, isMergeRequestUrl, prNoun, prNounTitle, prShort } from "./forgeWords";

describe("forge words", () => {
  it("say pull request on GitHub, and on a project whose forge is not known yet", () => {
    for (const forge of ["github", "githubUnavailable", "localOnly", undefined, null] as const) {
      expect([isGitlab(forge), forgeName(forge), prNoun(forge), prNounTitle(forge), prShort(forge)]).toEqual([false, "GitHub", "pull request", "Pull request", "PR"]);
    }
  });

  it("say merge request on GitLab", () => {
    for (const forge of ["gitlab", "gitlabUnavailable"] as const) {
      expect([isGitlab(forge), forgeName(forge), prNoun(forge), prNounTitle(forge), prShort(forge)]).toEqual([true, "GitLab", "merge request", "Merge request", "MR"]);
    }
  });

  it("know a merge request by its address alone", () => {
    for (const url of ["https://gitlab.com/acme/app/-/merge_requests/12", "https://code.example.com/acme/platform/web/-/merge_requests/3/"]) {
      expect([isMergeRequestUrl(url), forgeOfPrUrl(url)]).toEqual([true, "gitlab"]);
    }
    for (const url of ["https://github.com/acme/app/pull/12", "https://gitlab.com/acme/app/merge_requests/12", "https://gitlab.com/acme/app/-/merge_requests/0", "not a url", "", null, undefined]) {
      expect([isMergeRequestUrl(url), forgeOfPrUrl(url)]).toEqual([false, undefined]);
    }
  });
});
