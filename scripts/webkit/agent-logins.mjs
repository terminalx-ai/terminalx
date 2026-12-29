#!/usr/bin/env node
// PRO-306: Settings → Agents in the desktop's WebKit engine, in the states
// the design screens show: an API key saved (10.19), removed (10.20), and
// imported from the login shell into Codex (10.21), plus the offer before
// an import, a key the provider refused and Codex's custom provider; and
// (#980) Add account with only This Mac's login, then several accounts and
// Remove naming the tabs that run on one. Each
// state must fit the Settings column with nothing overlapping, and a
// picture of each is written to $AGENT_LOGIN_SHOTS (default /tmp).
import { launch, open, openSettingsSection, report, serve } from "./harness.mjs";

const shots = process.env.AGENT_LOGIN_SHOTS ?? "/tmp";
const caps = { images: true, steer: false, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
const harnesses = [
  { id: "claude", name: "Claude Code", binary: "claude", available: true, installable: true, path: "/Users/ada/.local/bin/claude", installHint: "curl -fsSL https://claude.ai/install.sh | bash", installUrl: "https://docs.claude.com/claude-code", caps },
  { id: "codex", name: "Codex", binary: "codex", available: true, installable: true, path: "/opt/homebrew/bin/codex", installHint: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", installUrl: "https://developers.openai.com/codex/cli", caps },
  { id: "opencode", name: "OpenCode", binary: "opencode", available: false, installHint: "npm i -g opencode-ai", installUrl: "https://opencode.ai", caps },
];
// Runs in the page, after the stub: a backend for the agent login commands.
const backend = `(() => {
  const answers = window.__PW_STUB__.answers;
  const now = () => new Date().toISOString();
  const ready = (id) => ({ state: "ready", checkedAt: now(), version: id === "claude" ? "2.3.41" : "0.166.0", loginMethod: id === "claude" ? "Claude account" : "ChatGPT account", plan: id === "claude" ? "max" : "pro", account: "ada@example.com", organization: id === "claude" ? "Acme" : null });
  const state = window.__AGENT_LOGINS__ = {
    calls: [],
    verify: { ok: true },
    logins: {
      claude: { harness: "claude", variable: "ANTHROPIC_API_KEY", mode: "default" },
      codex: { harness: "codex", variable: "OPENAI_API_KEY", mode: "default", config: "~/.codex/config.toml" },
    },
    offers: { codex: { variable: "OPENAI_API_KEY", file: "~/.zshrc" } },
    tabs: { claude: [{ sessionId: "s1", tabId: "t1", current: true }, { sessionId: "s2", tabId: "t2", current: true }], codex: [] },
    // #980: added accounts, as the core keeps them (none at first), and the default chosen among them.
    accounts: { claude: [], codex: [] },
    defaults: {},
  };
  // The list as agent_accounts::view answers it: This Mac's login, the saved key while there is one, then the added accounts.
  const accounts = (harness) => {
    const login = state.logins[harness];
    const exists = (id) => id === "local" || (id === "api-key" && !!login.saved) || state.accounts[harness].some((account) => account.id === id);
    const chosen = exists(state.defaults[harness]) ? state.defaults[harness] : login.mode === "api_key" && login.saved ? "api-key" : "local";
    const base = { agent: harness, email: null, plan: null, organization: null, local: false, missing: false, addedAt: null };
    return {
      agent: harness,
      defaultAccount: chosen,
      projectDefaults: {},
      accounts: [
        { ...base, id: "local", kind: "subscription", label: "This Mac's login", local: true, isDefault: chosen === "local" },
        ...(login.saved ? [{ ...base, id: "api-key", kind: "apiKey", label: "API key", isDefault: chosen === "api-key", addedAt: login.saved.savedAt }] : []),
        ...state.accounts[harness].map((account) => ({ ...base, ...account, isDefault: chosen === account.id })),
      ],
    };
  };
  const masked = (harness) => harness === "claude" ? "sk-ant-api03-" + "•".repeat(24) + "4f2a" : "sk-proj-" + "•".repeat(24) + "9Qx1";
  const stale = (harness) => { state.tabs[harness] = state.tabs[harness].map((tab) => ({ ...tab, current: false })); };
  const log = (name, fn) => (args) => { state.calls.push(name); return fn(args); };
  answers.list_harnesses = ${JSON.stringify(harnesses)};
  answers.check_agent_readiness = ({ harness }) => harness === "opencode" ? { state: "missing", checkedAt: now(), version: null } : ready(harness);
  answers.agent_setup_running = null;
  // PRO-377: the latest releases, for "· up to date" beside the version.
  answers.agent_updates_check = () => [{ harness: "claude", name: "Claude Code", installed: "2.3.41", latest: "2.3.41", behind: false, offer: null }, { harness: "codex", name: "Codex", installed: "0.166.0", latest: "0.167.0", behind: true, offer: { action: "run", command: "npm install -g @openai/codex@latest", installedWith: "npm", inPlace: true } }];
  answers.agent_login_status = ({ harness }) => state.logins[harness];
  answers.agent_login_shell_offer = ({ harness }) => state.offers[harness] ?? null;
  answers.agent_login_save_key = log("save", ({ harness }) => { state.logins[harness] = { ...state.logins[harness], mode: "api_key", saved: { masked: masked(harness), savedAt: now() }, verified: undefined }; stale(harness); return state.logins[harness]; });
  answers.agent_login_verify = log("verify", ({ harness }) => { const verified = { ...state.verify, checkedAt: now() }; state.logins[harness] = { ...state.logins[harness], verified }; return verified; });
  answers.agent_login_remove_key = log("remove", ({ harness }) => { state.logins[harness] = { ...state.logins[harness], mode: "subscription", saved: undefined, verified: undefined }; return state.logins[harness]; });
  answers.agent_login_set_mode = log("mode", ({ harness, mode }) => { state.logins[harness] = { ...state.logins[harness], mode }; delete state.defaults[harness]; return state.logins[harness]; });
  answers.agent_login_import_shell = log("import", ({ harness }) => { state.logins[harness] = { ...state.logins[harness], mode: "api_key", saved: { masked: masked(harness), savedAt: now(), fromShell: { file: state.offers[harness].file } } }; state.offers[harness] = null; stale(harness); return state.logins[harness]; });
  answers.agent_login_dismiss_shell = log("dismiss", ({ harness }) => { state.offers[harness] = null; return null; });
  answers.agent_login_set_base_url = log("baseUrl", ({ harness, baseUrl }) => { state.logins[harness] = { ...state.logins[harness], baseUrl: baseUrl ? baseUrl.replace(/\\/$/, "") : undefined }; return state.logins[harness]; });
  answers.agent_login_tabs = ({ harness }) => state.tabs[harness];
  answers.agent_accounts_list = ({ harness }) => accounts(harness);
  answers.agent_accounts_readiness = ({ accountId }) => accountId.startsWith("1f") ? { ...ready("claude"), account: "ada@work.example", plan: "team" } : { state: "signed_out", checkedAt: now(), version: "2.3.41" };
  answers.agent_accounts_remove = log("removeAccount", ({ harness, accountId, confirmed }) => {
    const runningTabs = state.tabs[harness].filter((tab) => tab.account === accountId);
    if (runningTabs.length && !confirmed) return { removed: false, runningTabs, accounts: accounts(harness) };
    state.accounts[harness] = state.accounts[harness].filter((account) => account.id !== accountId);
    return { removed: true, runningTabs, accounts: accounts(harness) };
  });
})();`;

/** Whether the Agents panel and the toasts fit, with no two buttons on top of each other. */
async function layout(page) {
  return page.evaluate(() => {
    const panel = document.getElementById(document.querySelector('[data-harness-row][aria-expanded="true"]').getAttribute("aria-controls"));
    const main = panel.closest("main") ?? document.body;
    const scroller = [...document.querySelectorAll("*")].find((element) => element.contains(panel) && getComputedStyle(element).overflowY === "auto");
    const bounds = panel.getBoundingClientRect();
    // Scrolled out of the dialog a button is not seen, so nothing in the corner can lie on it.
    const seen = scroller?.getBoundingClientRect();
    const shown = (button, box) => !panel.contains(button) || !seen || (box.top < seen.bottom && box.bottom > seen.top);
    const buttons = [...panel.querySelectorAll("button"), ...document.querySelectorAll('[role="status"][aria-label] button')]
      .filter((button) => shown(button, button.getBoundingClientRect()))
      .map((button) => ({ label: button.getAttribute("aria-label") ?? button.textContent.trim(), box: button.getBoundingClientRect(), lines: Math.round(button.getBoundingClientRect().height / parseFloat(getComputedStyle(button).lineHeight || "16")) }))
      .filter(({ box }) => box.width > 0);
    const overlaps = [];
    for (let a = 0; a < buttons.length; a++)
      for (let b = a + 1; b < buttons.length; b++) {
        const one = buttons[a].box, two = buttons[b].box;
        if (one.left < two.right - 1 && two.left < one.right - 1 && one.top < two.bottom - 1 && two.top < one.bottom - 1) overlaps.push([buttons[a].label, buttons[b].label]);
      }
    const outside = [...panel.querySelectorAll("button, input, dl")].filter((element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && (box.left < bounds.left - 1 || box.right > bounds.right + 1);
    }).map((element) => element.getAttribute("aria-label") ?? element.textContent.trim().slice(0, 30));
    return { noOverflow: main.scrollWidth <= main.clientWidth + 1 && (!scroller || scroller.scrollWidth <= scroller.clientWidth + 1), overlaps, outside, text: panel.textContent };
  });
}

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1440, height: 900 }, { extra: backend, colorScheme: "dark", locale: "en-US" });
  await openSettingsSection(page, "Agents and models", { subTab: "Agents" });
  await page.getByRole("list", { name: "Agents", exact: true }).waitFor();
  await page.locator('[data-harness-row="claude"]').click();
  const shoot = async (name) => {
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${shots}/pro-306-${name}.png` });
  };
  const check = async (name, checks) => {
    const found = await layout(page);
    failed += report(name, { "the panel fits the Settings column": found.noOverflow && found.outside.length === 0, "no two buttons overlap": found.overlaps.length === 0, ...checks(found) }, found);
  };

  // Signed in with the subscription: which login, and where it came from.
  await page.getByRole("region", { name: "Claude Code", exact: true }).getByText("Claude Max · ada@example.com").waitFor();
  await shoot("subscription");
  await check("Claude Code signed in", ({ text }) => ({
    "the sign-in choice names the variable": /Claude subscriptionclaude \/loginAPI keyANTHROPIC_API_KEY/.test(text),
    "the Login row says which login": text.includes("LoginClaude Max · ada@example.com") && text.includes("OrganizationAcme"),
    "the version is up to date": text.includes("Version2.3.41 · up to date"),
  }));

  // 10.19: a key saved, verified, and the running tabs counted.
  await page.getByRole("radio", { name: /API key/ }).click();
  await page.getByLabel("Anthropic API key", { exact: true }).fill("sk-ant-api03-Zq9vLwPq3bXbmTkF0aB7cD2eF4gH6iJ8kL0mN2oP4qR6sT8uV0wX2yZ4-4f2a");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const saved = page.getByRole("status", { name: "API key saved to the Keychain" });
  await saved.waitFor();
  await page.getByText("Using an API key · verified just now").waitFor();
  await shoot("saved");
  await check("API key saved (10.19)", ({ text }) => ({
    "the key is masked, with Saved and Remove": text.includes("sk-ant-api03-••••••••••••••••••••••••4f2a") && text.includes("Saved") && text.includes("Remove"),
    "the Keychain line": text.includes("Kept in the Keychain. TerminalX passes it to Claude Code when a tab starts, in place of ANTHROPIC_API_KEY."),
    "the Login row says API key, the variable and Keychain": text.includes("LoginAPI key · ANTHROPIC_API_KEY · Keychain"),
    "the Organization row stays with a key (PRO-377)": text.includes("OrganizationAcme"),
  }));
  failed += report("saved toast", {
    "says new tabs use it and how many keep their login": /New Claude Code tabs use it\. 2 running tabs keep their current login until you restart them\./.test(await saved.textContent()),
    "offers to restart exactly those": (await saved.getByRole("button", { name: "Restart 2 tabs" }).count()) === 1,
  });

  // 10.20: removed; the subscription login again.
  await saved.getByRole("button", { name: "Dismiss" }).click();
  await page.getByRole("button", { name: "Remove" }).click();
  const confirmRemove = page.getByRole("alertdialog", { name: "Remove Anthropic API key?" });
  await confirmRemove.waitFor();
  await confirmRemove.getByRole("button", { name: "Remove", exact: true }).click();
  await confirmRemove.waitFor({ state: "detached" });
  const removed = page.getByRole("status", { name: "API key removed · Claude Code uses your Claude login again" });
  await removed.waitFor();
  await page.getByRole("radio", { name: /Claude subscription/, checked: true }).waitFor();
  await shoot("removed");
  await check("API key removed (10.20)", ({ text }) => ({
    "signed in with the account": text.includes("Signed in") && text.includes("LoginClaude Max · ada@example.com"),
    "no key field is left": !text.includes("Anthropic API key"),
  }));
  failed += report("removed toast", {
    "says where the key went and which login new tabs use": /Deleted from the Keychain\. New tabs sign in with Claude Max \(ada@example\.com\)\./.test(await removed.textContent()),
    // #1130: the two tabs still on the key are named, with what they cost and what removal leaves undone.
    "says the running tabs keep their login and may still be billed to it, and that the key is not revoked (#1130)": (await removed.textContent()).endsWith("New tabs sign in with Claude Max (ada@example.com). 2 running tabs keep their current login until you restart them. Usage in these tabs may still be billed to their current login. This does not revoke the key with your provider."),
    "has no restart offer (PRO-377)": (await removed.getByRole("button", { name: /Restart/ }).count()) === 0,
  });
  await removed.getByRole("button", { name: "Dismiss" }).click();

  // A key the provider refuses.
  await page.evaluate(() => { window.__AGENT_LOGINS__.verify = { ok: false, reason: "api.anthropic.com refused this key (HTTP 401). Check it was copied whole, or make a new one" }; });
  await page.getByRole("radio", { name: /API key/ }).click();
  await page.getByLabel("Anthropic API key", { exact: true }).fill("sk-ant-api03-not-a-real-key-000000000000000000000000-dead");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText(/not verified: api\.anthropic\.com refused this key/).waitFor();
  await page.getByRole("status", { name: "API key saved to the Keychain" }).getByRole("button", { name: "Dismiss" }).click();
  await shoot("not-verified");
  await check("a key that is not verified", ({ text }) => ({ "says why": text.includes("Using an API key · not verified: api.anthropic.com refused this key (HTTP 401)") }));

  // 10.21: Codex, the login shell's key offered, then imported.
  await page.locator('[data-harness-row="codex"]').click();
  await page.getByText(/Found OPENAI_API_KEY in your login shell/).waitFor();
  await shoot("codex-offer");
  const importedByLooking = await page.evaluate(() => window.__AGENT_LOGINS__.calls.includes("import"));
  await check("Codex with a key in the login shell", ({ text }) => ({
    "the offer names the variable and the file": text.includes("Found OPENAI_API_KEY in your login shell (~/.zshrc)."),
    "ChatGPT, API key and Custom provider are listed": /ChatGPTada@example\.com · Pro/.test(text) && /API keyOPENAI_API_KEY/.test(text) && text.includes("Custom providerAny OpenAI-compatible endpoint, set with OPENAI_BASE_URL"),
    "nothing was imported by looking": !importedByLooking,
  }));
  await page.evaluate(() => { window.__AGENT_LOGINS__.verify = { ok: true }; });
  await page.getByRole("button", { name: "Import to the Keychain" }).click();
  const imported = page.getByRole("status", { name: "Imported OPENAI_API_KEY from your shell environment" });
  await imported.waitFor();
  await page.getByLabel("Verified").waitFor();
  await shoot("codex-imported");
  await check("Codex key imported from the shell (10.21)", ({ text }) => ({
    "the From your shell note names the file": text.includes("From your shellFound in your login shell (~/.zshrc). A copy is now in the Keychain, so it works without that file."),
    "the key is masked with Remove": text.includes("sk-proj-••••••••••••••••••••••••9Qx1") && text.includes("Remove"),
    "the Config row and the Program under it": text.includes("Config~/.codex/config.toml") && text.includes("Program"),
    "no second Keychain note under the imported key (PRO-377)": !text.includes("Kept in the Keychain"),
    "the version names the newer release": text.includes("Version0.166.0 · 0.167.0 available"),
  }));
  failed += report("imported toast", { "says Codex uses it and the user can switch back": /Codex uses it in new tabs\. Switch back to ChatGPT any time\./.test(await imported.textContent()) });
  await imported.getByRole("button", { name: "Dismiss" }).click();

  // Codex's custom provider.
  await page.getByRole("button", { name: /Custom provider/ }).click();
  await page.getByLabel("Base URL").fill("https://llm.example.com/v1");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: /Custom provider\s*https:\/\/llm\.example\.com\/v1/ }).waitFor();
  await shoot("codex-custom-provider");
  await check("Codex custom provider", ({ text }) => ({ "the address is shown": text.includes("https://llm.example.com/v1") && text.includes("Use OpenAI") }));

  // #980, This Mac's login only: the panel as before, with Add account below it.
  await page.locator('[data-harness-row="claude"]').click();
  await page.getByRole("button", { name: "Add account" }).waitFor();
  await check("Claude Code with This Mac's login only (#980)", ({ text }) => ({
    "no account list": !text.includes("Claude Code accounts") && !text.includes("Make default"),
    "Add account is offered": text.includes("Add account"),
  }));
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("region", { name: "Add a Claude Code account" }).waitFor();
  await shoot("accounts-add");
  await check("Add a Claude Code account (#980)", ({ text }) => ({
    "says why a Console sign-in is not offered": text.includes("A Claude Console sign-in without an API key cannot be a second account"),
    "says MCP OAuth sign-ins do not follow": text.includes("not their OAuth sign-ins"),
  }));
  await page.getByRole("region", { name: "Add a Claude Code account" }).getByRole("button", { name: "Cancel", exact: true }).click();

  // Several accounts, one of them with running tabs.
  await page.evaluate(() => {
    const state = window.__AGENT_LOGINS__;
    state.accounts.claude = [
      { id: "1f0c9a7e3b2d4c5a", kind: "subscription", label: "ada@work.example · team", email: "ada@work.example", plan: "team", organization: "Acme Corporation Worldwide", addedAt: "2026-11-15T09:00:00Z" },
      { id: "7a6b5c4d3e2f1a0b", kind: "subscription", label: "A long label someone gave their side project account", email: "ada@side.example", plan: "pro", addedAt: "2026-11-15T09:10:00Z" },
    ];
    state.tabs.claude = [{ sessionId: "s1", tabId: "t1", current: true, account: "1f0c9a7e3b2d4c5a" }, { sessionId: "s2", tabId: "t2", current: true, account: "local" }];
  });
  await page.getByRole("button", { name: "Check again" }).click();
  const list = page.getByRole("list", { name: "Claude Code accounts" });
  const work = list.getByRole("listitem", { name: "ada@work.example · team", exact: true });
  await work.getByText("Subscription · ada@work.example · Team · Acme Corporation Worldwide", { exact: true }).waitFor();
  await work.getByText("Signed in", { exact: true }).waitFor();
  await list.getByText("Sign in required", { exact: true }).waitFor();
  await shoot("accounts-several");
  const againButtons = await list.getByRole("button", { name: /^Sign in again/ }).count();
  // Each row's own words, in order: its name, Default on the one new tabs use, its kind and whose it is, its state.
  const rows = await list.getByRole("listitem").evaluateAll((items) => items.map((item) => {
    const words = [];
    const walk = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (!walk.currentNode.parentElement.closest("button")) words.push(walk.currentNode.textContent.trim());
    return words.filter(Boolean).join(" | ");
  }));
  await check("Claude Code with several accounts (#980)", () => ({
    "each account with its kind, default and state": rows.length === 4
      && rows[0] === "This Mac's login | Subscription · ada@example.com · Max | Signed in"
      && /^API key \| Default \| API key · ANTHROPIC_API_KEY · [^|]+ \| Not verified$/.test(rows[1])
      && rows[2] === "ada@work.example · team | Subscription · ada@work.example · Team · Acme Corporation Worldwide | Signed in"
      && rows[3] === "A long label someone gave their side project account | Subscription · ada@side.example · Pro | Sign in required",
    "all subscription accounts (including local) can sign in again (PRO-610)": againButtons === 3,
  }));
  await list.getByRole("button", { name: "Remove ada@work.example · team" }).click();
  await list.getByRole("group", { name: "Remove ada@work.example · team?" }).waitFor();
  await shoot("accounts-remove");
  const removedEarly = await page.evaluate(() => window.__AGENT_LOGINS__.calls.includes("removeAccount"));
  await check("Remove names the running tabs first (#980)", ({ text }) => ({
    "the tab is counted": text.includes("1 running tab uses it"),
    "nothing removed before confirming": !removedEarly,
  }));
  await list.getByRole("button", { name: "Keep it" }).click();

  // Another agent: install and sign in, as before.
  await page.getByRole("button", { name: "More agents to install", exact: true }).click();
  await page.locator('[data-harness-row="opencode"]').click();
  await page.getByRole("region", { name: "OpenCode setup" }).waitFor();
  await shoot("opencode");
  await check("an agent without a key choice", ({ text }) => ({ "shows its status and setup": text.includes("Not installed") && !text.includes("API key") }));
  await page.close();
  for (const ready of [false, true]) {
    const cloud = await open(browser, server.url, { cloud: true, localProjects: 1 }, { width: 960, height: 600 }, {
      locale: "en-US",
      extra: `(() => {
        const stub = window.__PW_STUB__;
        const status = stub.answers.account_status;
        if (${ready}) status.phase2Readiness = { "org-a": ["cloud.agent-logins.affected-workspaces.v1"] };
        let removed = false;
        const login = { provider: "claude", authKind: "api-key", fingerprint: "sha256:0123456789abcdef",
          version: 1, updatedAt: 1790000000000, state: "connected", sharedUse: "organization" };
        stub.answers.cloud_agent_logins = () => ({ credentials: removed ? [] : [login] });
        stub.answers.cloud_agent_login_remove = () => { removed = true; };
        stub.answers.cloud_agent_login_affected_workspaces = () => new Promise((resolve) => {
          window.__DISCONNECT_PREVIEW__ = () => resolve({ count: 2, hasMore: false, hasHidden: true,
            workspaces: [{ id: "workspace-a", name: "API verification" }, { id: "workspace-b", name: "Deployment tests" }] });
        });
      })();`,
    });
    const { settings: cloudSettings } = await openSettingsSection(cloud, /^All organizations/, { group: "Organizations" });
    await cloudSettings.getByRole("navigation", { name: "Settings sections" }).getByRole("group", { name: "Organizations", exact: true }).getByRole("button", { name: /^D?Demo/ }).click();
    await cloudSettings.getByRole("group", { name: "Demo settings", exact: true }).getByRole("button", { name: "Agent logins", exact: true }).click();
    await cloud.getByTestId("agent-logins").getByRole("button", { name: "Disconnect", exact: true }).click();
    if (!ready) {
      await cloud.getByTestId("agent-login-disconnect").waitFor();
      failed += report("cloud login disconnect held", {
        "the inline legacy confirmation is unchanged": await cloud.getByRole("dialog", { name: "Disconnect API key?" }).count() === 0,
      });
    } else {
      const dialog = cloud.getByRole("dialog", { name: "Disconnect API key?" });
      const confirm = dialog.getByRole("button", { name: "Disconnect key" });
      await dialog.getByRole("status").waitFor();
      const disabledWhileLoading = await confirm.isDisabled();
      await cloud.waitForFunction(() => typeof window.__DISCONNECT_PREVIEW__ === "function");
      await cloud.evaluate(() => window.__DISCONNECT_PREVIEW__());
      await dialog.getByText("Deployment tests").waitFor();
      const bounds = await dialog.boundingBox();
      await cloud.screenshot({ path: `${shots}/pro-309-cloud-login-disconnect.png` });
      failed += report("cloud login disconnect preview", {
        "confirmation waits for the preview": disabledWhileLoading && await confirm.isEnabled(),
        "both visible names and the hidden-workspace warning are shown": await dialog.getByText("API verification").count() === 1
          && await dialog.getByText(/Other running VMs/).count() === 1,
        "the dialog fits 960 × 600": !!bounds && bounds.x >= 0 && bounds.y >= 0
          && bounds.x + bounds.width <= 960 && bounds.y + bounds.height <= 600,
      });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
    }
    await cloud.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
