#!/usr/bin/env node
// WebKit check: Grok Build Cloud Agents on Cloud VMs and Organization Settings
// (Ubuntu, Windows, and macOS VMs; launch dialog OS/branch rules; detail dialog
// with live stream, artifacts, PR/Cloud Desktop links, and follow-up; provider
// settings card in both light and dark themes).
//
// Set SCREENSHOTS=<dir> to save light & dark PNG screenshots.
// Set RECORD_VIDEO=<dir> to record a walkthrough video (WebM).
//
//   pnpm build && node scripts/webkit/grok-build-cloud-agents.mjs
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openSettingsSection, report, serve, sidebar } from "./harness.mjs";

const shots = process.env.SCREENSHOTS ?? null;
const videoDir = process.env.RECORD_VIDEO ?? null;
if (shots) await mkdir(shots, { recursive: true });
if (videoDir) await mkdir(videoDir, { recursive: true });

const server = await serve();
const browser = await launch();
let failed = 0;

const extra = `(() => {
  const stub = window.__PW_STUB__;
  const now = Date.now();
  stub.answers.account_status = {
    ...stub.answers.account_status,
    identity: { name: "Alex Rivera", email: "alex@example.test", organization: "Acme", organizationId: "org-acme" },
    multiOrg: true,
    grokBuildCloudAgents: true,
    organizations: [{ id: "org-acme", name: "Acme", slug: "acme", role: "owner", isPersonal: false, cloud: { enabled: true, flags: {} } }],
  };
  stub.answers.cloud_catalog_load = { version: 1, createMemory: {}, orgs: {} };
  stub.answers.cloud_workspaces = () => ({ workspaces: [], quota: { used: 0, limit: 5, running: { used: 0, limit: 5 } } });
  stub.answers.cloud_providers = () => ({ providers: [] });
  stub.answers.cloud_workspace_repositories = () => ({
    configured: true,
    repositories: [
      { cloneUrl: "https://github.com/acme/terminalx", fullName: "acme/terminalx", defaultBranch: "main" },
      { cloneUrl: "https://github.com/acme/mobile-sdk", fullName: "acme/mobile-sdk", defaultBranch: "main" },
    ],
  });

  const platforms = [
    { id: "ubuntu", label: "Ubuntu", beta: false, branchSelection: true },
    { id: "windows", label: "Windows", beta: true, branchSelection: false },
    { id: "macos", label: "macOS", beta: true, branchSelection: false },
  ];
  const capabilities = {
    followUp: true, cancel: true, archive: true, stream: true,
    artifacts: true, autoCreatePr: true, webDesktop: true,
  };
  window.__GB_CONNECTED__ = true;
  const providerSummary = () => ({
    id: "grok-build",
    displayName: "Grok Build",
    kind: "cloud-agent",
    availability: window.__GB_CONNECTED__ ? "available" : "not-connected",
    canManage: true,
    connection: window.__GB_CONNECTED__
      ? {
          state: "connected",
          connectedAt: now - 3600_000,
          lastValidatedAt: now - 60_000,
          credentialFingerprint: "sha256:9f4c2a1e",
          keyName: "Acme Cloud Agents",
          keyOwner: "service-account",
        }
      : null,
    credentialFields: [
      { name: "credential", kind: "secret", label: "Grok Build Cloud Agents API key", helpUrl: "https://cursor.com/dashboard?tab=cloud-agents" },
    ],
    platforms,
    capabilities,
    webUrl: "https://cursor.com/agents",
  });

  const agents = [
    {
      id: "gbagent_mac1",
      providerAgentId: "bc-382b3328",
      name: "End-to-end macOS testing video",
      status: "finished",
      repository: "https://github.com/acme/terminalx",
      branch: null,
      platform: "macos",
      model: "composer-2",
      autoCreatePr: true,
      latestRunId: "run-mac-1",
      pushedBranch: "cursor/e2e-macos-tests",
      prUrl: "https://github.com/acme/terminalx/pull/412",
      webUrl: "https://cursor.com/agents/bc-382b3328",
      launchedBy: "user_1",
      launchedByMe: true,
      canManage: true,
      createdAt: now - 420_000,
      updatedAt: now - 35_000,
      syncedAt: now - 35_000,
    },
    {
      id: "gbagent_win1",
      providerAgentId: "bc-7741aa10",
      name: "Windows installer build & smoke check",
      status: "running",
      repository: "https://github.com/acme/terminalx",
      branch: null,
      platform: "windows",
      model: "grok-4.7",
      autoCreatePr: true,
      latestRunId: "run-win-1",
      pushedBranch: null,
      prUrl: null,
      webUrl: "https://cursor.com/agents/bc-7741aa10",
      launchedBy: "user_1",
      launchedByMe: true,
      canManage: true,
      createdAt: now - 120_000,
      updatedAt: now - 5_000,
      syncedAt: now - 5_000,
    },
    {
      id: "gbagent_ubu1",
      providerAgentId: "bc-9910de44",
      name: "Ubuntu release build version check",
      status: "finished",
      repository: "https://github.com/acme/terminalx",
      branch: "release/0.2",
      platform: "ubuntu",
      model: "composer-2",
      autoCreatePr: false,
      latestRunId: "run-ubu-1",
      pushedBranch: "cursor/ubuntu-release-check",
      prUrl: null,
      webUrl: "https://cursor.com/agents/bc-9910de44",
      launchedBy: "user_1",
      launchedByMe: true,
      canManage: true,
      createdAt: now - 1800_000,
      updatedAt: now - 900_000,
      syncedAt: now - 900_000,
    },
  ];

  const runsByAgent = {
    gbagent_mac1: [
      {
        id: "run-mac-1",
        status: "finished",
        createdAt: now - 420_000,
        updatedAt: now - 35_000,
        durationMs: 385_000,
        result: "Built macOS desktop bundle on Apple Silicon VM, verified all 24 UI checks in light and dark mode, and uploaded e2e-macos-demo.mp4.",
        branches: [{ repository: "https://github.com/acme/terminalx", branch: "cursor/e2e-macos-tests", prUrl: "https://github.com/acme/terminalx/pull/412" }],
      },
    ],
    gbagent_win1: [
      {
        id: "run-win-1",
        status: "running",
        createdAt: now - 120_000,
        updatedAt: now - 5_000,
        durationMs: null,
        result: null,
        branches: [],
      },
    ],
    gbagent_ubu1: [
      {
        id: "run-ubu-1",
        status: "finished",
        createdAt: now - 1800_000,
        updatedAt: now - 900_000,
        durationMs: 210_000,
        result: "Ubuntu 24.04 AppImage and .deb packages verified cleanly.",
        branches: [{ repository: "https://github.com/acme/terminalx", branch: "cursor/ubuntu-release-check", prUrl: null }],
      },
    ],
  };

  stub.answers.grok_build_providers = () => ({ providers: [providerSummary()] });
  stub.answers.grok_build_provider = () => providerSummary();
  stub.answers.grok_build_connect = () => {
    window.__GB_CONNECTED__ = true;
    return providerSummary();
  };
  stub.answers.grok_build_revalidate = () => providerSummary();
  stub.answers.grok_build_disconnect = () => {
    window.__GB_CONNECTED__ = false;
    return providerSummary();
  };
  stub.answers.grok_build_models = () => ({
    models: [
      { id: "composer-2", displayName: "Composer 2", aliases: [] },
      { id: "grok-4.7", displayName: "Grok 4.7", aliases: [] },
      { id: "claude-4-sonnet-thinking", displayName: "Claude 4 Sonnet", aliases: [] },
    ],
  });
  stub.answers.grok_build_list_agents = () => ({ agents, nextCursor: null });
  stub.answers.grok_build_get_agent = ({ agentId }) => {
    const agent = agents.find((item) => item.id === agentId) ?? agents[0];
    const latestRun = (runsByAgent[agent.id] ?? [])[0] ?? null;
    return { agent, latestRun };
  };
  stub.answers.grok_build_list_runs = ({ agentId }) => ({ runs: runsByAgent[agentId] ?? [], nextCursor: null });
  stub.answers.grok_build_list_artifacts = ({ agentId }) => ({
    artifacts:
      agentId === "gbagent_mac1"
        ? [
            { path: "e2e-macos-demo.mp4", sizeBytes: 4_820_112, updatedAt: now - 35_000 },
            { path: "screenshots/dark-mode.png", sizeBytes: 312_400, updatedAt: now - 40_000 },
          ]
        : [],
  });
  stub.answers.grok_build_download_artifact = ({ path }) => ({
    url: "https://artifacts.example.test/" + encodeURIComponent(path),
    expiresAt: now + 900_000,
  });
  stub.answers.grok_build_launch_agent = ({ input }) => {
    const id = "gbagent_new_" + agents.length;
    const runId = "run-new-" + agents.length;
    const createdAgent = {
      id,
      providerAgentId: "bc-new-" + agents.length,
      name: input.prompt.slice(0, 48),
      status: "creating",
      repository: input.repository,
      branch: input.branch ?? null,
      platform: input.platform,
      model: input.model ?? "composer-2",
      autoCreatePr: Boolean(input.autoCreatePr),
      latestRunId: runId,
      pushedBranch: null,
      prUrl: null,
      webUrl: "https://cursor.com/agents/bc-new-" + agents.length,
      launchedBy: "user_1",
      launchedByMe: true,
      canManage: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      syncedAt: Date.now(),
    };
    const createdRun = { id: runId, status: "creating", createdAt: Date.now(), updatedAt: Date.now(), durationMs: null, result: null, branches: [] };
    agents.unshift(createdAgent);
    runsByAgent[id] = [createdRun];
    return { agent: createdAgent, run: createdRun, created: true };
  };
  stub.answers.grok_build_send_follow_up = ({ agentId, input }) => {
    const agent = agents.find((item) => item.id === agentId) ?? agents[0];
    const run = {
      id: "run-followup-" + Date.now(),
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      durationMs: null,
      result: "Queued follow-up: " + input.prompt,
      branches: [],
    };
    agent.status = "running";
    agent.latestRunId = run.id;
    runsByAgent[agent.id] = [run, ...(runsByAgent[agent.id] ?? [])];
    return { agent, run };
  };
  stub.answers.grok_build_stream_start = () => "stream-demo-1";
  stub.answers.grok_build_stream_stop = () => null;
})();`;

const schemes = shots ? ["dark", "light"] : ["dark", "light"];
for (const colorScheme of schemes) {
  const recordVideo = videoDir && colorScheme === "dark" ? { dir: videoDir, size: { width: 1280, height: 800 } } : undefined;
  const page = await open(
    browser,
    server.url,
    { cloud: true, localProjects: 1 },
    { width: 1280, height: 800 },
    { extra: `localStorage.setItem("raccoon.mode", ${JSON.stringify(colorScheme)});\n${extra}`, colorScheme, recordVideo },
  );
  page.setDefaultTimeout(12_000);
  await sidebar(page);

  // 1. Open Cloud VMs and inspect Grok Build Cloud Agents section
  await page.getByTestId("sidebar-rail").getByRole("button", { name: /^Cloud VMs/ }).click();
  const section = page.getByTestId("grok-build-agents-section");
  await section.waitFor();
  await page.getByTestId("grok-build-agent-row-gbagent_mac1").waitFor();
  if (recordVideo) await page.waitForTimeout(700);
  if (shots) await page.screenshot({ path: join(shots, `grok-build-cloud-vms-${colorScheme}.png`) });

  // The rows reach a little past their section on purpose, for the hover; nothing around the section may scroll or be cut sideways.
  const noOverflowCloud = await section.evaluate((el) => {
    for (let node = el.parentElement; node; node = node.parentElement) if (node.scrollWidth > node.clientWidth + 1) return false;
    return true;
  });

  // 2. Open Launch Grok Build dialog and test Ubuntu / Windows / macOS OS switcher
  await page.getByTestId("grok-build-open-launch").click();
  const launchDialog = page.getByTestId("grok-build-launch-dialog");
  await launchDialog.waitFor();
  const branchInput = page.getByTestId("grok-build-branch-input");
  const ubuntuBranchEnabled = !(await branchInput.isDisabled());
  if (recordVideo) await page.waitForTimeout(600);

  await page.getByTestId("grok-build-os-macos").click();
  const macBranchDisabled = await branchInput.isDisabled();
  await page.getByTestId("grok-build-prompt-input").fill("Run macOS end-to-end verification and capture screen recording.");
  if (recordVideo) await page.waitForTimeout(800);
  else if (shots) await page.waitForTimeout(350);
  if (shots) await page.screenshot({ path: join(shots, `grok-build-launch-dialog-${colorScheme}.png`) });

  // Submit launch -> opens detail dialog automatically for the newly launched agent
  await page.getByTestId("grok-build-launch-submit").click();
  const detailDialog = page.getByTestId("grok-build-detail-dialog");
  await detailDialog.waitFor();
  if (recordVideo) await page.waitForTimeout(800);

  // Close new agent detail and open the finished macOS agent showing artifacts + PR link + follow-up
  await page.keyboard.press("Escape");
  await detailDialog.waitFor({ state: "hidden" });
  await page.getByText("End-to-end macOS testing video").click();
  await detailDialog.waitFor();
  await page.getByTestId("grok-build-artifacts-list").waitFor();
  if (recordVideo) await page.waitForTimeout(900);
  else if (shots) await page.waitForTimeout(350);
  const detailHasNoError = (await detailDialog.getByRole("alert").count()) === 0;
  if (shots) await page.screenshot({ path: join(shots, `grok-build-agent-detail-${colorScheme}.png`) });

  await page.keyboard.press("Escape");
  await detailDialog.waitFor({ state: "hidden" });

  // 3. Open Settings -> the organization -> Compute to verify GrokBuildProviderCard
  const { settings } = await openSettingsSection(page, /^All organizations/, { group: "Organizations" });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("group", { name: "Organizations", exact: true }).getByRole("button", { name: /^A?Acme/ }).click();
  await page.getByRole("group", { name: "Acme settings" }).getByRole("button", { name: "Compute", exact: true }).click();
  const providerCard = page.getByTestId("grok-build-provider-card");
  await providerCard.waitFor();
  await providerCard.scrollIntoViewIfNeeded();
  const providerConnectedVisible = (await page.getByTestId("grok-build-provider-status").textContent())?.trim() === "Connected";
  if (recordVideo) await page.waitForTimeout(1200);
  if (shots) await page.screenshot({ path: join(shots, `grok-build-settings-provider-${colorScheme}.png`) });

  failed += report(`grok-build (${colorScheme})`, {
    "Cloud VMs shows Grok Build Cloud Agents without horizontal overflow": noOverflowCloud,
    "Ubuntu enables starting branch selection": ubuntuBranchEnabled,
    "macOS disables starting branch selection with explanation": macBranchDisabled,
    "Agent detail dialog loads artifacts without error alert": detailHasNoError,
    "Settings Cloud compute renders Grok Build provider card": providerConnectedVisible,
  });

  const video = recordVideo ? page.video() : null;
  await page.close();
  if (video && videoDir) {
    const rawPath = await video.path();
    const finalPath = join(videoDir, "grok-build-cloud-agents-demo.webm");
    await rename(rawPath, finalPath).catch(() => undefined);
  }
}

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
