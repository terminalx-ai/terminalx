#!/usr/bin/env node
// The README's hero image: the built app in real WebKit with a fixture of neutral projects and sessions, so the
// capture holds no one's private work. Synthetic data only; no app or agent launch.
//   pnpm build && node scripts/webkit/readme-hero.mjs     (writes docs/assets/readme-hero-dark.png and -light.png)
//   node scripts/webkit/readme-hero.mjs --out /tmp/hero   (writes /tmp/hero-dark.png and /tmp/hero-light.png)
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launch, open, openSession, serve } from "./harness.mjs";

const { values: options } = parseArgs({ options: { out: { type: "string" } } });
const base = options.out ?? fileURLToPath(new URL("../../docs/assets/readme-hero", import.meta.url));

// Everything below runs in the page after the Tauri stub, replacing its sidebar fixture.
const extra = `(() => {
  const answers = window.__PW_STUB__.answers;
  const now = Date.now();
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const projects = [
    { path: "/repos/storefront", name: "storefront" },
    { path: "/repos/api-server", name: "api-server" },
    { path: "/repos/docs-site", name: "docs-site" },
  ];
  answers.list_projects = { projects, lastSelected: projects[0].path };
  answers.list_harnesses = [
    { id: "claude", name: "Claude Code", available: true },
    { id: "codex", name: "Codex", available: true },
    { id: "gemini", name: "Gemini CLI", available: true },
  ];
  const tab = (id, harness, title, status, minutesAgo) => ({ id, harness, title, model: "", permissionMode: "acceptEdits", status, created: at(minutesAgo + 30), modified: at(minutesAgo) });
  const session = (id, project, branch, title, tabs, minutesAgo, extra = {}) => ({
    id, projectPath: project.path, cwd: project.path + "/.raccoon/worktrees/" + branch.split("/").pop(), branch,
    worktreeRemoved: false, title, created: at(minutesAgo + 40), modified: at(minutesAgo), archived: false, pinned: false,
    tabs, activeTab: tabs[0].id, ...extra,
  });
  const [storefront, api, docs] = projects;
  answers.list_sessions = [
    session("hero", storefront, "raccoon/checkout-coupons", "Apply coupon codes at checkout", [tab("hero-t", "claude", "Apply coupon codes at checkout", "in_progress", 0)], 0),
    session("s2", storefront, "raccoon/cart-a11y", "Fix cart drawer focus trap", [tab("s2-t", "codex", "Fix cart drawer focus trap", "waiting", 3)], 3),
    session("s3", api, "raccoon/rate-limit", "Add per-key rate limiting", [tab("s3-t", "claude", "Add per-key rate limiting", "in_progress", 1)], 1),
    session("s4", api, "raccoon/flaky-orders-test", "Fix flaky orders test", [tab("s4-t", "gemini", "Fix flaky orders test", "completed", 12)], 12),
    session("s5", docs, "raccoon/search-index", "Rebuild search index on deploy", [tab("s5-t", "codex", "Rebuild search index on deploy", "completed", 26)], 26),
    session("s6", docs, "raccoon/dark-mode-code", "Dark mode for code blocks", [tab("s6-t", "claude", "Dark mode for code blocks", "idle", 55)], 55),
  ];
  answers.list_workspaces = ({ project } = {}) => answers.list_sessions
    .filter((s) => !project || s.projectPath === project)
    .map((s) => ({ path: s.cwd, name: s.branch.split("/").pop(), branch: s.branch, head: "4f1c2ab", isMain: false, managed: true, uncommitted: s.id === "hero" ? 3 : 0, additions: s.id === "hero" ? 86 : 0, deletions: s.id === "hero" ? 12 : 0, unpushed: 0, ahead: 0, behind: 0 }));

  let seq = 0;
  const cwd = answers.list_sessions[0].cwd;
  const ev = (minutesAgo, payload) => ({ id: "h" + (++seq), seq, sessionId: "hero", tabId: "hero-t", harness: "claude", ts: at(minutesAgo), messageTs: at(minutesAgo), payload });
  const call = (m, callId, name, toolType, input) => ev(m, { type: "tool_call_started", callId, name, toolType, input });
  const done = (m, callId, text) => ev(m, { type: "tool_call_completed", callId, result: { text, isError: false } });
  const events = [
    ev(9, { type: "user_message", text: "Customers should be able to enter a coupon code at checkout. Validate it against the promotions API, show the discount in the order summary, and add tests.", queued: false }),
    ev(9, { type: "turn_started" }),
    ev(8.9, { type: "assistant_text", text: "I'll look at how checkout builds the order summary and how the promotions client is called, then add the coupon field." }),
    call(8.8, "r1", "Read", "file_read", { file_path: cwd + "/src/checkout/OrderSummary.tsx" }),
    done(8.7, "r1", "export function OrderSummary({ cart }: Props) {\\n  const totals = computeTotals(cart);\\n  ..."),
    call(8.6, "g1", "Grep", "search", { pattern: "promotions", path: cwd + "/src", output_mode: "files_with_matches" }),
    done(8.5, "g1", "src/api/promotions.ts\\nsrc/checkout/totals.ts"),
    ev(8.2, { type: "reasoning", text: "computeTotals already accepts adjustments; a validated coupon can become one adjustment, so the summary renders it without a new code path." }),
    call(7.5, "e1", "Edit", "file_edit", { file_path: cwd + "/src/checkout/totals.ts" }),
    ev(7.5, { type: "file_edits", callId: "e1", edits: [{ path: cwd + "/src/checkout/totals.ts", kind: "update", oldText: "export function computeTotals(cart: Cart): Totals {\\n  const subtotal = sum(cart.items);", newText: "export function computeTotals(cart: Cart, coupon?: Coupon): Totals {\\n  const subtotal = sum(cart.items);\\n  const discount = coupon ? discountFor(coupon, subtotal) : 0;" }] }),
    done(7.4, "e1", "ok"),
    call(6.8, "w1", "Write", "file_write", { file_path: cwd + "/src/checkout/CouponField.tsx" }),
    ev(6.8, { type: "file_edits", callId: "w1", edits: [{ path: cwd + "/src/checkout/CouponField.tsx", kind: "create", oldText: "", newText: "export function CouponField({ onApply }: Props) {\\n  const [code, setCode] = useState(\\"\\");\\n  return <form onSubmit={() => onApply(code)}>...</form>;\\n}" }] }),
    done(6.7, "w1", "ok"),
    call(5.5, "b1", "Bash", "shell", { command: "pnpm vitest run src/checkout" }),
    done(4.9, "b1", "✓ applies a percentage coupon\\n✓ rejects an expired code\\n✓ shows the discount in the summary\\nTest Files  3 passed (3)\\nTests  14 passed (14)"),
    ev(4.8, { type: "assistant_text", text: "Coupons now work end to end:\\n\\n- **CouponField** validates the code with \`promotions.validate()\` and shows the error inline.\\n- **computeTotals** takes the coupon as an adjustment, so the order summary lists the discount.\\n- Three new tests cover percentage, fixed and expired codes. All 14 checkout tests pass." }),
    ev(4.7, { type: "turn_completed", status: "ok", durationMs: 252_000, usage: { inputTokens: 1200, outputTokens: 2400, cacheReadTokens: 88000, cacheWriteTokens: 21000 } }),
    ev(1, { type: "user_message", text: "Great. Open a pull request against main.", queued: false }),
    ev(1, { type: "turn_started" }),
    call(0.8, "b2", "Bash", "shell", { command: "git commit -am 'Apply coupon codes at checkout' && git push -u origin raccoon/checkout-coupons" }),
    done(0.6, "b2", "[raccoon/checkout-coupons 4f1c2ab] Apply coupon codes at checkout\\n 5 files changed, 86 insertions(+), 12 deletions(-)"),
    call(0.4, "b3", "Bash", "shell", { command: "gh pr create --base main --fill" }),
  ];
  answers.load_tab_events = ({ tabId }) => tabId === "hero-t" ? events : [];
  localStorage.setItem("raccoon.prefs", JSON.stringify({ introSlides: false, foldToolCalls: true, transcriptLayout: "chat" }));
})();`;

const server = await serve();
const browser = await launch();
try {
  for (const scheme of ["dark", "light"]) {
    const out = `${base}-${scheme}.png`;
    const page = await open(browser, server.url, { cloud: false, localProjects: 3 }, { width: 1440, height: 960 }, { extra, colorScheme: scheme, reducedMotion: "reduce" });
    await openSession(page, "hero", /.*/).catch(() => {});
    await page.getByTestId("turn-fold").filter({ hasText: /^Working/ }).last().waitFor();
    await page.getByRole("button", { name: /^(Show|Hide) panel$/ }).first().click();
    await page.waitForTimeout(2000);
    await mkdir(dirname(out), { recursive: true });
    await page.screenshot({ path: out });
    await page.close();
    console.log(`wrote ${out}`);
  }
} finally {
  await browser.close();
  server.close();
}
