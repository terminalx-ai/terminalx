// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type HostSnippet, type MessageQueue, type ModelLoadoutSlot } from "./host-api";
import {
  applyComposerTrigger,
  COMPOSER_EXTRAS_FORBIDDEN_MESSAGE,
  COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE,
  extractSnippetVariables,
  filterSlashCommands,
  filterSnippets,
  findMatchingLoadoutSlot,
  formatFileMention,
  formatSlashInsertion,
  formatSubagentMention,
  interpolateSnippet,
  normalizeSnippetKeyword,
  parseComposerTrigger,
  useComposerAutocomplete,
  useFastModeAndLoadouts,
  useHeldQueueController,
  usePromptSnippets,
  type ComposerAutocompleteState,
  type FastModeAndLoadoutsController,
  type HeldQueueController,
  type PromptSnippetsController,
} from "./use-composer-extras";

vi.mock("expo-crypto", () => ({ randomUUID: () => "client-id" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (method: string, params?: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
  } as unknown as HostConnection);
  return { api, request };
}

describe("PRO-630 pure composer trigger & snippet helpers", () => {
  it("parses @ mentions and leading / slash triggers accurately without false positives", () => {
    expect(parseComposerTrigger("@src/app")).toEqual({ kind: "mention", query: "src/app", start: 0, end: 8 });
    expect(parseComposerTrigger("Inspect @mobile/src/data")).toEqual({ kind: "mention", query: "mobile/src/data", start: 8, end: 24 });
    // Emails do not trigger @ mentions.
    expect(parseComposerTrigger("contact paresh@example.com")).toBeNull();
    // Trailing whitespace ends the trigger.
    expect(parseComposerTrigger("@src/app ")).toBeNull();

    // Leading slash triggers, including with leading spaces, but NOT mid-sentence or second line.
    expect(parseComposerTrigger("/comp")).toEqual({ kind: "slash", query: "comp", start: 0, end: 5 });
    expect(parseComposerTrigger("  /plan")).toEqual({ kind: "slash", query: "plan", start: 2, end: 7 });
    expect(parseComposerTrigger("run /plan")).toBeNull();
    expect(parseComposerTrigger("first line\n/plan")).toBeNull();
    expect(parseComposerTrigger("src/index.ts")).toBeNull();

    // Cursor mid-string works cleanly.
    const trigger = parseComposerTrigger("check @host and tests", 11);
    expect(trigger).toEqual({ kind: "mention", query: "host", start: 6, end: 11 });
    expect(applyComposerTrigger("check @host and tests", trigger!, formatFileMention("src/host api.ts"))).toEqual({
      text: 'check @"src/host api.ts"  and tests',
      cursor: 25,
    });
    expect(formatFileMention("src/host.ts")).toBe("@src/host.ts ");
    expect(formatSubagentMention("reviewer")).toBe("@agent-reviewer ");
    expect(formatSlashInsertion("compact")).toBe("/compact ");
  });

  it("extracts and interpolates {{var}} placeholders in one pass without re-evaluating values", () => {
    const body = "Review {{ file }} for {{issue}} and double-check {{file}} with {{owner_name}}";
    expect(extractSnippetVariables(body)).toEqual(["file", "issue", "owner_name"]);
    expect(
      interpolateSnippet(body, {
        file: "{{issue}}", // must NOT be expanded a second time!
        issue: "PRO-630",
        owner_name: "", // empty leaves placeholder intact
      }),
    ).toBe("Review {{issue}} for PRO-630 and double-check {{issue}} with {{owner_name}}");
    expect(normalizeSnippetKeyword(";Review PR!")).toBe("review-pr");
  });

  it("filters commands, snippets, and matches Favourite Model Loadout slots", () => {
    const snippets: HostSnippet[] = [
      { id: "1", name: "PR Review", keyword: "review-pr", body: "Check diff", scope: "personal", readOnly: false, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      { id: "2", name: "Release Notes", keyword: "release", body: "Summarize commits", scope: "organization", readOnly: true, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
    ];
    expect(filterSnippets(snippets, ";rev").map((s) => s.id)).toEqual(["1"]);
    expect(filterSlashCommands([{ name: "compact", description: "Free context", source: "app" }, { name: "plan", description: "Plan mode", source: "app" }], "comp").map((c) => c.name)).toEqual(["compact"]);

    const slots: (ModelLoadoutSlot | null)[] = [
      { slot: 1, agent: "claude", model: "claude-opus-4-6", effort: "high", fast: true },
      null,
      null,
      null,
      null,
    ];
    expect(findMatchingLoadoutSlot(slots, { agent: "claude", model: "claude-opus-4-6", effort: "high", fast: true })?.slot).toBe(1);
    expect(findMatchingLoadoutSlot(slots, { agent: "claude", model: "claude-opus-4-6", effort: "high", fast: false })).toBeNull();
  });
});

describe("PRO-630 React hooks (autocomplete, snippets, held queue, fast mode & loadouts)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  it("debounces session.files for @ triggers and filters session.commands for / triggers", async () => {
    vi.useFakeTimers();
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { composerExtras: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "viewer" } };
      if (method === "session.files") {
        return { ok: true, value: { files: [{ path: `src/${params?.query ?? "index"}.ts`, name: `${params?.query ?? "index"}.ts`, score: 100 }] } };
      }
      if (method === "session.commands") {
        return {
          ok: true,
          value: {
            harness: "claude",
            commands: [
              { name: "compact", description: "Compact context", source: "builtin" },
              { name: "plan", description: "Switch to plan", source: "builtin" },
            ],
            subagents: [{ name: "auditor", description: "Security reviewer", source: "project" }],
          },
        };
      }
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: ComposerAutocompleteState;
    function Harness({ draft }: { draft: string }) {
      latest = useComposerAutocomplete(api, {
        sessionId: "s1",
        tabId: "t1",
        harness: "claude",
        draft,
        debounceMs: 120,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness draft="" />);
    });
    expect(latest.supported).toBe(true);

    // Rapid typing under @ mention debounces into a single session.files call.
    await act(async () => {
      root.render(<Harness draft="check @ho" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
      root.render(<Harness draft="check @host" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });

    expect(request).toHaveBeenCalledWith("session.files", { sessionId: "s1", query: "host", limit: 40 });
    expect(latest.files).toEqual([{ path: "src/host.ts", name: "host.ts", score: 100 }]);
    expect(latest.subagents).toEqual([]);

    // Switch to `/` trigger -> filters cached commands without hitting session.files again.
    await act(async () => {
      root.render(<Harness draft="/com" />);
    });
    expect(latest.commands).toEqual([{ name: "compact", description: "Compact context", source: "builtin" }]);
    expect(latest.files).toEqual([]);
  });

  it("manages personal & read-only org snippets with Driver gating", async () => {
    const orgSnippet: HostSnippet = {
      id: "org-1",
      name: "Org Policy",
      keyword: "policy",
      body: "Follow org rules",
      scope: "organization",
      readOnly: true,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    };
    const savedSnippet: HostSnippet = {
      id: "p-1",
      name: "Review",
      keyword: "review",
      body: "Review {{file}}",
      scope: "personal",
      readOnly: false,
      createdAt: "2026-01-02",
      updatedAt: "2026-01-02",
    };
    const { api } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { composerExtras: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "snippets.list") return { ok: true, value: { snippets: [orgSnippet] } };
      if (method === "snippets.save") return { ok: true, value: { snippet: savedSnippet } };
      if (method === "snippets.delete") return { ok: true, value: { id: "p-1", deleted: true } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: PromptSnippetsController;
    function Harness() {
      latest = usePromptSnippets(api);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.organizationSnippets).toEqual([orgSnippet]);

    // Attempting to delete read-only org snippet is blocked locally.
    await act(async () => {
      const refused = await latest.remove("org-1");
      expect(refused).toMatchObject({ done: false, code: "forbidden" });
    });

    // Save & delete personal snippet.
    await act(async () => {
      const saved = await latest.save({ name: "Review", keyword: ";Review", body: "Review {{file}}" });
      expect(saved).toEqual({ saved: true, snippet: savedSnippet });
    });
    expect(latest.personalSnippets).toEqual([savedSnippet]);

    await act(async () => {
      const deleted = await latest.remove("p-1");
      expect(deleted).toEqual({ done: true });
    });
    expect(latest.personalSnippets).toEqual([]);
  });

  it("controls held-message queue (edit, sendNow, cancel) and enforces Viewer/capability gates", async () => {
    const emptyQueue: MessageQueue = {
      seq: 2,
      held: { items: [], paused: false, sending: null, next: null, error: null },
      phone: [],
    };
    const editedQueue: MessageQueue = {
      seq: 3,
      held: { items: [{ id: "q1", text: "Updated text", images: [] }], paused: false, sending: null, next: "q1", error: null },
      phone: [],
    };
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { composerExtras: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "session.editQueued") return { ok: true, value: { edited: true, queue: editedQueue } };
      if (method === "session.sendQueuedNow") return { ok: true, value: { queued: false, queue: emptyQueue } };
      if (method === "session.cancelQueued") return { ok: true, value: { cancelled: true, queue: emptyQueue } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: HeldQueueController;
    function Harness({ scope }: { scope?: "driver" | "viewer" }) {
      latest = useHeldQueueController(api, "s1", "t1", { deviceScope: scope });
      return null;
    }

    await act(async () => {
      root.render(<Harness scope="viewer" />);
    });
    await act(async () => {
      expect(await latest.cancelQueued("q1")).toEqual({ done: false, message: COMPOSER_EXTRAS_FORBIDDEN_MESSAGE, code: "forbidden" });
    });

    await act(async () => {
      root.render(<Harness scope="driver" />);
    });
    await act(async () => {
      expect(await latest.editQueued("q1", "Updated text")).toEqual({ done: true, queue: editedQueue });
      expect(await latest.sendQueuedNow("q1")).toEqual({ done: true, queued: false, queue: emptyQueue });
      expect(await latest.cancelQueued("q1")).toEqual({ done: true, queue: emptyQueue });
    });
    expect(request).toHaveBeenCalledWith("session.editQueued", { sessionId: "s1", tabId: "t1", itemId: "q1", text: "Updated text" });
    expect(request).toHaveBeenCalledWith("session.sendQueuedNow", { sessionId: "s1", tabId: "t1", itemId: "q1" });
    expect(request).toHaveBeenCalledWith("session.cancelQueued", { sessionId: "s1", tabId: "t1", itemId: "q1" });
  });

  it("loads 5 model loadouts, applies model+effort+fastMode, and degrades on older hosts", async () => {
    const slot1: ModelLoadoutSlot = { slot: 1, agent: "claude", model: "claude-opus-4-6", effort: "high", fast: true };
    let hasExtras = true;
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: hasExtras ? { composerExtras: 1 } : {} };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "models.loadouts") return { ok: true, value: { slots: [slot1, null, null, null, null] } };
      if (method === "session.setModel" || method === "session.setEffort") return { ok: true, value: {} };
      if (method === "session.setFastMode") {
        return { ok: true, value: { sessionId: "s1", tabId: "t1", enabled: true, fastMode: true, requestedFastMode: null } };
      }
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: FastModeAndLoadoutsController;
    function Harness() {
      latest = useFastModeAndLoadouts(api);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.filledSlots).toEqual([slot1]);

    // Harness mismatch is refused cleanly before issuing RPCs.
    await act(async () => {
      expect(await latest.applyLoadout("s1", "t1", slot1, { currentHarness: "codex" })).toMatchObject({
        done: false,
        code: "harness_mismatch",
      });
    });

    await act(async () => {
      expect(await latest.applyLoadout("s1", "t1", slot1, { currentHarness: "claude" })).toEqual({ done: true });
    });
    expect(request).toHaveBeenCalledWith("session.setModel", { sessionId: "s1", tabId: "t1", model: "claude-opus-4-6" });
    expect(request).toHaveBeenCalledWith("session.setEffort", { sessionId: "s1", tabId: "t1", effort: "high" });
    expect(request).toHaveBeenCalledWith("session.setFastMode", { sessionId: "s1", tabId: "t1", enabled: true });

    // Older host without composerExtras degrades safely.
    hasExtras = false;
    await act(async () => {
      api.resetConnection();
      root.render(<Harness />);
    });
    await act(async () => {
      expect(await latest.setFastMode("s1", "t1", true)).toEqual({
        done: false,
        message: COMPOSER_EXTRAS_UNAVAILABLE_MESSAGE,
        code: "unavailable",
      });
    });
  });
});
