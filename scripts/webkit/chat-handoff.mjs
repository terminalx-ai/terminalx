#!/usr/bin/env node
// A provider switch starts the new agent with a handoff prompt that carries the
// earlier conversation as context. The chat shows only that the conversation
// switched: one inline "Switched from …" marker, in light and dark, with none of
// the handoff text, no message bubble or actions, and no per-turn provider
// badges, provider bar or repeated dividers around it.
//
// Switching again before a message is sent (to another agent and back) keeps
// the conversation in view, and the first message still carries its history.
//
// In a cloud workspace the earlier conversation is drawn above the new agent's
// too, and a chat whose history is still on its way is continued, not closed.
//
// pnpm build && pnpm exec playwright install webkit && node scripts/webkit/chat-handoff.mjs
// Set WEBKIT_LAYOUT_SCREENSHOTS to a directory to also save a picture of each theme.
import { launch, open, openCloudSession, openConversation, report, serve } from "./harness.mjs";

const capture = Array.from({ length: 40 }, (_, i) => `Assistant: finding ${i + 1}. The settings page saves twice.`).join("\n");
const handoff = [
  "Continue work from the prior TerminalX conversation using the context below.",
  "The original provider session and saved transcript are read-only historical reference.",
  "Inspect the current workspace, including git status and relevant files.",
  "Source metadata (historical data):",
  "```text\n" + JSON.stringify({ conversation: "Fix the login redirect", workspaceId: "local-s1", tabId: "source", originalProvider: "claude", providerSessionId: "original", workingDirectory: "/repos/sample" }, null, 2) + "\n```",
  "A complete transcript is unavailable. This is a bounded, partial recent conversation capture, with omissions explicitly marked:\n```text\n" + capture + "\n```",
].join("\n\n");

/** One local chat with Claude Code, and favourites of two agents to switch between. */
function twoAgents() {
  const { answers } = window.__PW_STUB__;
  const at = "2026-12-01T09:00:00Z";
  const model = (harness, id, label) => ({ id, label, harness, efforts: ["high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null });
  const favourites = [["claude", "claude-opus-5-5"], ["antigravity", "gemini-3.1-pro-high"]].map(([provider, id]) => ({ provider, model: id, effort: "high", fast: false }));
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: true, lastAgent: "claude", favourites, favouritesMigrated: true }));
  const said = [
    { type: "user_message", text: "Where are the project scripts documented?", queued: false },
    { type: "turn_started" },
    { type: "assistant_text", text: "They are described in docs/scripts.md: setup runs once per worktree, run starts the dev server." },
    { type: "turn_completed", status: "ok", durationMs: 4000 },
  ];
  const tab = (id, harness, id2) => ({ id, harness, title: "Project scripts", model: id2, effort: "high", permissionMode: "default", status: "idle", created: at, modified: at });
  window.__calls = [];
  const log = (cmd, answer) => (args) => { window.__calls.push({ cmd, args }); return answer(args); };
  Object.assign(answers, {
    list_harnesses: [{ id: "claude", name: "Claude Code", available: true }, { id: "antigravity", name: "Antigravity", available: true }],
    list_models: [model("claude", "claude-opus-5-5", "Opus 5.5"), model("antigravity", "gemini-3.1-pro-high", "Gemini 3.1 Pro")],
    list_sessions: [{ id: "scripts", projectPath: "/repos/sample", cwd: "/repos/sample", title: "Project scripts", created: at, modified: at, archived: false, pinned: false, worktreeRemoved: false, tabs: [tab("first", "claude", "claude-opus-5-5")], activeTab: "first" }],
    list_projects: { projects: [{ path: "/repos/sample", name: "sample", kind: "git" }], lastSelected: "/repos/sample" },
    list_workspaces: [{ path: "/repos/sample", name: "sample", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }],
    load_tab_events: ({ tabId }) => tabId === "first" ? said.map((payload, i) => ({ id: "said-" + i, seq: i + 1, sessionId: "scripts", tabId, harness: "claude", ts: at, payload })) : [],
    prepare_continuation: ({ sessionId, tabId }) => ({ sessionId, tabId, title: "Project scripts", provider: "claude", providerSessionId: null, cwd: "/repos/sample", sourceActive: false, transcriptPath: "/repos/sample/transcript.jsonl", fullUnavailableReason: null, lastPrompt: said[0].text, lastUpdate: said[2].text, partialCapture: null }),
    add_tab: log("add_tab", ({ tab: made }) => ({ ...tab("tab-" + window.__calls.length, made.harness, made.model), title: null })),
    remove_tab: log("remove_tab", () => null),
    send_message: log("send_message", ({ sessionId, tabId, text }) => ({ events: [{ id: "sent-" + tabId, seq: 1, sessionId, tabId, harness: "claude", ts: at, payload: { type: "user_message", text, queued: false } }], inInput: false })),
    set_active_tab: null,
    ensure_tab_started: null,
  });
}

const server = await serve();
let browser;
let failed = 0;
try {
  browser = await launch();
  for (const colorScheme of ["light", "dark"]) {
    const extra = `(() => {
      window.__PW_STUB__.answers.load_tab_events = ({ tabId }) => {
        // The chat it was handed over from is gone, as the backend says of a tab it no longer keeps.
        if (tabId === "source") throw new Error("tab not found");
        const payloads = [
          { type: "user_message", text: ${JSON.stringify(handoff)}, queued: false },
          { type: "turn_started" },
          { type: "assistant_text", text: "The handoff stopped at the login redirect. Picking it up from the open branch." },
          { type: "turn_completed", status: "ok", durationMs: 1000 },
          { type: "user_message", text: "Now add a test for it", queued: false },
          { type: "turn_started" },
          { type: "assistant_text", text: "Added one." },
          { type: "turn_completed", status: "ok", durationMs: 1000 },
        ];
        return payloads.map((payload, i) => ({ id: "handoff-" + i, seq: i + 1, sessionId: "local-s1", tabId, harness: "gemini", ts: "2026-12-17T00:00:00Z", payload }));
      };
    })();`;
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1000, height: 800 }, { extra, colorScheme });
    await openConversation(page, "Local long session");
    const marker = page.getByTestId("provider-switch-marker").filter({ visible: true }).first();
    await marker.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await marker.evaluate((el) => el.scrollIntoView({ block: "center" }));

    const seen = await page.evaluate(() => {
      const visible = (el) => el.getBoundingClientRect().height > 0;
      const markers = [...document.querySelectorAll('[data-testid="provider-switch-marker"]')].filter(visible);
      const scroller = [...document.querySelectorAll("[data-chat-scroller]")].find(visible);
      const marker = markers[0];
      const box = marker.getBoundingClientRect();
      const lane = marker.parentElement.getBoundingClientRect();
      return {
        markers: markers.length,
        text: marker.innerText.replace(/\s+/g, " ").trim(),
        height: box.height,
        spansLane: box.width >= lane.width - 1,
        bubbleAround: !!marker.closest(".prompt-bubble") || !!marker.querySelector(".prompt-bubble, details"),
        handoffText: scroller.innerText.includes("Continue work from the prior TerminalX") || scroller.innerText.includes("The settings page saves twice"),
        badges: document.querySelectorAll('[data-testid="turn-provider-badge"]').length,
        bar: document.querySelectorAll('[data-testid="session-provider-bar"]').length,
        dividers: document.querySelectorAll('[data-testid="provider-handoff-divider"]').length,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/chat-handoff-${colorScheme}.png` });

    failed += report(`chat-handoff ${colorScheme}`, {
      "one inline switch marker": seen.markers === 1 && seen.height < 40 && seen.spansLane,
      "says where it switched from": seen.text.includes("Switched from Claude"),
      "shows none of the handoff text": !seen.handoffText,
      "is not a message bubble and has nothing to open": !seen.bubbleAround,
      "no per-turn provider badges, provider bar or repeated dividers": seen.badges === 0 && seen.bar === 0 && seen.dividers === 0,
      "the page does not scroll sideways": seen.overflow <= 1,
    }, seen);
    await page.close();

    const again = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1000, height: 800 }, { extra: `(${twoAgents})();`, colorScheme });
    await openConversation(again, "Project scripts");
    const calls = (cmd) => again.evaluate((name) => window.__calls.filter((call) => call.cmd === name).map((call) => call.args), cmd);
    const pick = async (favourite, tabs) => {
      await again.getByTestId("model-picker").filter({ visible: true }).first().click();
      await again.getByTestId(`model-picker-favorite-${favourite}`).click();
      await again.waitForFunction((n) => window.__calls.filter((call) => call.cmd === "add_tab").length === n, tabs);
    };
    await pick("antigravity-gemini-3.1-pro-high", 1);
    await again.getByTestId("switch-waiting").filter({ visible: true }).waitFor();
    await pick("claude-claude-opus-5-5", 2);
    await again.waitForFunction(() => window.__calls.some((call) => call.cmd === "remove_tab"));
    await again.getByTestId("model-picker").filter({ visible: true, hasText: "Opus" }).first().waitFor();
    // Let the menu finish closing before the picture.
    await again.waitForTimeout(500);
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await again.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/chat-switched-twice-${colorScheme}.png` });
    const shown = await again.evaluate(() => {
      // The tabs not shown keep their size, so being hidden is what tells them apart.
      const visible = (el) => el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility === "visible";
      const scroller = [...document.querySelectorAll("[data-chat-scroller]")].find(visible);
      return {
        text: scroller.innerText.replace(/\s+/g, " ").trim(),
        waiting: [...scroller.querySelectorAll('[data-testid="switch-waiting"]')].filter(visible).length,
        empty: [...scroller.querySelectorAll('[data-testid="empty-chat-state"]')].filter(visible).length,
      };
    });
    const sentBefore = (await calls("send_message")).length;
    const composer = again.locator("[data-composer] textarea, textarea").filter({ visible: true }).first();
    await composer.fill("Now add a test for it");
    await composer.press("Enter");
    await again.waitForFunction(() => window.__calls.some((call) => call.cmd === "send_message"));
    const sent = (await calls("send_message"))[0].text;
    failed += report(`chat-switched-twice ${colorScheme}`, {
      "the earlier conversation stays in view": shown.text.includes("They are described in docs/scripts.md"),
      "one line links the chat it goes on from": shown.waiting === 1,
      "it is not shown as an empty chat": shown.empty === 0,
      "switching sends nothing": sentBefore === 0,
      "the first message carries the history": sent.includes("Continue work from the prior TerminalX conversation") && sent.includes("/repos/sample/transcript.jsonl") && sent.endsWith("Now add a test for it"),
    }, { ...shown, sent: sent.slice(0, 120) });

    // The first agent's chat is closed, and then the session changes: a turn, a title and a status all send this.
    await again.keyboard.press("Meta+Shift+BracketLeft");
    await again.waitForTimeout(400);
    await again.keyboard.press("Meta+KeyW");
    await again.waitForFunction(() => window.__calls.some((call) => call.cmd === "remove_tab" && call.args.tabId === "first"));
    await again.evaluate(() => {
      const { answers, emit } = window.__PW_STUB__;
      const { tabId } = window.__calls.find((call) => call.cmd === "send_message").args;
      const [session] = answers.list_sessions;
      emit("session_updated", { ...session, activeTab: tabId, tabs: [{ ...session.tabs[0], id: tabId }] });
    });
    await again.waitForTimeout(400);
    const closed = await again.evaluate(() => [...document.querySelectorAll("[data-chat-scroller]")].find((el) => el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility === "visible")?.innerText ?? "");
    failed += report(`chat-old-agent-closed ${colorScheme}`, { "the earlier conversation stays once its own chat is closed": closed.includes("They are described in docs/scripts.md") }, { closed: closed.slice(0, 200) });
    await again.close();

    for (const loading of [false, true]) {
      const favourites = [["claude", "claude-opus-5-5"], ["codex", "gpt-5.4"]].map(([provider, model]) => ({ provider, model, effort: "high", fast: false }));
      const extra = `localStorage.setItem("raccoon.prefs", ${JSON.stringify(JSON.stringify({ sidebarOpen: true, favourites, favouritesMigrated: true }))}); window.__PW_STUB__.answers.experimental_settings = { nativeCodex: false };`;
      const vm = await open(browser, server.url, { session: { title: "Project scripts", lines: 3, handoff: true, ...(loading ? { replayDelayMs: 3000 } : {}) } }, { width: 1000, height: 800 }, { extra, colorScheme });
      await openCloudSession(vm, "Project scripts");
      const chat = () => vm.evaluate(() => {
        const scroller = [...document.querySelectorAll("[data-chat-scroller]")].find((el) => el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility === "visible");
        return scroller?.innerText.replace(/\s+/g, " ").trim() ?? "";
      });
      if (!loading) await vm.getByText("chunk 3 of 3").filter({ visible: true }).waitFor();
      else await vm.locator("[data-composer]").filter({ visible: true }).first().waitFor();
      const before = await chat();
      // The connection's agents may still be on their way: press until the switch is taken.
      for (let i = 0; i < 20 && !(await vm.evaluate(() => window.__PW_RUNTIME__.asked.length)); i++) {
        await vm.keyboard.press("Meta+Control+Digit2");
        await vm.waitForTimeout(100);
      }
      await vm.waitForTimeout(loading ? 3600 : 800);
      const asked = await vm.evaluate(() => window.__PW_RUNTIME__.asked);
      const after = await chat();
      const name = `chat-switched-vm${loading ? "-loading" : ""}`;
      if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await vm.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/${name}-${colorScheme}.png` });
      failed += report(`${name} ${colorScheme}`, {
        ...(loading ? { "the switch came before the history": !before.includes("chunk 3 of 3") } : {}),
        "the chat is handed over once, with its history": asked.filter((call) => call.method === "session.handoff" && call.prompt.includes("conv-1.jsonl")).length === 1,
        "no tab is closed": !asked.some((call) => call.method === "session.close"),
        "the earlier conversation stays in view": after.includes("hello from Alice") && after.includes("chunk 3 of 3"),
        "the new agent's answer follows it": after.indexOf("I have the history") > after.indexOf("chunk 3 of 3"),
        "one line says the agent changed": (after.match(/Switched from Claude/g) ?? []).length === 1,
      }, { before: before.slice(0, 200), after: after.slice(0, 400), asked: asked.map(({ method, tabId, agent }) => ({ method, tabId, agent })) });
      if (!loading) {
        await vm.keyboard.press("Meta+Shift+BracketLeft");
        await vm.waitForTimeout(400);
        await vm.keyboard.press("Meta+KeyW");
        await vm.waitForFunction(() => window.__PW_RUNTIME__.asked.some((call) => call.method === "session.close"));
        await vm.waitForTimeout(600);
        const closed = await chat();
        failed += report(`${name}-old-agent-closed ${colorScheme}`, { "the earlier conversation stays once its own chat is closed": closed.includes("chunk 3 of 3") && closed.includes("I have the history") }, { closed: closed.slice(0, 300) });

        // Closed on another device, or before the app was started again: this one never had that chat open.
        const { prompt } = asked.find((call) => call.method === "session.handoff");
        const later = await open(browser, server.url, { session: { title: "Project scripts", lines: 3, handoff: true, continued: prompt } }, { width: 1000, height: 800 }, { extra, colorScheme });
        await openCloudSession(later, "Project scripts");
        await later.getByText("I have the history").filter({ visible: true }).waitFor();
        await later.waitForTimeout(800);
        const read = await later.evaluate(() => [...document.querySelectorAll("[data-chat-scroller]")].find((el) => el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility === "visible")?.innerText ?? "");
        if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await later.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/${name}-closed-before-${colorScheme}.png` });
        failed += report(`${name}-closed-before ${colorScheme}`, { "the earlier conversation is read from the workspace": read.includes("chunk 3 of 3") && read.indexOf("I have the history") > read.indexOf("chunk 3 of 3") }, { read: read.slice(0, 300) });
        await later.close();
      }
      await vm.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}
if (failed) process.exit(1);
