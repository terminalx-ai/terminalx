// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { SessionChangesModal } from "./components/SessionChangesModal";
import { parseAnsiLine } from "./components/pr/CheckLogModal";
import { MergePrSheet } from "./components/pr/MergePrSheet";
import type { PrSyncController } from "./data/use-pr-sync";
import type { HostApi } from "./data/host-api";
import type {
  GitConflictsResult,
  PrChecksResult,
  PrConversationResult,
  PrInfoResult,
  PrReviewThreadsResult,
  PrStackResult,
  PullRequest,
} from "./data/phase2-types";

const schemeState = vi.hoisted(() => ({ scheme: "dark" as "dark" | "light" }));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000001" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>
      {children}
    </div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
    Image: ({ source, accessibilityLabel }: any) => <img src={source?.uri} alt={accessibilityLabel ?? ""} />,
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        disabled={!editable}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    useColorScheme: () => schemeState.scheme,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
      visible ? <div role="dialog">{children}</div> : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState }: any) => (
      <button
        type="button"
        role={accessibilityRole === "tab" ? "tab" : accessibilityRole === "switch" ? "switch" : accessibilityRole === "radio" ? "radio" : "button"}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        aria-checked={accessibilityState?.checked}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    FlatList: ({ data, renderItem }: any) => (
      <div>{(data ?? []).map((item: unknown, index: number) => <div key={index}>{renderItem({ item, index })}</div>)}</div>
    ),
  };
});

vi.mock("./ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette:
      schemeState.scheme === "light"
        ? {
            page: "#f8f7f4",
            card: "#ffffff",
            raised: "#f2f0ec",
            selected: "#e5e1da",
            ink: "#29282b",
            muted: "#706d70",
            faint: "#999599",
            accent: "#a96f27",
            accentInk: "#ffffff",
            success: "#14532d",
            warning: "#78350f",
            info: "#1e40af",
            danger: "#991b1b",
            border: "#d8d5d0",
            terminal: "#171719",
          }
        : {
            page: "#111113",
            card: "#1a1a1d",
            raised: "#212124",
            selected: "#2c2c30",
            ink: "#f2f2f3",
            muted: "#a0a0a6",
            faint: "#6b6b72",
            accent: "#e3b45e",
            accentInk: "#1a1204",
            success: "#55b979",
            warning: "#d6a744",
            info: "#5b8def",
            danger: "#db695f",
            border: "#333338",
            terminal: "#050506",
          },
  }),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  schemeState.scheme = "dark";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) => {
  const buttons = [...container.querySelectorAll("button")];
  return (
    buttons.find((el) => el.getAttribute("aria-label") === label) ??
    buttons.find((el) => el.textContent === label)
  );
};

const inputByLabel = (label: string) =>
  container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;

const setInputValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

function makeSamplePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 417,
    title: "feat(mobile): PR status, CI checks & git sync",
    url: "https://github.com/terminalx/app/pull/417",
    state: "OPEN",
    isDraft: false,
    base: "main",
    head: "feat/mobile-pr-sync",
    additions: 320,
    deletions: 48,
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    headSha: "4a91c2f0011",
    mergeQueueEnabled: false,
    mergeQueueEntry: null,
    autoMergeEnabled: false,
    requiredChecks: ["mobile / vitest + tsc"],
    deployments: [],
    detailsError: null,
    reviewDecision: "APPROVED",
    checks: [
      {
        name: "mobile / vitest + tsc",
        state: "FAILURE",
        url: "https://github.com/terminalx/app/runs/101",
        summary: "1 test failed",
      },
      {
        name: "rust / cargo test",
        state: "SUCCESS",
        url: "https://github.com/terminalx/app/runs/102",
        summary: "All passed",
      },
      {
        name: "ios / simulator build",
        state: "PENDING",
        url: "https://github.com/terminalx/app/runs/103",
      },
    ],
    body: "Implements PRO-634 Branch/PR tab, CI logs, review threads, and Git sync.",
    author: "paresh",
    mergeMethods: { default: "squash", merge: true, squash: true, rebase: true },
    ...overrides,
  };
}

function makeWorkspaceClient(branch = "feat/mobile-pr-sync"): WorkspaceRpcClient {
  const call = vi.fn(async (method: string) => {
    if (method === "git.repositories") {
      return { repositories: [{ repo: ".", branch, head: "4a91c2f", remote: "origin", defaultBranch: "main" }] };
    }
    if (method === "git.status") {
      return {
        repository: true,
        repo: ".",
        branch,
        head: "4a91c2f",
        upstream: `origin/${branch}`,
        ahead: 2,
        behind: 1,
        defaultBranch: "main",
        aheadOfBase: 3,
        dirty: true,
        operation: null,
        conflicted: [],
        files: [{ path: "mobile/src/pr.ts", index: " ", worktree: "M" }],
      };
    }
    if (method === "git.workingChanges") {
      return {
        repo: ".",
        head: "4a91c2f",
        truncated: false,
        files: [{ path: "mobile/src/pr.ts", status: "modified", additions: 12, deletions: 2 }],
      };
    }
    if (method === "git.branches") {
      return {
        repo: ".",
        current: branch,
        defaultBranch: "main",
        branches: [
          { name: "main", current: branch === "main", remote: false },
          { name: "feat/mobile-pr-sync", current: branch === "feat/mobile-pr-sync", remote: false },
        ],
      };
    }
    return {};
  });
  return { call, mutate: vi.fn() } as unknown as WorkspaceRpcClient;
}

function makeMockHostApi(options: {
  gitNetworkPr?: boolean;
  canDrive?: boolean;
  branch?: string;
  pr?: PullRequest | null;
  conflicts?: GitConflictsResult | null;
} = {}) {
  const {
    gitNetworkPr = true,
    canDrive = true,
    branch = "feat/mobile-pr-sync",
    pr = makeSamplePr(),
    conflicts = { repo: ".", operation: null, merge: null, conflictFile: null },
  } = options;

  const prInfoResult: PrInfoResult = {
    sessionId: "sess-1",
    forge: "github",
    branch,
    pr,
    prs: pr ? [pr] : [],
  };
  const prChecksResult: PrChecksResult = {
    sessionId: "sess-1",
    prNumber: pr?.number ?? 417,
    prUrl: pr?.url ?? "https://github.com/terminalx/app/pull/417",
    headSha: pr?.headSha ?? "4a91c2f",
    checks: pr?.checks ?? [],
    deployments: [],
    requiredChecks: pr?.requiredChecks ?? null,
    summary: {
      total: pr?.checks.length ?? 0,
      passed: 1,
      failed: 1,
      pending: 1,
      skipped: 0,
    },
  };
  const stackResult: PrStackResult = {
    sessionId: "sess-1",
    github: null,
    graphite: {
      status: "ready",
      stack: {
        rootBase: "main",
        currentBranch: branch,
        currentParent: "feat/rpc-layer",
        branches: [
          { name: "feat/rpc-layer", parent: "main", needsRestack: false, isCurrent: false, prNumber: 416 },
          { name: branch, parent: "feat/rpc-layer", needsRestack: false, isCurrent: true, prNumber: 417 },
        ],
      },
    },
  };
  const conversationResult: PrConversationResult = {
    sessionId: "sess-1",
    conversation: {
      url: pr?.url ?? "https://github.com/terminalx/app/pull/417",
      title: pr?.title ?? "PR",
      body: pr?.body ?? "",
      state: pr?.state ?? "OPEN",
      author: "paresh",
      viewer: "paresh",
      canEdit: true,
      reviewers: [{ login: "alex", kind: "user", state: "APPROVED", requested: false }],
      unresolvedThreads: 1,
      activity: [
        {
          id: "act-1",
          kind: "comment",
          author: "alex",
          body: "Graphite stack looks clean!",
          at: "2026-12-11T10:00:00Z",
          url: null,
          state: null,
          before: null,
          after: null,
        },
      ],
      base: "main",
      commits: 4,
      merged: null,
      mergeMethods: pr?.mergeMethods ?? null,
    },
  };
  const threadsResult: PrReviewThreadsResult = {
    sessionId: "sess-1",
    url: pr?.url ?? "https://github.com/terminalx/app/pull/417",
    headOid: "4a91c2f",
    baseOid: "1112223",
    unresolvedCount: 1,
    threads: [
      {
        id: "thread-1",
        path: "mobile/src/components/pr/CheckLogModal.tsx",
        line: 92,
        originalLine: 92,
        startLine: null,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        isOutdated: false,
        isResolved: false,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        viewerCanReply: true,
        comments: [
          {
            id: "c-1",
            author: { login: "alex" },
            body: "Please guard empty ANSI chunks cleanly.",
            url: "https://github.com/terminalx/app/pull/417#discussion_r1",
            createdAt: "2026-12-11T10:15:00Z",
            diffHunk: "@@ -90,3 +90,4 @@\n+ return segments;",
          },
        ],
      },
    ],
  };

  const api = {
    hasGitNetworkPr: vi.fn(async () => gitNetworkPr),
    hasDiffReview: vi.fn(async () => false),
    hasFsWrite: vi.fn(async () => false),
    canDrive: vi.fn(async () => canDrive),
    onFeaturesChanged: vi.fn(() => () => undefined),
    // A new object every time, as an answer from the computer is.
    prInfo: vi.fn(async () => structuredClone(prInfoResult)),
    prChecks: vi.fn(async () => prChecksResult),
    prStack: vi.fn(async () => stackResult),
    gitConflicts: vi.fn(async () => conflicts),
    prConversation: vi.fn(async () => conversationResult),
    prReviewThreads: vi.fn(async () => threadsResult),
    prCheckLog: vi.fn(async (params: { offsetLines?: number }) => {
      if ((params.offsetLines ?? 0) > 0) {
        return {
          text: "\u001b[32m✓ earlier test passed\u001b[0m",
          lines: ["\u001b[32m✓ earlier test passed\u001b[0m"],
          offsetLines: 300,
          returnedLines: 1,
          totalLines: 301,
          nextOffset: null,
          truncated: false,
          upstreamTruncated: false,
        };
      }
      return {
        text: "\u001b[31mFAIL\u001b[0m AssertionError: expected capability_not_granted",
        lines: ["\u001b[31mFAIL\u001b[0m AssertionError: expected capability_not_granted"],
        offsetLines: 0,
        returnedLines: 1,
        totalLines: 301,
        nextOffset: 300,
        truncated: true,
        upstreamTruncated: false,
      };
    }),
    prCreate: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", url: "https://github.com/terminalx/app/pull/418", number: 418, draft: Boolean(params.draft) },
    })),
    prMarkReady: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", number: params.number, ready: true as const },
    })),
    prMerge: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", number: params.number, strategy: params.strategy, merged: true as const },
    })),
    prComment: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", number: params.number, url: "https://github.com/terminalx/app/pull/417#issuecomment-1" },
    })),
    prReplyThread: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", prUrl: params.prUrl, threadId: params.threadId, replied: true as const, resolved: Boolean(params.resolve) },
    })),
    prSetAutopilot: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { sessionId: "sess-1", number: params.number, enabled: params.enable, method: params.method ?? "squash" },
    })),
    gitPush: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { repo: ".", branch: params.branch ?? branch, head: "4a91c2f", pushed: true, reconciled: true },
    })),
    gitPull: vi.fn(async () => ({
      ok: true as const,
      value: { repo: ".", output: "Already up to date.", head: "4a91c2f" },
    })),
    gitFetch: vi.fn(async () => ({
      ok: true as const,
      value: { repo: ".", ahead: 3, behind: 0 },
    })),
    gitCheckout: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { repo: ".", branch: params.branch },
    })),
    gitRenameBranch: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { repo: ".", oldName: branch, newName: params.newName },
    })),
    gitDiscard: vi.fn(async () => ({
      ok: true as const,
      value: { repo: ".", discarded: ["mobile/src/pr.ts"], all: true },
    })),
    gitAbortMerge: vi.fn(async () => ({
      ok: true as const,
      value: { repo: ".", aborted: "merge" },
    })),
    sendSession: vi.fn(async () => ({ sent: true as const, id: "msg-1" })),
  };

  return api as unknown as HostApi & typeof api;
}

describe("PRO-634 Mobile PRs, CI Check Logs, Review Threads & Git Sync UI", () => {
  it("hides Branch / PR tab when gitNetworkPr capability is unavailable", async () => {
    const client = makeWorkspaceClient();
    const hostApi = makeMockHostApi({ gitNetworkPr: false });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="demo"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(hostApi.hasGitNetworkPr).toHaveBeenCalled();
    });
    expect(button("Branch / PR")).toBeUndefined();
  });

  it("renders PR summary, Graphite stack, Git sync actions, and guards protected-branch force push", async () => {
    const client = makeWorkspaceClient("feat/mobile-pr-sync");
    const hostApi = makeMockHostApi({ branch: "feat/mobile-pr-sync" });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feat/mobile-pr-sync"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          activeTabId="tab-1"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Branch / PR")).toBeDefined();
    });
    await act(async () => button("Branch / PR")!.click());

    await vi.waitFor(() => {
      expect(container.textContent).toContain("feat(mobile): PR status, CI checks & git sync");
      expect(container.textContent).toContain("GitHub #417");
      expect(container.textContent).toContain("Graphite stack");
      expect(container.textContent).toContain("mobile / vitest + tsc");
    });

    // Git sync: Push, Pull, Fetch, Rename, Discard
    await act(async () => button("Push branch, 2 ahead")!.click());
    expect(hostApi.gitPush).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess-1" }));

    await act(async () => button("Pull branch, 1 behind")!.click());
    expect(hostApi.gitPull).toHaveBeenCalled();

    await act(async () => button("Fetch remote")!.click());
    expect(hostApi.gitFetch).toHaveBeenCalled();

    await act(async () => button("Rename branch")!.click());
    await setInputValue(inputByLabel("New branch name")!, "feat/pr-sync-v2");
    await act(async () => button("Save branch name")!.click());
    expect(hostApi.gitRenameBranch).toHaveBeenCalledWith(expect.objectContaining({ newName: "feat/pr-sync-v2" }));

    await act(async () => button("Discard changes")!.click());
    await act(async () => button("Confirm discard changes")!.click());
    expect(hostApi.gitDiscard).toHaveBeenCalled();

    // Protected branch force-push warning
    const mainClient = makeWorkspaceClient("main");
    const mainHost = makeMockHostApi({ branch: "main", pr: null });
    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="main"
          client={mainClient}
          hostApi={mainHost}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Toggle force with lease")).toBeDefined();
    });
    await act(async () => button("Toggle force with lease")!.click());
    expect(container.textContent).toContain("Force-pushing to a protected or default branch is not allowed");
    const pushBtn = button("Push branch, 2 ahead") as HTMLButtonElement;
    expect(pushBtn.disabled).toBe(true);
    expect(mainHost.gitPush).not.toHaveBeenCalled();
  });

  it("opens ANSI CheckLogModal, paginates with Load earlier, and sends failing log to agent", async () => {
    expect(parseAnsiLine("\u001b[31mFAIL\u001b[0m ok")).toEqual([
      { text: "FAIL", color: "#ff7b72", bold: false },
      { text: " ok", color: undefined, bold: false },
    ]);

    const client = makeWorkspaceClient();
    const hostApi = makeMockHostApi();
    const onSendToAgent = vi.fn();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="demo"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="driver"
          onSendToAgent={onSendToAgent}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Inspect check log for mobile / vitest + tsc (FAILURE)")).toBeDefined();
    });
    await act(async () => button("Inspect check log for mobile / vitest + tsc (FAILURE)")!.click());

    await vi.waitFor(() => {
      expect(container.textContent).toContain("AssertionError: expected capability_not_granted");
      expect(container.textContent).toContain("Showing lines 1–1 of 301");
    });

    await act(async () => button("Load earlier log lines")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("earlier test passed");
    });

    await act(async () => button("Ask agent to fix errors")!.click());
    expect(onSendToAgent).toHaveBeenCalledOnce();
    expect(onSendToAgent.mock.calls[0][0]).toContain("PR #417");
    expect(onSendToAgent.mock.calls[0][0]).toContain("mobile / vitest + tsc");
    expect(onSendToAgent.mock.calls[0][0]).toContain("AssertionError");
  });

  it("supports PR Threads sheet reply + resolve and sending unresolved threads to agent via activeTabId fallback", async () => {
    const client = makeWorkspaceClient();
    const hostApi = makeMockHostApi();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="demo"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          activeTabId="tab-9"
          initialTab="pr"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Open PR threads")).toBeDefined();
    });
    await act(async () => button("Open PR threads")!.click());

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Please guard empty ANSI chunks cleanly.");
      expect(container.textContent).toContain("Graphite stack looks clean!");
    });

    await act(async () => button("Reply to mobile/src/components/pr/CheckLogModal.tsx:92")!.click());
    await setInputValue(inputByLabel("Reply to thread mobile/src/components/pr/CheckLogModal.tsx:92")!, "Done!");
    await act(async () => button("Resolve thread with reply")!.click());
    await act(async () => button("Send reply to mobile/src/components/pr/CheckLogModal.tsx:92")!.click());
    expect(hostApi.prReplyThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-1",
        body: "Done!",
        resolve: true,
      }),
    );

    await act(async () => button("Send unresolved threads to agent (1)")!.click());
    expect(hostApi.sendSession).toHaveBeenCalledWith(
      "tab-9",
      expect.stringContaining("CheckLogModal.tsx:92"),
    );
  });

  it("supports Create PR sheet, Draft Mark ready, Merge PR strategy & Autopilot, and ConflictBanner", async () => {
    // 1. Create PR sheet (no PR on branch)
    const client = makeWorkspaceClient("feat/new-branch");
    const noPrHost = makeMockHostApi({
      branch: "feat/new-branch",
      pr: null,
      conflicts: {
        repo: ".",
        operation: "merge",
        merge: {
          head: "aaa",
          mergeHead: "bbb",
          names: ["main"],
          incoming: 2,
          conflicted: ["mobile/src/App.tsx"],
          changedHere: [],
          fromBase: [],
          branch: "feat/new-branch",
          conflictCounts: { "mobile/src/App.tsx": 2 },
        },
        conflictFile: null,
      },
    });
    const onSendToAgent = vi.fn();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feat/new-branch"
          client={client}
          hostApi={noPrHost}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="driver"
          onSendToAgent={onSendToAgent}
          onClose={vi.fn()}
        />,
      );
    });

    // ConflictBanner actions
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Unfinished merge · 1 conflicted file");
      expect(button("Ask agent to resolve conflicts")).toBeDefined();
    });
    await act(async () => button("Ask agent to resolve conflicts")!.click());
    expect(onSendToAgent).toHaveBeenCalledWith(expect.stringContaining("mobile/src/App.tsx"));

    await act(async () => button("Abort merge")!.click());
    await act(async () => button("Confirm abort merge")!.click());
    expect(noPrHost.gitAbortMerge).toHaveBeenCalled();

    // Create PR sheet
    await act(async () => button("Create PR")!.click());
    await setInputValue(inputByLabel("PR title")!, "feat: new branch pr");
    await act(async () => button("Create as draft pull request")!.click());
    await act(async () => button("Submit draft PR")!.click());
    expect(noPrHost.prCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "feat: new branch pr",
        draft: true,
      }),
    );

    // 2. Draft PR -> Mark ready
    const draftHost = makeMockHostApi({ pr: makeSamplePr({ isDraft: true }) });
    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="draft"
          client={client}
          hostApi={draftHost}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });
    await vi.waitFor(() => {
      expect(button("Mark PR ready for review")).toBeDefined();
    });
    await act(async () => button("Mark PR ready for review")!.click());
    expect(draftHost.prMarkReady).toHaveBeenCalledWith(expect.objectContaining({ number: 417 }));

    // 3. Open PR -> Merge PR Sheet (Rebase strategy + Autopilot toggle) in Light theme
    schemeState.scheme = "light";
    const openHost = makeMockHostApi({ pr: makeSamplePr() });
    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="open"
          client={client}
          hostApi={openHost}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });
    await vi.waitFor(() => {
      expect(button("Open merge PR sheet")).toBeDefined();
    });
    await act(async () => button("Open merge PR sheet")!.click());
    await act(async () => button("Rebase and merge")!.click());
    await act(async () => button("Toggle merge Autopilot")!.click());
    expect(openHost.prSetAutopilot).toHaveBeenCalledWith(
      expect.objectContaining({ number: 417, enable: true, method: "rebase" }),
    );
    await act(async () => button("Confirm rebase & merge")!.click());
    expect(openHost.prMerge).toHaveBeenCalledWith(
      expect.objectContaining({ number: 417, strategy: "rebase" }),
    );
  });

  it("switches Autopilot on only in the merge sheet, which shows the commit and the method, and off in one tap", async () => {
    const show = async (autoMergeEnabled: boolean) => {
      const host = makeMockHostApi({ pr: makeSamplePr({ autoMergeEnabled }) });
      await act(async () => {
        root.render(<SessionChangesModal key={String(autoMergeEnabled)} visible title="open" client={makeWorkspaceClient()} hostApi={host} sessionId="sess-1" initialTab="pr" deviceScope="driver" onClose={vi.fn()} />);
      });
      await vi.waitFor(() => { expect(button(autoMergeEnabled ? "Turn off Autopilot" : "Set up Autopilot")).toBeDefined(); });
      return host;
    };
    const off = await show(false);
    await act(async () => button("Set up Autopilot")!.click());
    expect(off.prSetAutopilot).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Merges the branch as of 4a91c2f.");
    // The computer merges at once when nothing is left to wait for, so the sheet has to say it.
    expect(container.textContent).toContain("right away if they are now");
    await act(async () => button("Rebase and merge")!.click());
    await act(async () => button("Toggle merge Autopilot")!.click());
    expect(off.prSetAutopilot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 417, enable: true, method: "rebase" }));

    const on = await show(true);
    await act(async () => button("Turn off Autopilot")!.click());
    expect(on.prSetAutopilot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 417, enable: false }));
    expect(container.textContent).not.toContain("Merges the branch as of");
  });

  describe("what the merge sheet confirms", () => {
    const merged = { ok: true as const, value: { merged: true } };
    const mergePr = vi.fn(async (): Promise<unknown> => merged);
    const setAutopilot = vi.fn(async (_number: number, enabled: boolean) => ({ ok: true as const, value: { enabled } }));
    const prSync = { busy: false, error: null, mergePr, setAutopilot } as unknown as PrSyncController;
    const show = (pr: PullRequest) => act(async () => root.render(<MergePrSheet visible pr={pr} prSync={prSync} onClose={vi.fn()} />));
    const press = (label: string) => act(async () => button(label)!.click());
    const confirm = () => button("Confirm rebase & merge") as HTMLButtonElement;
    const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((entry) => entry.textContent).join(" ");
    beforeEach(() => { mergePr.mockClear(); setAutopilot.mockClear(); });

    it("sends the commit and the method it shows", async () => {
      await show(makeSamplePr());
      expect(container.textContent).toContain("Merges the branch as of 4a91c2f.");
      await press("Rebase and merge");
      await show(makeSamplePr());
      await press("Confirm rebase & merge");
      expect(mergePr).toHaveBeenCalledExactlyOnceWith(417, "rebase", { url: "https://github.com/terminalx/app/pull/417", headSha: "4a91c2f0011" });
    });

    it.each([
      ["a new commit", { headSha: "bbbbbbb9999" }, "new commit, bbbbbbb"],
      ["another base", { base: "release" }, "merges into release"],
      ["another pull request", { number: 418, url: "https://github.com/terminalx/app/pull/418" }, "another pull request, #418"],
    ])("merges nothing after %s until the person has agreed to it", async (_what, change, words) => {
      const latest = makeSamplePr(change);
      await show(makeSamplePr());
      await press("Rebase and merge");
      await show(latest);
      expect(alerts()).toContain(words);
      expect(container.textContent).toContain("Merge pull request #417");
      expect(confirm().disabled).toBe(true);
      await press("Confirm rebase & merge");
      await press("Toggle merge Autopilot");
      expect(mergePr).not.toHaveBeenCalled();
      expect(setAutopilot).not.toHaveBeenCalled();

      await press("Use the latest");
      expect(alerts()).toBe("");
      await press("Confirm rebase & merge");
      expect(mergePr).toHaveBeenCalledExactlyOnceWith(latest.number, "rebase", { url: latest.url, headSha: latest.headSha });
    });

    it("says when the chosen method is no longer allowed, and takes another", async () => {
      await show(makeSamplePr());
      await press("Rebase and merge");
      await show(makeSamplePr({ mergeMethods: { default: "squash", merge: true, squash: true, rebase: false } }));
      expect(alerts()).toContain("does not allow");
      await press("Confirm rebase & merge");
      await press("Toggle merge Autopilot");
      expect(mergePr).not.toHaveBeenCalled();
      expect(setAutopilot).not.toHaveBeenCalled();
      await press("Squash and merge");
      await press("Confirm squash & merge");
      expect(mergePr).toHaveBeenCalledExactlyOnceWith(417, "squash", expect.anything());
    });

    it("sends a double tap once, and can be pressed again after a refusal", async () => {
      let answer = (_value: unknown) => {};
      mergePr.mockImplementationOnce(() => new Promise((done) => { answer = done; }));
      await show(makeSamplePr());
      const twice = button("Confirm squash & merge")!;
      await act(async () => { twice.click(); twice.click(); });
      expect(mergePr).toHaveBeenCalledTimes(1);
      await act(async () => answer({ ok: false, message: "Checks are still running." }));
      expect(alerts()).toContain("Checks are still running.");
      await press("Confirm squash & merge");
      expect(mergePr).toHaveBeenCalledTimes(2);
    });

    it("does not merge a commit it cannot name", async () => {
      await show(makeSamplePr({ headSha: "" }));
      expect(alerts()).toContain("which commit");
      await press("Confirm squash & merge");
      expect(mergePr).not.toHaveBeenCalled();
    });

    it("keeps saying how Autopilot was told to merge when another method is picked after it", async () => {
      await show(makeSamplePr());
      await press("Rebase and merge");
      await press("Toggle merge Autopilot");
      expect(setAutopilot).toHaveBeenCalledExactlyOnceWith(417, true, { method: "rebase", url: "https://github.com/terminalx/app/pull/417" });
      await press("Squash and merge");
      expect(container.textContent).toContain("merges via rebase");
      expect(container.textContent).not.toContain("merges via squash");
    });
  });

  it("enforces Viewer read-only gating across PR, CI, Git sync, and ConflictBanner", async () => {
    const client = makeWorkspaceClient();
    const viewerHost = makeMockHostApi({
      canDrive: false,
      conflicts: {
        repo: ".",
        operation: "merge",
        merge: {
          head: "aaa",
          mergeHead: "bbb",
          names: ["main"],
          incoming: 1,
          conflicted: ["a.ts"],
          changedHere: [],
          fromBase: [],
          branch: "feat/mobile-pr-sync",
          conflictCounts: { "a.ts": 1 },
        },
        conflictFile: null,
      },
    });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="viewer"
          client={client}
          hostApi={viewerHost}
          sessionId="sess-1"
          initialTab="pr"
          deviceScope="viewer"
          canDrive={false}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("feat(mobile): PR status, CI checks & git sync");
      expect(container.textContent).toContain("View-only mode");
    });

    expect(button("Push branch, 2 ahead")).toBeUndefined();
    expect(button("Pull branch, 1 behind")).toBeUndefined();
    expect(button("Open merge PR sheet")).toBeUndefined();
    expect(button("Abort merge")).toBeUndefined();
    expect(button("Ask agent to resolve conflicts")).toBeUndefined();
    expect(button("Ask agent to fix failing checks")).toBeUndefined();
    // Read-only log inspection still works
    expect(button("Inspect check log for mobile / vitest + tsc (FAILURE)")).toBeDefined();
  });
});
