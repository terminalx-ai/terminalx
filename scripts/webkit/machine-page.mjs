#!/usr/bin/env node
// PRO-350, PRO-351: a machine's page (screen 21.10) in the desktop's WebKit,
// at the screen's width (1440×900) in the dark
// theme.
//
// Two paired machines over the relay:
//   - "dev-server" (headless Linux, 0.2.33, every namespace incl. machine/4
//     and machine/6): Claude Code signed in, Codex installed and not signed
//     in, Gemini CLI not installed and installable; 8 cores, CPU, memory and
//     disk. Projects tx-review-lab (2 sessions) and terminalx-server (none)
//     under /home/paresh/code; machine.browse lists /home/paresh (code) and
//     /home/paresh/code (terminalx Git·main, terminalx-server and
//     tx-review-lab already projects, relay-bench Git·main on GitHub, scratch
//     and notes plain); a clone reports git's progress, then fails with
//     access-denied.
//   - "old-box" (0.2.29, no machine/4 or machine/6): runtime.agents without
//     sign-in states or missing agents, lifecycle.resources without cpu.
// Shown in turn, each captured:
//   - dev-server's page: header with fingerprint and Rename, Agents, Resources
//     and Remove this machine (machine-page).
//   - Its own updates: asked about once (keep-up-asked), then the switch and
//     the work an update waits for (keep-up-waits).
//   - Sign in to Codex: machine.agentSetup names only the agent and the step,
//     and its terminal shows under Codex's row (setup-running).
//   - The sign-in exits 74: "Sign-in did not finish", output kept (setup-failed).
//   - Install Gemini CLI, refused as setup_busy from the machine's own window:
//     the refusal's message (setup-busy).
//   - old-box's page: agents with no state, no Install or Sign in, no CPU bar
//     (machine-page-older).
//   - Projects on dev-server's page: rows with their folders and session
//     counts, Add a project (projects).
//   - Add a project, into /home/paresh/code, relay-bench chosen (add-folder).
//   - Clone from GitHub with a repository typed (add-clone), cloning
//     (cloning), and its access-denied failure in the dialog (clone-failed).
//   - Remove project on tx-review-lab, which has sessions: the confirmation
//     (remove-project-confirm).
//   - Remove: the confirmation (remove-confirm).
// In each: no text is under 12 px and nothing scrolls sideways.
//
// Pictures go to MACHINES_SHOTS, by default
// scripts/webkit/output/machine-page; that default folder ignores itself.
//
//   pnpm build && npx playwright install webkit && node scripts/webkit/machine-page.mjs
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, open, openSettingsSection, report, serve, sidebar } from "./harness.mjs";

const output = fileURLToPath(new URL("./output/", import.meta.url));
const shots = process.env.MACHINES_SHOTS ?? join(output, "machine-page");
await mkdir(shots, { recursive: true });
if (!process.env.MACHINES_SHOTS) await writeFile(join(output, ".gitignore"), "*\n");

const ALL = ["pty/1", "pty/2", "fs/1", "git/1", "session/1", "session/2", "session/3", "session-status/1", "session-repository/1", "lifecycle/1", "agents/1", "agent-pty/1",
  "composer/1", "composer/2", "composer/3", "composer/4", "ports/1", "cleanup/1", "workspace/1", "workspace/2", "pipeline/1", "pipeline/2", "agent-commands/1",
  "machine/1", "machine/2", "machine/3", "machine/4", "machine/6", "machine/7", "machine/8", "machine/9", "machine/10", "machine/11"];
const OLDER = ALL.filter((capability) => capability !== "machine/4" && capability !== "machine/6" && capability !== "machine/7" && capability !== "machine/8" && capability !== "machine/9" && capability !== "machine/10" && capability !== "machine/11");

// Runs in the page, after the stub.
const fixture = `(() => {
  const answers = window.__PW_STUB__.answers;
  const emit = window.__PW_STUB__.emit;
  answers.experimental_settings = { nativeCodex: false, showSessionCost: false, orchestratorRuns: false, localVmTasks: false };
  answers["plugin:app|version"] = "0.2.33";
  const machine = (patch) => ({ os: { family: "linux", version: "24.04" }, publicKeyB64: "a2V5", directEndpoints: [], route: "relayAndNearby", hasWindow: false,
    pairedAt: Date.parse("2026-11-12T09:00:00Z"), lastSeenAt: Date.now(), lastRoute: null, relay: null, ...patch });
  answers.machines_list = [
    machine({ machineId: "PB4eLHf3wXc1qD9z", name: "dev-server", version: "0.2.33" }),
    machine({ machineId: "Zk2mN8sQ4rT6vW1y", name: "old-box", version: "0.2.29" }),
  ];
  const ids = { dev: "PB4eLHf3wXc1qD9z", old: "Zk2mN8sQ4rT6vW1y" };
  const connected = { state: "relay", route: { kind: "relay", endpoint: null }, since: Date.now(), rttMs: 41 };
  answers.machines_connections = () => Object.values(ids).map((machineId) => ({ machineId, state: connected }));
  const caps = { [ids.dev]: ${JSON.stringify(ALL)}, [ids.old]: ${JSON.stringify(OLDER)} };
  const versions = { [ids.dev]: "0.2.33", [ids.old]: "0.2.29" };
  answers.machine_remote_attach = ({ machineId }) => {
    setTimeout(() => emit("cloud_remote_event", { kind: "state", connectionId: "conn-" + machineId,
      state: { state: "connected", runtimeGeneration: 1, runtimeEpoch: "e1", runtimeVersion: versions[machineId], authority: "manage", link: 1, capabilities: caps[machineId] } }), 0);
    return "conn-" + machineId;
  };
  const GB = 1e9;
  const agents = {
    ["conn-" + ids.dev]: {
      agents: [
        { id: "claude", name: "Claude Code", caps: {}, models: [], modes: [], defaultMode: "", version: "2.4.1", signIn: "signedIn", signInCheckedAt: Date.now() },
        { id: "codex", name: "Codex", caps: {}, models: [], modes: [], defaultMode: "", version: "0.62.0", signIn: "signedOut", signInCheckedAt: Date.now() },
      ],
      missing: [{ id: "gemini", name: "Gemini CLI", installable: true }],
    },
    ["conn-" + ids.old]: { agents: [
      { id: "claude", name: "Claude Code", caps: {}, models: [], modes: [], defaultMode: "" },
      { id: "codex", name: "Codex", caps: {}, models: [], modes: [], defaultMode: "" },
    ] },
  };
  let usage = 0.31;
  const resources = (connectionId) => ({
    v: 1, observedAt: Date.now(),
    memory: { totalBytes: 16 * GB, availableBytes: 6.8 * GB },
    storage: { totalBytes: 500 * GB, availableBytes: 212 * GB, totalInodes: 0, availableInodes: 0 },
    ...(connectionId === "conn-" + ids.dev ? { cpu: { cores: 8, usage: (usage = Math.min(0.9, usage + 0.07)) } } : {}),
  });
  const status = { method: "installer", current: "0.2.33", available: null, checkedAt: Date.now(), blockers: [], otherComputers: [], kept: ["0.2.33"], progress: { phase: "idle" } };
  let upkeep = { auto: "neverAsked" };
  window.__PW_RESOURCE_READS__ = [];
  window.__PW_SETUP_SENT__ = [];
  window.__PW_SETUP_BUSY__ = false;
  const reply = (connectionId, id, result) => setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId, message: { id, ok: true, result } }), 0);
  const refuse = (connectionId, id, code, message, data) => setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId, message: { id, ok: false, error: { code, message, ...(data ? { data } : {}) } } }), 0);
  const notify = (connectionId, event, params) => setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId, message: { event, params } }), 0);
  const b64 = (text) => btoa(unescape(encodeURIComponent(text)));
  // dev-server's projects, sessions and folders (PRO-351).
  const HOME = "/home/paresh";
  const CODE = HOME + "/code";
  const project = (projectId, name) => ({ projectId, name, path: CODE + "/" + name, kind: "git", defaultBranch: "main", archived: false });
  let projects = [project("dHhyZXZpZXdsYWIw", "tx-review-lab"), project("dGVybWluYWx4c2Vy", "terminalx-server")];
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const session = (id, title, minutes) => ({ id, projectId: "dHhyZXZpZXdsYWIw", projectPath: CODE + "/tx-review-lab", cwd: CODE + "/tx-review-lab", worktreeName: null, branch: "main",
    title, created: minutesAgo(minutes + 30), modified: minutesAgo(minutes), lastMessageAt: minutesAgo(minutes), hasMessages: true, archived: false, pinned: false, tabs: [], activeTab: null });
  const devSessions = [session("s-review-1", "Review the relay retry PR", 4), session("s-review-2", "Bisect the flaky relay e2e", 42)];
  const folder = (parent, name, git, projectId) => ({ name, path: parent + "/" + name, git: git ?? null, projectId: projectId ?? null });
  const main = (github) => ({ branch: "main", github });
  const listings = {
    [HOME]: { home: HOME, path: HOME, parent: null, truncated: false, entries: [folder(HOME, "code")] },
    [CODE]: { home: HOME, path: CODE, parent: HOME, truncated: false, entries: [
      folder(CODE, "terminalx", main(true)),
      folder(CODE, "terminalx-server", main(true), "dGVybWluYWx4c2Vy"),
      folder(CODE, "tx-review-lab", main(true), "dHhyZXZpZXdsYWIw"),
      folder(CODE, "relay-bench", main(true)),
      folder(CODE, "scratch"),
      folder(CODE, "notes"),
    ] },
  };
  window.__PW_PROJECT_CALLS__ = [];
  let clonePolls = 0;
  const trimEnd = (text, tail) => (text.endsWith(tail) ? text.slice(0, -tail.length) : text);
  const cloneOf = (params, patch) => ({ cloneId: "clone-1", repository: params.repository, path: trimEnd(params.parent, "/") + "/" + trimEnd(params.repository.split("/").pop(), ".git"),
    state: "cloning", stage: null, percent: null, project: null, error: null, ...patch });
  let cloneParams = null;
  const empty = { "pty.list": { epoch: "e1", terminals: [] }, "git.repositories": { repositories: [] }, "fs.list": { path: "", entries: [] },
    "session.list": { sessions: [] }, "ports.list": { ports: [] }, "machine.projects": { projects: [] }, "machine.agentSetupRunning": { run: null } };
  let subscriptions = 0;
  window.__PW_SETUP_EXIT__ = (code) => {
    const sub = window.__PW_SETUP_SUB__;
    if (!sub) return;
    notify(sub.connectionId, "pty.output", { subscriptionId: sub.id, data: b64("\\r\\nError: the device code expired before it was used.\\r\\n"), offset: sub.offset });
    notify(sub.connectionId, "pty.exit", { subscriptionId: sub.id, code });
  };
  // Pairing a phone (machine/11): the app's own calls, never the window's connection.
  window.__PW_PHONE__ = { scanned: false, answer: null };
  answers.machine_phone_code = () => ({ codeId: "code-1", link: "terminalx://pair?code=" + "A7f3".repeat(90), expiresAt: Date.now() + 300_000 });
  answers.machine_phone_status = () => (window.__PW_PHONE__.scanned ? { state: "asking", requestId: "ask-1", fingerprint: "7F3A\u00b791C2\u00b74E08\u00b7B6D1", expiresAt: Date.now() + 120_000 } : { state: "waiting", expiresAt: Date.now() + 300_000 });
  answers.machine_phone_decide = () => new Promise((resolve) => { window.__PW_PHONE__.answer = resolve; });
  answers.machine_phone_end = null;
  answers.machine_phones = { phones: [
    { id: "p1", label: "Paresh\u2019s iPhone", from: "you" }, { id: "p2", label: "Pixel 9", from: "you" }, { id: "p3", label: "Old iPhone", from: "unknown" },
  ] };
  let hosting = { choice: "relay", chosen: true, addresses: [], allowPublic: false, askPublic: false, refusedPublicAt: null };
  answers.cloud_remote_send = ({ connectionId, frame }) => {
    const { method, id, params } = frame;
    if (method === "runtime.agents") reply(connectionId, id, agents[connectionId]);
    else if (method === "lifecycle.resources") {
      // When dev-server was asked, by the page's own clock: the check below reads the time between two askings here.
      if (connectionId === "conn-" + ids.dev) window.__PW_RESOURCE_READS__.push(performance.now());
      reply(connectionId, id, resources(connectionId));
    }
    // PRO-487: dev-server says where it listens and who it runs as; old-box (an older runtime) says neither.
    else if (method === "machine.describe") reply(connectionId, id, connectionId === "conn-" + ids.dev ? { machineId: ids.dev, name: "dev-server", listen: hosting, runsAs: { user: "paresh", root: false, passwordlessSudo: false } } : { name: "old-box" });
    else if (method === "machine.setListen") {
      hosting = { ...hosting, choice: params.listen, chosen: true, allowPublic: params.allowPublic === true, askPublic: false, addresses: params.listen === "relay" ? [] : params.listen === "all" ? ["0.0.0.0:6768"] : ["192.168.1.20:6768"] };
      reply(connectionId, id, { listen: hosting });
    }
    // Only dev-server tells whether it keeps itself up to date; old-box is from before that.
    else if (method === "machine.updateStatus") reply(connectionId, id, connectionId === "conn-" + ids.dev ? { ...status, ...upkeep } : status);
    else if (method === "machine.setKeepUpToDate") {
      upkeep = { auto: params.on ? "on" : "off", available: { version: "0.2.34" }, waits: params.on ? "work" : "off",
        blockers: [{ id: "pty-7", kind: "terminal", title: "npm run dev in tx-review-lab" }], atWork: [{ id: "a1", kind: "agent", title: "Claude Code in tx-review-lab" }, { id: "pty-7", kind: "terminal", title: "npm run dev in tx-review-lab" }] };
      reply(connectionId, id, { ...status, ...upkeep });
    }
    else if (method === "machine.projects") reply(connectionId, id, { projects: connectionId === "conn-" + ids.dev ? projects : [] });
    else if (method === "session.list") reply(connectionId, id, { sessions: connectionId === "conn-" + ids.dev ? devSessions : [] });
    else if (method === "machine.browse") {
      window.__PW_PROJECT_CALLS__.push({ method, params });
      const listing = listings[params?.path ?? HOME];
      if (listing) reply(connectionId, id, listing);
      else refuse(connectionId, id, "not_found", "No such folder on dev-server");
    } else if (method === "machine.addProject") {
      window.__PW_PROJECT_CALLS__.push({ method, params });
      const name = params.path.split("/").pop();
      const added = { projectId: btoa(name).replace(/=+$/, "").padEnd(16, "A").slice(0, 16), name, path: params.path, kind: "git", defaultBranch: "main", archived: false };
      projects = [...projects, added];
      reply(connectionId, id, { project: added });
      notify(connectionId, "machine.changed", { projects });
    } else if (method === "machine.removeProject") {
      window.__PW_PROJECT_CALLS__.push({ method, params });
      projects = projects.filter((p) => p.projectId !== params.projectId);
      reply(connectionId, id, { removed: true });
      notify(connectionId, "machine.changed", { projects });
    } else if (method === "machine.cloneProject") {
      window.__PW_PROJECT_CALLS__.push({ method, params });
      cloneParams = params;
      clonePolls = 0;
      reply(connectionId, id, { clone: cloneOf(params, {}) });
    } else if (method === "machine.cloneStatus") {
      clonePolls++;
      // Two seconds of git's progress, then the machine's sign-in is refused.
      reply(connectionId, id, { clone: clonePolls <= 2
        ? cloneOf(cloneParams, { stage: "Receiving objects", percent: 18 * clonePolls + 19 })
        : cloneOf(cloneParams, { state: "failed", stage: null, percent: null,
            error: { code: "access-denied", message: "dev-server could not read procyon/relay-private: its Git sign-in has no access to that repository. Sign in to GitHub there with an account that can read it, then try again." } }) });
    } else if (method === "machine.cloneCancel") reply(connectionId, id, { clone: cloneOf(cloneParams, { state: "canceled" }) });
    else if (method === "machine.agentSetup") {
      window.__PW_SETUP_SENT__.push(params);
      if (window.__PW_SETUP_BUSY__) refuse(connectionId, id, "setup_busy", "Gemini CLI is being installed from dev-server's own window. Try again when it finishes.");
      else reply(connectionId, id, { ptyId: "setup-1", number: 0, epoch: "e1", pid: 4242, cwd: "/home/paresh", cols: params.cols, rows: params.rows, createdAt: Date.now(),
        offset: 0, exited: false, exitCode: null, control: "you", setup: { harness: params.harness, step: params.step } });
    } else if (method === "pty.attach") {
      const text = "$ codex login --device-auth\\r\\n\\r\\nWelcome to Codex.\\r\\nOpen this link on any device and sign in:\\r\\n  https://auth.openai.com/codex/device\\r\\n\\r\\nThen enter this one-time code:  ABCD-1234\\r\\n\\r\\nWaiting for sign-in…";
      const sub = { id: "sub-" + ++subscriptions, connectionId, offset: text.length };
      window.__PW_SETUP_SUB__ = sub;
      reply(connectionId, id, { subscriptionId: sub.id, ptyId: params.ptyId, epoch: "e1", data: b64(text), offset: 0, end: text.length, control: "you", cols: 100, rows: 14, exited: false });
    } else if (method in empty) reply(connectionId, id, empty[method]);
    else reply(connectionId, id, {});
    return true;
  };
  answers.machines_remove = true;
  answers.machines_reconnect = null;
  answers.cloud_remote_detach = null;
})();`;

/** Text under 12 px, and whether `root` scrolls sideways. */
const measure = (page, selector) =>
  page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (!root) return null;
    const small = [...root.querySelectorAll("*")]
      .filter((node) => node.getClientRects().length && [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim()))
      .filter((node) => !node.closest(".sr-only") && !node.closest(".xterm") && parseFloat(getComputedStyle(node).fontSize) < 12)
      .map((node) => node.textContent.trim());
    return { text: root.textContent, small, sideways: root.scrollWidth > root.clientWidth + 1 };
  }, selector);

const server = await serve();
const browser = await launch();
let failed = 0;
const viewport = { width: 1440, height: 900 };
const shot = (page, id) => page.screenshot({ path: join(shots, `${id}-design-dark.png`) });

async function openPage(page, name) {
  const { settings: main } = await openSettingsSection(page, "Updates and devices", { subTab: "Machines and SSH" });
  await main.getByTestId("machines-settings").waitFor();
  const card = main.locator('[data-testid="paired-machine"]', { hasText: name });
  await card.hover();
  await card.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: /Version and updates/ }).click();
  await main.getByTestId("machine-page").waitFor();
  return main;
}

const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, viewport, { extra: fixture, colorScheme: "dark" });
await sidebar(page);

// 21.10: dev-server's page.
let main = await openPage(page, "dev-server");
const row = (id) => main.locator(`[data-testid="machine-agent"][data-agent="${id}"]`);
await row("gemini").waitFor();
await main.getByTestId("machine-resources-summary").waitFor();
await page.waitForTimeout(300);
let m = await measure(page, '[data-testid="machine-page"]');
failed += report("dev-server's page", {
  "the meta line names its fingerprint": /fingerprint [0-9A-F]{4}·[0-9A-F]{4}/.test(await main.getByTestId("machine-page-meta").textContent()),
  "it has Rename": (await main.getByRole("button", { name: "Rename" }).count()) === 1,
  "Claude Code is signed in": (await row("claude").textContent()).includes("2.4.1 · sessions here use this server’s sign-in") && (await row("claude").textContent()).includes("Signed in"),
  "Codex offers Sign in": (await row("codex").textContent()).includes("Installed · not signed in") && (await row("codex").getByRole("button", { name: /Sign in/ }).count()) === 1,
  "Gemini CLI offers Install": (await row("gemini").textContent()).includes("Not installed") && (await row("gemini").getByRole("button", { name: /Install/ }).count()) === 1,
  "Resources says 8 cores": (await main.getByTestId("machine-resources-summary").textContent()).startsWith("8 cores · updated"),
  "Resources shows CPU, Memory and Disk": (await main.getByTestId("machine-resource").count()) === 3,
  "memory reads used of total": m.text.includes("9.2 of 16 GB"),
  "disk reads free": m.text.includes("212 GB free"),
  "it has Remove this machine": m.text.includes("Remove this machine"),
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, m.small);
await shot(page, "machine-page");

// Its own updates (#2149): asked about once, then the switch, and what an update waits for.
const upkeep = main.getByTestId("machine-keep-up-to-date");
await upkeep.scrollIntoViewIfNeeded();
await shot(page, "keep-up-asked");
const asked = { ...(await measure(page, '[data-testid="machine-keep-up-to-date"]')), switches: await upkeep.getByRole("switch").count() };
await upkeep.getByRole("button", { name: "Keep it up to date" }).click();
const keeps = upkeep.getByRole("switch", { name: "Let dev-server keep itself up to date" });
await keeps.waitFor();
await upkeep.scrollIntoViewIfNeeded();
await shot(page, "keep-up-waits");
const waits = await measure(page, '[data-testid="machine-keep-up-to-date"]');
failed += report("dev-server's own updates", {
  "it is asked before anything is switched on": asked.text.includes("Should dev-server keep itself up to date?") && asked.switches === 0,
  "the answer turns the switch on, and the question is gone": (await keeps.getAttribute("aria-checked")) === "true" && !waits.text.includes("Should dev-server"),
  "it says what is ready and what it waits for": waits.text.includes("TerminalX 0.2.34 is ready.") && (await upkeep.getByRole("listitem").count()) === 2,
  "updating it now is offered once on the page, here or in the banner": (await main.getByTestId("machine-update-button").count()) === 1,
  "no text is under 12 px": asked.small.length === 0 && waits.small.length === 0,
  "nothing scrolls sideways": !asked.sideways && !waits.sideways,
}, [...asked.small, ...waits.small]);

// Resources are asked again while the page is open.
// The next reading is waited for itself, however long this host takes to show it; "within 5 s" is then judged on the
// page's own clock, from one asking to the next, with the half second the fixed 5.5 s wait allowed. So neither this
// script's pace nor the time the page takes to draw is in the measure.
const first = main.getByTestId("machine-resource").first();
const before = await first.textContent();
const shown = await page.waitForFunction((text) => document.querySelector('[data-testid="machine-page"] [data-testid="machine-resource"]')?.textContent !== text, before, { timeout: 30_000 }).then(() => true, () => false);
const reads = await page.evaluate(() => window.__PW_RESOURCE_READS__);
const gaps = reads.slice(1).map((at, index) => Math.round(at - reads[index]));
failed += report("dev-server's resources", {
  "a new CPU reading is shown": shown && (await first.textContent()) !== before,
  "CPU is read again within 5 s": gaps.length > 0 && gaps.every((gap) => gap <= 5_500),
}, { gaps });

// Sign in to Codex: a terminal on the machine under its row.
await row("codex").getByRole("button", { name: /Sign in/ }).click();
await row("codex").getByTestId("machine-agent-setup-terminal").waitFor();
await page.waitForTimeout(500);
const sent = await page.evaluate(() => window.__PW_SETUP_SENT__[0]);
m = await measure(page, '[data-testid="machine-page"]');
failed += report("Sign in to Codex", {
  "only the agent and the step are sent": JSON.stringify(Object.keys(sent).sort()) === JSON.stringify(["cols", "harness", "rows", "step"]) && sent.harness === "codex" && sent.step === "login",
  "it says it is signing in": (await row("codex").getByTestId("machine-agent-setup").getAttribute("data-phase")) === "running",
  // xterm draws to a canvas, so its text is not in the DOM: the run's terminal is attached and drawn (the shot shows its output).
  "its terminal is attached and drawn": !!(await page.evaluate(() => window.__PW_SETUP_SUB__)) && (await row("codex").getByTestId("machine-agent-setup-terminal").locator(".xterm-screen").isVisible()),
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, { sent, small: m.small });
await shot(page, "setup-running");

// It exits 74: the sign-in did not finish.
await page.evaluate(() => window.__PW_SETUP_EXIT__(74));
await row("codex").getByRole("alert").waitFor();
await page.waitForTimeout(300);
failed += report("the sign-in fails", {
  "it says the sign-in did not finish": (await row("codex").getByRole("alert").textContent()).includes("Sign-in did not finish."),
  "its output stays": (await row("codex").getByTestId("machine-agent-setup-terminal").count()) === 1,
});
await shot(page, "setup-failed");

// Install, refused: the machine's own window runs it.
await page.evaluate(() => (window.__PW_SETUP_BUSY__ = true));
await row("gemini").getByRole("button", { name: /Install/ }).click();
await row("gemini").getByRole("alert").waitFor();
failed += report("Install while the machine's own window installs", {
  "it shows the refusal's message": (await row("gemini").getByRole("alert").textContent()).includes("being installed from dev-server's own window"),
});
await shot(page, "setup-busy");

// PRO-351: dev-server's projects (21.10).
const projectsSection = main.getByTestId("machine-projects-section");
const projectRow = (name) => projectsSection.locator('[data-testid="machine-page-project"]', { hasText: name });
await projectRow("terminalx-server").waitFor();
await page.waitForTimeout(300);
m = await measure(page, '[data-testid="machine-page"]');
failed += report("dev-server's projects", {
  "tx-review-lab has 2 sessions": (await projectRow("tx-review-lab").getByTestId("machine-project-sessions").textContent()) === "2 sessions",
  "terminalx-server has none": (await projectRow("terminalx-server").getByTestId("machine-project-sessions").textContent()) === "No sessions",
  "paths show in mono": (await projectRow("tx-review-lab").getByTestId("machine-project-path").evaluate((el) => getComputedStyle(el).fontFamily)).toLowerCase().includes("mono"),
  "it offers Add a project": (await projectsSection.getByRole("button", { name: "Add a project" }).count()) === 1,
  "each project has a menu": (await projectsSection.getByRole("button", { name: /^More for / }).count()) === 2,
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, m.small);
await projectsSection.scrollIntoViewIfNeeded();
await shot(page, "projects");

// Add a project (21.11): into /home/paresh/code, relay-bench chosen.
await projectsSection.getByRole("button", { name: "Add a project" }).click();
const dialog = page.getByTestId("add-machine-project");
const folderRow = (name) => dialog.locator(`[data-testid="machine-folder"][data-path$="/${name}"]`);
await folderRow("code").dblclick();
await folderRow("relay-bench").waitFor();
await folderRow("relay-bench").click();
await page.waitForTimeout(300);
m = await measure(page, '[data-testid="add-machine-project"]');
const labels = await dialog.getByTestId("machine-folder-label").allTextContents();
failed += report("Add a project, folder on dev-server", {
  "it names the machine and the server": m.text.includes("Add a project on dev-server") && m.text.includes("New sessions make their worktrees next to it, on the server."),
  "it lists /home/paresh/code": (await dialog.getByTestId("machine-folder-path").textContent()).includes("/home/paresh/code"),
  "the labels read as 21.11": JSON.stringify(labels) === JSON.stringify(["Git · main", "Already a project", "Already a project", "Git · main", "Not a Git repository", "Not a Git repository"]),
  "projects cannot be chosen": (await folderRow("tx-review-lab").getAttribute("aria-disabled")) === "true",
  "relay-bench is chosen": (await folderRow("relay-bench").getAttribute("aria-selected")) === "true",
  "the footer names it": (await dialog.getByTestId("add-machine-project-choice").textContent()) === "/home/paresh/code/relay-benchGit repository · main · origin on GitHub",
  "Add project is offered": await dialog.getByRole("button", { name: "Add project" }).isEnabled(),
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, { labels, small: m.small });
await shot(page, "add-folder");

// Clone from GitHub: a repository typed, its destination the folder listed.
await dialog.getByRole("tab", { name: "Clone from GitHub" }).click();
await dialog.getByLabel("Repository").fill("procyon/relay-private");
await page.waitForTimeout(300);
m = await measure(page, '[data-testid="add-machine-project"]');
failed += report("Clone from GitHub", {
  "the footer names where it lands": (await dialog.getByTestId("add-machine-project-choice").textContent()).startsWith("/home/paresh/code/relay-private"),
  "Clone is offered": await dialog.getByRole("button", { name: "Clone" }).isEnabled(),
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, m.small);
await shot(page, "add-clone");

await dialog.getByRole("button", { name: "Clone" }).click();
await dialog.getByTestId("machine-clone-progress").getByText(/Receiving objects/).waitFor();
await page.waitForTimeout(200);
failed += report("Cloning", {
  "only the repository and the folder are sent": await page.evaluate(() => {
    const call = window.__PW_PROJECT_CALLS__.find((entry) => entry.method === "machine.cloneProject");
    return !!call && JSON.stringify(Object.keys(call.params).sort()) === JSON.stringify(["parent", "repository"]) && call.params.parent === "/home/paresh/code";
  }),
  "it shows git's stage and percent": /Receiving objects · \d+%/.test(await dialog.getByTestId("machine-clone-progress").textContent()),
});
await shot(page, "cloning");

await dialog.getByTestId("machine-clone-error").waitFor({ timeout: 10_000 });
await page.waitForTimeout(200);
m = await measure(page, '[data-testid="add-machine-project"]');
failed += report("The clone fails", {
  "it shows the machine's message": (await dialog.getByTestId("machine-clone-error").textContent()).includes("its Git sign-in has no access to that repository"),
  "the repository stays typed": (await dialog.getByLabel("Repository").inputValue()) === "procyon/relay-private",
  "no text is under 12 px": m.small.length === 0,
  "nothing scrolls sideways": !m.sideways,
}, m.small);
await shot(page, "clone-failed");
await dialog.getByRole("button", { name: "Close" }).click();
await dialog.waitFor({ state: "detached" });

// Remove project on tx-review-lab, which has sessions: asked first.
await projectRow("tx-review-lab").getByRole("button", { name: "More for tx-review-lab on dev-server" }).click();
await page.getByRole("menuitem", { name: /Remove project/ }).click();
const confirm = page.getByTestId("remove-machine-project");
await confirm.waitFor();
await page.waitForTimeout(200);
m = await measure(page, '[data-testid="remove-machine-project"]');
failed += report("Remove project with sessions", {
  "it asks first": m.text.includes("Remove tx-review-lab from dev-server?") && (await page.evaluate(() => !window.__PW_PROJECT_CALLS__.some((entry) => entry.method === "machine.removeProject"))),
  "it says nothing is deleted": m.text.includes("Nothing is deleted"),
  "no text is under 12 px": m.small.length === 0,
}, m.small);
await shot(page, "remove-project-confirm");
await confirm.getByRole("button", { name: "Cancel" }).click();
await confirm.waitFor({ state: "detached" });

// A phone (machine/11): the QR, then the app's own question about the fingerprint.
const phones = main.getByTestId("machine-phone-access");
await phones.scrollIntoViewIfNeeded();
await shot(page, "phone-section");
await phones.getByRole("button", { name: "Pair a phone with dev-server" }).click();
const pairing = page.getByTestId("ssh-pair-phone-modal");
await pairing.getByRole("img", { name: "Phone pairing QR code for dev-server" }).waitFor();
await shot(page, "phone-qr");
m = await measure(page, '[data-testid="ssh-pair-phone-modal"]');
const qrSmall = m.small;
await page.evaluate(() => { window.__PW_PHONE__.scanned = true; });
await pairing.getByTestId("machine-phone-asked").waitFor();
await shot(page, "phone-asked");
m = await measure(page, '[data-testid="ssh-pair-phone-modal"]');
const allows = await pairing.getByRole("button", { name: "Allow" }).count();
await page.evaluate(() => window.__PW_PHONE__.answer(true));
await pairing.getByTestId("ssh-phone-pair-approved").waitFor();
await shot(page, "phone-paired");
failed += report("Pairing a phone", {
  "it shows the phone's fingerprint": m.text.includes("7F3A·91C2") && m.text.includes("4E08·B6D1"),
  "the page has no Allow of its own": allows === 0,
  "no text is under 12 px": m.small.length === 0 && qrSmall.length === 0,
}, [...m.small, ...qrSmall]);
await pairing.getByRole("button", { name: "Done" }).click();
await pairing.waitFor({ state: "detached" });

// Remove: asked first.
await main.getByTestId("machine-remove").getByRole("button", { name: "Remove" }).click();
await page.getByTestId("remove-machine-phones").waitFor();
await page.waitForTimeout(200);
await shot(page, "remove-confirm");
m = await measure(page, '[data-testid="remove-machine"]');
failed += report("Removing a server with phones", {
  "it names the phones let in from here": m.text.includes("Pixel 9"),
  "they stay unless asked for": !(await page.getByTestId("remove-machine").getByRole("checkbox").isChecked()),
  "one of unknown origin is named and stays": m.text.includes("Not known where it was let in from: Old iPhone"),
  "no text is under 12 px": m.small.length === 0,
}, m.small);
await page.getByTestId("remove-machine").getByRole("button", { name: "Cancel" }).click();
await page.close();

// An older runtime: agents without a state, nothing offered, no CPU.
{
  const older = await open(browser, server.url, { cloud: false, localProjects: 1 }, viewport, { extra: fixture, colorScheme: "dark" });
  await sidebar(older);
  main = await openPage(older, "old-box");
  const rows = main.getByTestId("machine-agent");
  await rows.nth(1).waitFor();
  await main.getByTestId("machine-resources-summary").waitFor();
  await older.waitForTimeout(300);
  m = await measure(older, '[data-testid="machine-page"]');
  failed += report("old-box's page", {
    "its agents show without a state": (await rows.nth(0).getByTestId("machine-agent-line").textContent()) === "Installed",
    "nothing offers Install or Sign in": (await main.getByTestId("machine-agents").getByRole("button").count()) === 0,
    "no error is shown for the agents": (await main.getByTestId("machine-agents").getByRole("alert").count()) === 0,
    "no CPU bar": (await main.locator('[data-testid="machine-resource"][data-resource="cpu"]').count()) === 0,
    "no Add a project without machine/6": (await main.getByTestId("machine-projects-section").getByRole("button").count()) === 0,
    "no text is under 12 px": m.small.length === 0,
    "nothing scrolls sideways": !m.sideways,
  }, m.small);
  await older.screenshot({ path: join(shots, "machine-page-older-design-dark.png") });
  await older.close();
}

await browser.close();
server.close();
console.log(`screenshots: ${shots}`);
process.exit(failed ? 1 : 0);
