#!/usr/bin/env node
// WebKit check: organizations that share a name are told apart wherever a list
// offers them, in light and dark, at a wide and a narrow window:
//
// - "Where it runs" in the new-session form, and its chip once one is chosen;
// - the Cloud VMs page's organization filter;
// - the New cloud workspace dialog's organization picker;
// - the sidebar's headings, at its narrowest and default widths: the end of the
//   address, where such names differ, is drawn whole however long the rest is.
//
// A name nobody shares stays as it is, no two rows read the same, and each
// row's text fits its row.
//
// With SCREENSHOTS=<dir> it also saves the screens.
//
//   pnpm build && npx playwright install webkit && node scripts/webkit/same-name-organizations.mjs
import { launch, open, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SCREENSHOTS ?? null;
const server = await serve();
const browser = await launch();
let failed = 0;

const extra = `(() => {
  const stub = window.__PW_STUB__;
  const now = Date.now();
  const org = (id, name, slug) => ({ id, name, slug, role: "owner", isPersonal: false, cloud: { enabled: true, flags: {} } });
  stub.answers.account_status = { ...stub.answers.account_status, identity: { name: "Alice", email: "a@b.c", organization: "Orchard", organizationId: "org-a" }, multiOrg: true,
    organizations: [org("org-a", "Orchard", "orchard"), org("org-b", "Orchard", "orchard-2"), org("org-c", "Orchard", "orchard-3"), org("org-d", "Harbour", "harbour")] };
  const api = { identity: "github.com/acme/api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", primary: true };
  const ws = (orgId, id, name) => ({ workspace: { id, orgId, name, provider: "local-docker", state: "ready", accessMode: "organization", createdAt: 1, updatedAt: now, lastActivityAt: now, releaseDisposition: null, repositories: [api] }, latestOperation: null });
  stub.answers.cloud_catalog_load = { version: 1, createMemory: {}, orgs: {} };
  stub.answers.cloud_workspaces = ({ orgId }) => ({ workspaces: [ws(orgId ?? "org-a", "w-" + (orgId ?? "org-a"), "api-fix")], quota: { used: 1, limit: 2, running: { used: 1, limit: 2 } } });
  stub.answers.cloud_workspace_repositories = () => ({ configured: true, repositories: [{ fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git" }] });
})();`;

/** Each row's text, and whether any of it is cut off. */
const rowsOf = (rows) => rows.evaluateAll((elements) => elements.map((element) => ({
  text: element.innerText.split("\n")[0].trim(),
  cut: [element, ...element.querySelectorAll("*")].some((part) => part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).overflowX !== "visible" && part.clientWidth > 0),
})));
const settle = async (page) => { await page.waitForTimeout(250); };
const NAMES = ["Orchard · orchard", "Orchard · orchard-2", "Orchard · orchard-3", "Harbour"];
const same = (rows, wanted) => JSON.stringify(rows.map((row) => row.text).sort()) === JSON.stringify([...wanted].sort());
const distinct = (rows) => new Set(rows.map((row) => row.text)).size === rows.length;

for (const colorScheme of ["light", "dark"]) {
  for (const size of [{ width: 1100, height: 760 }, { width: 760, height: 680 }]) {
    const name = `${size.width}px, ${colorScheme}`;
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, size, { extra, colorScheme });
    page.setDefaultTimeout(12_000);
    const shot = async (label) => {
      if (shots) await page.screenshot({ path: `${shots}/${label}-${size.width}-${colorScheme}.png` });
    };
    await sidebar(page);
    await page.locator('[data-testid="cloud-org-list"][data-org="org-d"]').waitFor();

    await page.keyboard.press("Meta+n");
    await page.getByTestId("where-it-runs").click();
    const menu = page.getByTestId("where-menu");
    await menu.getByTestId(/^where-cloud-/).nth(3).waitFor();
    await settle(page);
    const where = await rowsOf(menu.getByTestId(/^where-cloud-/));
    await shot("where-it-runs");
    failed += report(`Where it runs (${name})`, {
      "every organization has its own name": distinct(where) && same(where, NAMES.map((label) => `Remote · ${label}`)),
      "no name is cut off": where.every((row) => !row.cut),
    }, where);
    await menu.getByTestId("where-cloud-org-b").click();
    const chip = page.getByTestId("cloud-runs-in");
    await chip.waitFor();
    await settle(page);
    const label = await chip.getAttribute("aria-label");
    await shot("chosen");
    failed += report(`chosen organization (${name})`, { "the chip names the one chosen": label === "Where it runs: Orchard · orchard-2 cloud" }, label);

    await page.getByTestId("sidebar-rail").getByRole("button", { name: /^Cloud VMs/ }).click();
    await page.getByTestId("cloud-vms-org-scope").click();
    await page.getByRole("option").nth(4).waitFor();
    await settle(page);
    const scope = await rowsOf(page.getByRole("option"));
    await shot("cloud-vms");
    failed += report(`Cloud VMs filter (${name})`, {
      "every organization has its own name": distinct(scope) && same(scope, ["All organizations", ...NAMES]),
      "no name is cut off": scope.every((row) => !row.cut),
    }, scope);
    await page.keyboard.press("Escape");

    await page.getByTestId("cloud-vms-new").click();
    await page.getByTestId("cloud-new-workspace-org-select").click();
    await page.getByRole("option").nth(3).waitFor();
    await settle(page);
    const picker = await rowsOf(page.getByRole("option"));
    await shot("new-workspace");
    failed += report(`New cloud workspace (${name})`, {
      "every organization has its own name": distinct(picker) && same(picker, NAMES),
      "no name is cut off": picker.every((row) => !row.cut),
    }, picker);
    await page.close();
  }
}

for (const colorScheme of ["light", "dark"]) {
  for (const width of [200, 268, 420]) {
    const name = `${width}px sidebar, ${colorScheme}`;
    const page = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 1100, height: 760 }, {
      extra: `${extra.replace('"orchard-3"', '"orchard-holdings-international-3"')}
        localStorage.setItem("raccoon.prefs", JSON.stringify({ ...JSON.parse(localStorage.getItem("raccoon.prefs") || "{}"), sidebarWidth: ${width} }));`,
      colorScheme,
    });
    page.setDefaultTimeout(12_000);
    await sidebar(page);
    await page.locator('[data-testid="cloud-org-list"][data-org="org-d"]').waitFor();
    await settle(page);
    const headings = await page.locator('[data-testid="cloud-org-list"] [data-list-name]').evaluateAll((labels) => labels.map((label) => {
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      let last = null;
      while (walker.nextNode()) if (walker.currentNode.data.trim()) last = walker.currentNode;
      const range = document.createRange();
      range.setStart(last, Math.max(0, last.length - 2));
      range.setEnd(last, last.length);
      const end = range.getBoundingClientRect();
      // Every box that clips the text's end, from the text up to its row.
      let shown = end.width > 0;
      for (let box = last.parentElement; box && !box.matches("section"); box = box.parentElement) {
        const edge = box.getBoundingClientRect();
        if (getComputedStyle(box).overflowX !== "visible" && (end.left < edge.left - 1 || end.right > edge.right + 1)) shown = false;
      }
      const button = label.closest("button").getBoundingClientRect();
      return { text: label.textContent, shown, inside: label.getBoundingClientRect().right <= button.right + 1 };
    }));
    if (shots) await page.screenshot({ path: `${shots}/sidebar-${width}-${colorScheme}.png`, clip: { x: 0, y: 0, width: width + 20, height: 760 } });
    failed += report(`sidebar headings (${name})`, {
      "every organization has its own name": new Set(headings.map((heading) => heading.text)).size === 4,
      "the end of each address is drawn": headings.filter((heading) => heading.text.includes(" · ")).every((heading) => heading.shown),
      "each name stays inside its heading": headings.every((heading) => heading.inside),
    }, headings);
    await page.close();
  }
}

await browser.close();
server.close();
if (failed) process.exit(1);
