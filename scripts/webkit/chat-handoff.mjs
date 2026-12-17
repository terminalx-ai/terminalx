#!/usr/bin/env node
// A provider switch starts the new agent with a handoff prompt that carries the
// earlier conversation as context. The chat shows it as one compact
// "Continued from …" card with that context folded, in light and dark, with no
// per-turn provider badges, provider bar or "Switched to" dividers around it.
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
    const card = page.getByTestId("continuation-user-bubble").filter({ visible: true }).first();
    await card.waitFor();
    await page.evaluate(() => document.fonts.ready);

    const folded = await page.evaluate(() => {
      const visible = (el) => el.getBoundingClientRect().height > 0;
      const card = [...document.querySelectorAll('[data-testid="continuation-user-bubble"]')].find(visible);
      const scroller = [...document.querySelectorAll("[data-chat-scroller]")].find(visible);
      return {
        cards: [...document.querySelectorAll('[data-testid="continuation-user-bubble"]')].filter(visible).length,
        text: card.innerText,
        height: card.getBoundingClientRect().height,
        contextShown: card.querySelector("details").open || card.innerText.includes("The settings page saves twice"),
        badges: document.querySelectorAll('[data-testid="turn-provider-badge"]').length,
        bar: document.querySelectorAll('[data-testid="session-provider-bar"]').length,
        dividers: document.querySelectorAll('[data-testid="provider-handoff-divider"]').length,
        rawHeader: scroller.innerText.includes("Continue work from the prior TerminalX"),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    if (process.env.WEBKIT_LAYOUT_SCREENSHOTS) await page.screenshot({ path: `${process.env.WEBKIT_LAYOUT_SCREENSHOTS}/chat-handoff-${colorScheme}.png` });

    await card.getByText("Handoff context").click();
    const opened = await card.evaluate((el) => {
      const details = el.querySelector("details");
      const scroller = el.querySelector("[data-chat-scrollbox]");
      const bubble = el.getBoundingClientRect();
      // Nothing inside the open card may paint past its edge (the real app spilled the context out).
      // What sits inside a scroll box is clipped by it, so check the scroll box itself and everything outside it.
      const spill = Math.max(0, ...[...el.querySelectorAll("*")]
        .filter((child) => !child.parentElement.closest("[data-chat-scrollbox]"))
        .map((child) => child.getBoundingClientRect())
        .filter((box) => box.height > 0)
        .map((box) => box.bottom - bubble.bottom));
      const title = [...el.querySelectorAll("p")].find((p) => p.textContent === "Fix the login redirect");
      return {
        shown: details.open,
        scrolls: !!scroller && scroller.scrollHeight > scroller.clientHeight,
        spill,
        titleHeight: title ? title.getBoundingClientRect().height : 0,
        text: details.innerText,
      };
    });

    failed += report(`chat-handoff ${colorScheme}`, {
      "one compact card for the handoff": folded.cards === 1 && folded.height < 140,
      "names where it came from and the conversation": folded.text.includes("Continued from Claude") && folded.text.includes("Fix the login redirect"),
      "keeps the historical context folded": !folded.contextShown && !folded.rawHeader,
      "no per-turn provider badges, provider bar or Switched-to dividers": folded.badges === 0 && folded.bar === 0 && folded.dividers === 0,
      "the page does not scroll sideways": folded.overflow <= 1,
      "Handoff context opens the full prompt in its own scroll box": opened.shown && opened.scrolls && opened.text.includes("The settings page saves twice."),
      "the open context stays inside the card": opened.spill <= 1,
      "the conversation title stays visible when the context is open": opened.titleHeight > 0,
    }, { folded, opened: { shown: opened.shown, scrolls: opened.scrolls, spill: opened.spill, titleHeight: opened.titleHeight } });
    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}
if (failed) process.exit(1);
