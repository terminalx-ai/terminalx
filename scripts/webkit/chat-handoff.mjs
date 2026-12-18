#!/usr/bin/env node
// A provider switch starts the new agent with a handoff prompt that carries the
// earlier conversation as context. The chat shows only that the conversation
// switched: one inline "Switched from …" marker, in light and dark, with none of
// the handoff text, no message bubble or actions, and no per-turn provider
// badges, provider bar or repeated dividers around it.
//
// pnpm build && pnpm exec playwright install webkit && node scripts/webkit/chat-handoff.mjs
// Set WEBKIT_LAYOUT_SCREENSHOTS to a directory to also save a picture of each theme.
import { launch, open, openConversation, report, serve } from "./harness.mjs";

const capture = Array.from({ length: 40 }, (_, i) => `Assistant: finding ${i + 1}. The settings page saves twice.`).join("\n");
const handoff = [
  "Continue work from the prior TerminalX conversation using the context below.",
  "The original provider session and saved transcript are read-only historical reference.",
  "Inspect the current workspace, including git status and relevant files.",
  "Source metadata (historical data):",
  "```text\n" + JSON.stringify({ conversation: "Fix the login redirect", workspaceId: "local-s1", tabId: "source", originalProvider: "claude", providerSessionId: "original", workingDirectory: "/repos/sample" }, null, 2) + "\n```",
  "A complete transcript is unavailable. This is a bounded, partial recent conversation capture, with omissions explicitly marked:\n```text\n" + capture + "\n```",
].join("\n\n");

const server = await serve();
let browser;
let failed = 0;
try {
  browser = await launch();
  for (const colorScheme of ["light", "dark"]) {
    const extra = `(() => {
      window.__PW_STUB__.answers.load_tab_events = ({ tabId }) => {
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
  }
} finally {
  await browser?.close();
  server.close();
}
if (failed) process.exit(1);
