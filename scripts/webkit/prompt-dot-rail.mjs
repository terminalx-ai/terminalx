#!/usr/bin/env node
// Real WebKit verification for the middle-section PromptMap circular dot rail:
//   - a long chat opens with its newest prompts' dots; scrolling up adds the older ones, page by page
//   - circular dot geometry (6-7px equal w/h, rounded-full) and status attributes
//   - scroll-spy accuracy (bottom edge last prompt active, top edge first prompt active, middle)
//   - click-to-jump on a 60-prompt virtualized transcript + destination turn highlight pulse
//   - tooltip viewport clamping on top-most and bottom-most dots (with #index / total)
//   - roving keyboard navigation (ArrowDown/ArrowUp/Home/End, Enter/Space, Escape)
//   - zero neighbor layout shift on hover
//   - wheel over rail scrolls the rail without hijacking the transcript scroller
//
// pnpm build && pnpm test:webkit-prompt-dot-rail
import assert from "node:assert/strict";
import { launch, open, openAgentTab, openConversation, report, serve } from "./harness.mjs";

const TOTAL = 60;
const FIRST_PAGE = 15; // DEFAULT_TAIL_TURNS in src-tauri/src/session.rs
const ERROR_INDEX = 17; // 1-based Prompt 18

const extra = `(() => {
  localStorage.setItem("raccoon.prefs", JSON.stringify({ promptMap: true, foldToolCalls: true }));
  window.__PW_STUB__.answers.load_tab_events = ({ tabId }) => {
    const events = [];
    const baseMs = Date.parse("2026-12-05T10:00:00Z");
    const push = (payload, offsetMin) => events.push({
      id: "dr-" + events.length,
      seq: events.length + 1,
      sessionId: "local-s1",
      tabId,
      harness: "gemini",
      ts: new Date(baseMs + offsetMin * 60_000).toISOString(),
      payload,
    });
    for (let i = 0; i < ${TOTAL}; i++) {
      push({ type: "user_message", text: "Prompt " + (i + 1) + ": inspect module " + (i + 1) + " and verify layout invariants", queued: false }, i * 3);
      if (i === ${ERROR_INDEX}) {
        push({ type: "error", message: "Command failed with exit code 1", fatal: false }, i * 3 + 1);
        push({ type: "turn_completed", status: "error", finalText: "Command failed with exit code 1", durationMs: 1200 }, i * 3 + 2);
      } else {
        push({ type: "assistant_text", text: "Completed analysis for module " + (i + 1) + ".\\n\\n" + "Detailed explanation paragraph for verification.\\n\\n".repeat(4) }, i * 3 + 1);
        push({ type: "turn_completed", status: "ok", durationMs: 900 }, i * 3 + 2);
      }
    }
    return events;
  };
})();`;

/** Poll an async predicate until true (bounded by timeoutMs). */
async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return fn();
}

const server = await serve();
let browser;
let failed = 0;

try {
  browser = await launch();
  for (const colorScheme of ["dark", "light"]) {
    const page = await open(
      browser,
      server.url,
      { cloud: false, localProjects: 1, localSession: true },
      { width: 1280, height: 820 },
      { extra, colorScheme },
    );
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await openConversation(page, "Local long session");
    await openAgentTab(page, "gemini tab");

    const scroller = page.locator("[data-chat-scroller]:visible");
    const nav = page.locator('[data-testid="prompt-map"]:visible');
    const rail = nav.locator("ol");
    const dots = nav.locator("ol button");

    await scroller.getByText(`Prompt ${TOTAL}: inspect module ${TOTAL}`, { exact: false }).waitFor();
    await nav.waitFor();
    await page.evaluate(() => document.fonts.ready);

    // Wait for initial follow-to-bottom + scroll-spy settle on the visible PromptMap.
    const opened = await waitUntil(async () =>
      (await dots.count()) === FIRST_PAGE && (await dots.nth(FIRST_PAGE - 1).getAttribute("aria-current")) === "true",
    );
    assert.ok(opened, `${colorScheme}: the chat did not open on the newest of its ${FIRST_PAGE} loaded prompts (${await dots.count()} dots)`);

    // The reader scrolls up until every older page is there, then back down.
    const whole = await waitUntil(async () => {
      if ((await dots.count()) === TOTAL) return true;
      await scroller.evaluate((el) => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        el.scrollTop = el.scrollTop > 0 ? 0 : 200;
      });
      return false;
    }, 20_000);
    assert.ok(whole, `${colorScheme}: scrolling up loaded ${await dots.count()} of ${TOTAL} prompts`);
    // Turns are measured as they come into view, so the bottom moves a few times: it has to hold still.
    let still = 0;
    const settledBottom = await waitUntil(async () => {
      const atBottom = await scroller.evaluate((el) => {
        const left = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (left > 1) el.scrollTop = el.scrollHeight;
        return left <= 1;
      });
      still = atBottom && (await dots.nth(TOTAL - 1).getAttribute("aria-current")) === "true" ? still + 1 : 0;
      return still >= 10;
    });
    assert.ok(settledBottom, `${colorScheme}: the bottom dot (#${TOTAL}) did not activate`);

    // 1. Circular dot geometry & status attributes.
    const dotMetrics = await nav.evaluate((navEl, errorIdx) => {
      const buttons = [...navEl.querySelectorAll("ol button")];
      const sampleIdle = buttons[0].querySelector("[data-prompt-dot]");
      const sampleActive = buttons[buttons.length - 1].querySelector("[data-prompt-dot]");
      const idleBox = sampleIdle.getBoundingClientRect();
      const activeBox = sampleActive.getBoundingClientRect();
      const idleStyle = getComputedStyle(sampleIdle);
      const radius = parseFloat(idleStyle.borderTopLeftRadius);
      return {
        count: buttons.length,
        idleW: idleBox.width,
        idleH: idleBox.height,
        activeW: activeBox.width,
        activeH: activeBox.height,
        circular: Math.abs(idleBox.width - idleBox.height) <= 0.5 && Math.abs(activeBox.width - activeBox.height) <= 0.5 && radius >= 3,
        sizeInRange: idleBox.width >= 5.5 && idleBox.width <= 7.5 && activeBox.width >= 6.5 && activeBox.width <= 9.5,
        errorStatus: buttons[errorIdx]?.getAttribute("data-status"),
        idleStatus: buttons[0]?.getAttribute("data-status"),
        tabbableCount: buttons.filter((b) => b.tabIndex === 0).length,
      };
    }, ERROR_INDEX);

    // 2. Scroll-spy: bottom edge (Prompt 60 active), top edge (Prompt 1 active), middle.
    const bottomActive = await dots.nth(TOTAL - 1).getAttribute("aria-current");

    await scroller.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop = 0;
    });
    await waitUntil(async () => (await dots.nth(0).getAttribute("aria-current")) === "true");
    const topActive = await dots.nth(0).getAttribute("aria-current");

    await scroller.evaluate((el) => {
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
    });
    await waitUntil(async () => {
      const idx = await nav.evaluate((navEl) =>
        [...navEl.querySelectorAll("ol button")].findIndex((b) => b.getAttribute("aria-current") === "true"),
      );
      return idx >= 10 && idx <= 50;
    });
    const middleActiveIdx = await nav.evaluate((navEl) =>
      [...navEl.querySelectorAll("ol button")].findIndex((b) => b.getAttribute("aria-current") === "true"),
    );

    // 3. Zero neighbor hover shift (wait until rail auto-center settles first so no scroll animation is in flight).
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await waitUntil(async () => (await dots.nth(0).getAttribute("aria-current")) === "true");
    await rail.evaluate((el) => { el.scrollTo({ top: 0, behavior: "auto" }); });
    await waitUntil(async () => {
      const a = await rail.evaluate((el) => el.scrollTop);
      await new Promise((r) => setTimeout(r, 80));
      const b = await rail.evaluate((el) => el.scrollTop);
      return a === 0 && b === 0;
    });
    await page.mouse.move(10, 10);
    await page.waitForTimeout(80);
    const beforeHoverRects = await nav.evaluate((navEl) =>
      [...navEl.querySelectorAll("ol li")].slice(0, 8).map((li) => {
        const r = li.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    await dots.nth(3).hover();
    await page.waitForTimeout(200);
    const afterHoverRects = await nav.evaluate((navEl) =>
      [...navEl.querySelectorAll("ol li")].slice(0, 8).map((li) => {
        const r = li.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    const maxShift = Math.max(
      ...beforeHoverRects.map((b, i) =>
        Math.max(
          Math.abs(b.x - afterHoverRects[i].x),
          Math.abs(b.y - afterHoverRects[i].y),
          Math.abs(b.w - afterHoverRects[i].w),
          Math.abs(b.h - afterHoverRects[i].h),
        ),
      ),
    );

    // 4. Tooltip viewport clamping on top-most and bottom-most dots (with #index / total).
    const tooltip = nav.locator('[role="tooltip"]');
    await page.mouse.move(10, 10);
    await tooltip.waitFor({ state: "detached" });
    await dots.nth(0).hover();
    await tooltip.waitFor();
    const topTooltipCheck = await nav.evaluate((navEl) => {
      const n = navEl.getBoundingClientRect();
      const t = navEl.querySelector('[role="tooltip"]').getBoundingClientRect();
      const text = navEl.querySelector('[role="tooltip"]').textContent ?? "";
      return {
        hasCounter: text.includes("#1 / 60"),
        insideNav: t.top >= n.top - 1 && t.bottom <= n.bottom + 1,
        insideViewport: t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight,
      };
    });

    await page.mouse.move(10, 10);
    await rail.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(60);
    await dots.nth(TOTAL - 1).hover();
    await tooltip.waitFor();
    const bottomTooltipCheck = await nav.evaluate((navEl) => {
      const n = navEl.getBoundingClientRect();
      const t = navEl.querySelector('[role="tooltip"]').getBoundingClientRect();
      const text = navEl.querySelector('[role="tooltip"]').textContent ?? "";
      return {
        hasCounter: text.includes("#60 / 60"),
        insideNav: t.top >= n.top - 1 && t.bottom <= n.bottom + 1,
        insideViewport: t.left >= 0 && t.right <= innerWidth && t.top >= 0 && t.bottom <= innerHeight,
      };
    });

    // 5. Click-to-jump (from bottom to Prompt 1) + destination highlight pulse.
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await waitUntil(async () => (await dots.nth(TOTAL - 1).getAttribute("aria-current")) === "true");
    await rail.evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(50);
    await dots.nth(0).click();
    await waitUntil(async () =>
      scroller.evaluate((el) => {
        const firstTurn = el.querySelector("[data-turn]");
        const highlighted = el.querySelector('[data-jump-highlighted="true"]');
        return !!firstTurn && !!highlighted && !!firstTurn.textContent?.includes("Prompt 1:");
      }),
    );
    const jumpCheck = {
      scrollNearTop: await scroller.evaluate((el) => el.scrollTop < 200),
      highlightedPrompt1: await scroller.evaluate(
        (el) => !!el.querySelector('[data-jump-highlighted="true"]')?.textContent?.includes("Prompt 1:"),
      ),
      activeFirst: (await dots.nth(0).getAttribute("aria-current")) === "true",
    };

    // 5b. Prev/Next stepper buttons: at Prompt 1, Prev is disabled and Next steps to Prompt 2.
    const prevBtn = nav.getByTestId("prompt-map-prev");
    const nextBtn = nav.getByTestId("prompt-map-next");
    const prevDisabledAtFirst = await prevBtn.isDisabled();
    const nextEnabledAtFirst = !(await nextBtn.isDisabled());
    await nextBtn.click();
    const steppedToPrompt2 = await waitUntil(async () => (await dots.nth(1).getAttribute("aria-current")) === "true");
    await prevBtn.click();
    const steppedBackToPrompt1 = await waitUntil(async () => (await dots.nth(0).getAttribute("aria-current")) === "true");

    // 6. Keyboard navigation: roving tabindex, Home/ArrowDown/ArrowUp/End, Enter/Space, Escape.
    await page.mouse.move(10, 10);
    const activeTabbable = nav.locator('ol button[tabindex="0"]');
    await activeTabbable.focus();
    await page.keyboard.press("Home");
    const afterHome = await nav.evaluate((navEl) => ({
      focusedLabel: document.activeElement?.getAttribute("aria-label") ?? "",
      tip: navEl.querySelector('[role="tooltip"]')?.textContent ?? "",
      tabbableCount: [...navEl.querySelectorAll("ol button")].filter((b) => b.tabIndex === 0).length,
    }));
    await page.keyboard.press("ArrowDown");
    const afterDown = await nav.evaluate((navEl) => ({
      focusedLabel: document.activeElement?.getAttribute("aria-label") ?? "",
      tip: navEl.querySelector('[role="tooltip"]')?.textContent ?? "",
    }));
    await page.keyboard.press("ArrowUp");
    const afterUp = await nav.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    await page.keyboard.press("End");
    const afterEnd = await nav.evaluate((navEl) => ({
      focusedLabel: document.activeElement?.getAttribute("aria-label") ?? "",
      tip: navEl.querySelector('[role="tooltip"]')?.textContent ?? "",
    }));
    await page.keyboard.press("Enter");
    const jumpedToEnd = await waitUntil(async () =>
      scroller.evaluate((el, total) => !!el.textContent?.includes(`Prompt ${total}: inspect module ${total}`) && el.scrollTop > 2000, TOTAL),
    );
    await page.keyboard.press("Space");
    await page.keyboard.press("Escape");
    const tipDismissed = await waitUntil(async () => (await tooltip.count()) === 0, 2000);

    // 7. Wheel over rail scrolls rail without hijacking transcript.
    await rail.evaluate((el) => { el.scrollTop = 0; });
    await scroller.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(80);
    const railBox = await rail.boundingBox();
    const beforeWheel = {
      rail: await rail.evaluate((el) => el.scrollTop),
      transcript: await scroller.evaluate((el) => el.scrollTop),
    };
    await page.mouse.move(railBox.x + railBox.width / 2, railBox.y + railBox.height / 2);
    await page.mouse.wheel(0, 180);
    await page.waitForTimeout(120);
    const afterWheel = {
      rail: await rail.evaluate((el) => el.scrollTop),
      transcript: await scroller.evaluate((el) => el.scrollTop),
    };

    // 8. Settings general.promptMap switch toggles the rail OFF and back ON.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main", { name: "Settings", exact: true });
    await settings.waitFor();
    await settings.getByRole("button", { name: "Conversations", exact: true }).click();
    const promptMapSwitch = settings.getByRole("switch", { name: /prompt map/i });
    await promptMapSwitch.waitFor();
    await promptMapSwitch.click();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    const hiddenAfterToggleOff = await waitUntil(async () => (await nav.count()) === 0, 3000);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await settings.waitFor();
    await settings.getByRole("button", { name: "Conversations", exact: true }).click();
    await promptMapSwitch.waitFor();
    await promptMapSwitch.click();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    const restoredAfterToggleOn = await waitUntil(async () => (await dots.count()) === TOTAL, 3000);

    failed += report(`prompt-dot-rail (${colorScheme})`, {
      "renders 60 circular 6-7px dots with status cues and single roving tabIndex":
        dotMetrics.count === TOTAL
        && dotMetrics.circular
        && dotMetrics.sizeInRange
        && dotMetrics.errorStatus === "error"
        && dotMetrics.idleStatus === "idle"
        && dotMetrics.tabbableCount === 1,
      "scroll-spy tracks bottom edge (#60), top edge (#1), and middle prompts":
        bottomActive === "true" && topActive === "true" && middleActiveIdx >= 10 && middleActiveIdx <= 50,
      "hover causes zero neighbor layout shift": maxShift <= 0.1,
      "top-most dot tooltip shows #1 / 60 and clamps inside rail & viewport":
        topTooltipCheck.hasCounter && topTooltipCheck.insideNav && topTooltipCheck.insideViewport,
      "bottom-most dot tooltip shows #60 / 60 and clamps inside rail & viewport":
        bottomTooltipCheck.hasCounter && bottomTooltipCheck.insideNav && bottomTooltipCheck.insideViewport,
      "click-to-jump mounts Prompt 1, activates dot #1, and highlights destination turn":
        jumpCheck.scrollNearTop && jumpCheck.highlightedPrompt1 && jumpCheck.activeFirst,
      "Prev/Next stepper buttons disable at edges and step between prompts":
        prevDisabledAtFirst && nextEnabledAtFirst && steppedToPrompt2 && steppedBackToPrompt1,
      "keyboard nav supports Home/ArrowDown/ArrowUp/End, Enter/Space jump, and Escape dismiss":
        afterHome.focusedLabel.startsWith("Prompt 1:")
        && afterHome.tip.includes("#1 / 60")
        && afterHome.tabbableCount === 1
        && afterDown.focusedLabel.startsWith("Prompt 2:")
        && afterDown.tip.includes("#2 / 60")
        && afterUp.startsWith("Prompt 1:")
        && afterEnd.focusedLabel.startsWith(`Prompt ${TOTAL}:`)
        && afterEnd.tip.includes(`#${TOTAL} / ${TOTAL}`)
        && jumpedToEnd
        && tipDismissed,
      "wheel over rail scrolls the rail without hijacking the transcript":
        afterWheel.rail > beforeWheel.rail && Math.abs(afterWheel.transcript - beforeWheel.transcript) <= 1,
      "Settings promptMap switch cleanly hides and restores the dot rail":
        hiddenAfterToggleOff && restoredAfterToggleOn,
      "no browser page errors": errors.length === 0,
    }, {
      dotMetrics,
      middleActiveIdx,
      maxShift,
      topTooltipCheck,
      bottomTooltipCheck,
      jumpCheck,
      prevDisabledAtFirst,
      nextEnabledAtFirst,
      steppedToPrompt2,
      steppedBackToPrompt1,
      afterHome,
      afterDown,
      afterUp,
      afterEnd,
      jumpedToEnd,
      tipDismissed,
      beforeWheel,
      afterWheel,
      hiddenAfterToggleOff,
      restoredAfterToggleOn,
      errors,
    });

    await page.close();
  }
} finally {
  await browser?.close();
  server.close();
}

assert.equal(failed, 0, `${failed} check(s) failed`);
