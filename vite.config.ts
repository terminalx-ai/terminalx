import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { readFile, readdir } from "node:fs/promises";
import { defaultExclude } from "vitest/config";
import { SHIKI_COMMON_LANGS } from "./src/lib/shikiLanguages";

const PDFJS_EXCLUDED_WASM = new Set([
  "quickjs-eval.wasm",
  "quickjs-eval.js",
  "openjpeg_nowasm_fallback.js",
  "jbig2_nowasm_fallback.js",
]);

const SHIKI_THEMES = new Set(["github-light", "github-dark"]);

/** Filter an exported array of `{ "id": "...", ... }` entries in Shiki's generated `langs.mjs` / `themes.mjs`. */
function filterShikiEntries(code: string, keep: ReadonlySet<string>): string {
  const startMarker = code.indexOf("[\n  {");
  const endMarker = code.lastIndexOf("\n];");
  if (startMarker < 0 || endMarker < 0) return code;
  const body = code.slice(startMarker + 2, endMarker);
  const kept: string[] = [];
  for (const entry of body.split(/\n  \},\n  \{/)) {
    const normalized = (entry.startsWith("  {") ? entry : `  {${entry}`).endsWith("\n  }")
      ? (entry.startsWith("  {") ? entry : `  {${entry}`)
      : `${entry.startsWith("  {") ? entry : `  {${entry}`}\n  }`;
    const id = /"id":\s*"([^"]+)"/.exec(normalized)?.[1];
    if (id && keep.has(id)) kept.push(normalized);
  }
  return `${code.slice(0, startMarker + 1)}\n${kept.join(",\n")}${code.slice(endMarker)}`;
}

/**
 * Restrict Shiki to common developer languages and our two themes, and avoid
 * pulling the 622 kB Oniguruma WASM engine (Streamdown uses the JS RegExp engine).
 */
function restrictShiki(): Plugin {
  return {
    name: "restrict-shiki",
    enforce: "pre",
    transform(code, id) {
      const clean = id.split("?")[0].replace(/\\/g, "/");
      if (clean.endsWith("/shiki/dist/langs.mjs")) {
        return { code: filterShikiEntries(code, SHIKI_COMMON_LANGS), map: null };
      }
      if (clean.endsWith("/shiki/dist/themes.mjs")) {
        return { code: filterShikiEntries(code, SHIKI_THEMES), map: null };
      }
      if (clean.endsWith("/shiki/dist/bundle-full.mjs")) {
        const next = code
          .replace(
            "import { createOnigurumaEngine } from '@shikijs/engine-oniguruma';",
            "import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript';",
          )
          .replace(
            "engine: () => createOnigurumaEngine(import('shiki/wasm'))",
            "engine: () => createJavaScriptRegexEngine({ forgiving: true })",
          );
        return { code: next, map: null };
      }
      return null;
    },
  };
}

/** PDF.js asks for these by their original filenames; keep them local in both
 * development and packaged builds (no CDN or network access for PDF data).
 * Unused QuickJS eval / no-WASM fallback / LICENSE assets are omitted. */
function pdfAssets(): Plugin {
  const root = new URL("./node_modules/pdfjs-dist/", import.meta.url);
  const directories = ["cmaps", "standard_fonts", "wasm", "iccs"];
  return {
    name: "pdf-assets",
    async generateBundle() {
      const listings = await Promise.all(
        directories.map(async (directory) => {
          const names = (await readdir(new URL(`${directory}/`, root))).filter(
            (name) => !(directory === "wasm" && (PDFJS_EXCLUDED_WASM.has(name) || name.startsWith("LICENSE"))),
          );
          return Promise.all(
            names.map(async (name) => ({
              fileName: `pdfjs/${directory}/${name}`,
              source: await readFile(new URL(`${directory}/${name}`, root)),
            })),
          );
        }),
      );
      for (const files of listings) {
        for (const { fileName, source } of files) {
          this.emitFile({ type: "asset", fileName, source });
        }
      }
    },
    configureServer(server) {
      server.middlewares.use("/pdfjs/", async (request, response, next) => {
        const match = /^\/(cmaps|standard_fonts|wasm|iccs)\/([\w.-]+)$/.exec((request.url ?? "").split("?")[0]);
        if (!match) return next();
        if (match[1] === "wasm" && (PDFJS_EXCLUDED_WASM.has(match[2]) || match[2].startsWith("LICENSE"))) return next();
        try {
          const data = await readFile(new URL(`${match[1]}/${match[2]}`, root));
          response.setHeader("Content-Type", match[2].endsWith(".wasm") ? "application/wasm" : match[2].endsWith(".mjs") ? "text/javascript" : "application/octet-stream");
          response.end(data);
        } catch { next(); }
      });
    },
  };
}

// Every desktop test file, and the ones that run with no DOM: the `node` project. The rest are
// `dom`, in jsdom with src/test/setup.ts, so each file is in exactly one project. Mobile tests
// (`mobile/src/**/*.test.{ts,tsx}`) run in `phone-app` via `pnpm --dir mobile test` (with
// `mobile/vitest.config.ts`) and are intentionally excluded here so they do not run twice.
//
// `node` holds every package and script test, and the src tests below: each is a
// .test.ts that uses no DOM API itself (window, document, localStorage, navigator, a DOM
// event or observer, requestAnimationFrame, render or Testing Library), carries no
// `@vitest-environment jsdom` comment, and passed run by path in node with the same tests
// passing as in jsdom. A src test whose imports reach for the DOM stays in `dom` even when its
// own text does not: agentEvents.late, agentEvents.lifecycle, agentEvents.timestamps,
// cloudSetupLayout, cloudWorkClaims, settingsLinks, terminalColor and terminalMemory. A new src
// test is `dom` until it is listed here. A `@vitest-environment` comment still wins over the
// project's environment, so a file keeps the one it names in either project.
const TEST_FILES = ["src/**/*.test.{ts,tsx}", "packages/**/*.test.ts", "scripts/*.test.mjs"];
const NODE_SRC_TESTS = [
  "src/components/bots/BotItemAskedBy.test.ts",
  "src/components/changes/CheckLogTab.test.ts",
  "src/components/chat/Chat.resetTarget.test.ts",
  "src/components/chat/Markdown.shiki.test.ts",
  "src/components/chat/remoteTurn.test.ts",
  "src/components/chat/slashCommands.test.ts",
  "src/components/dashboard/overviewTickets.test.ts",
  "src/components/files/FileTypeIcon.test.ts",
  "src/components/layout/sessionSidebarMarkers.test.ts",
  "src/components/localVm/setup.test.ts",
  "src/components/machines/connectionStatus.test.ts",
  "src/components/pickerAgentMarks.test.ts",
  "src/components/platformWording.test.ts",
  "src/components/settings/settingNames.test.ts",
  "src/components/simulator/simulatorWheel.test.ts",
  "src/components/skills/SkillPage.test.ts",
  "src/components/terminal/clearTerminal.test.ts",
  "src/components/ui/overflowIconUsage.test.ts",
  "src/components/ui/processingMarkUsage.test.ts",
  "src/components/ui/rawColourUsage.test.ts",
  "src/lib/accountRoles.test.ts",
  "src/lib/actionRunner.test.ts",
  "src/lib/agentAccounts.test.ts",
  "src/lib/agentEvents.permissions.test.ts",
  "src/lib/agentHandoff.test.ts",
  "src/lib/agentRoutes.test.ts",
  "src/lib/aiEdit.test.ts",
  "src/lib/api.issues.test.ts",
  "src/lib/approvalDiff.test.ts",
  "src/lib/attachmentRules.test.ts",
  "src/lib/automationReviews.test.ts",
  "src/lib/automationSchedule.test.ts",
  "src/lib/automationSentence.test.ts",
  "src/lib/automationStarters.test.ts",
  "src/lib/automations.test.ts",
  "src/lib/botChats.test.ts",
  "src/lib/botCheckins.test.ts",
  "src/lib/botDuties.test.ts",
  "src/lib/botMemory.test.ts",
  "src/lib/botMove.test.ts",
  "src/lib/browser.inspect.test.ts",
  "src/lib/browser.watch.test.ts",
  "src/lib/browserInput.test.ts",
  "src/lib/browserPages.test.ts",
  "src/lib/changes.test.ts",
  "src/lib/changesScope.privacy.test.ts",
  "src/lib/chatMedia.test.ts",
  "src/lib/chatSearch.test.ts",
  "src/lib/checkCause.test.ts",
  "src/lib/checkToasts.test.ts",
  "src/lib/checkout.test.ts",
  "src/lib/claudePrewarm.test.ts",
  "src/lib/cleanupRun.test.ts",
  "src/lib/closeUndo.test.ts",
  "src/lib/cloudAgentLabel.test.ts",
  "src/lib/cloudAttention.test.ts",
  "src/lib/cloudCollab.test.ts",
  "src/lib/cloudComposer.test.ts",
  "src/lib/cloudConnections.test.ts",
  "src/lib/cloudCreate.test.ts",
  "src/lib/cloudDashboard.test.ts",
  "src/lib/cloudHarnesses.test.ts",
  "src/lib/cloudInbox.test.ts",
  "src/lib/cloudLifecycle.test.ts",
  "src/lib/cloudMirror.test.ts",
  "src/lib/cloudPeople.test.ts",
  "src/lib/cloudPipelines.test.ts",
  "src/lib/cloudPresence.test.ts",
  "src/lib/cloudReadMarkers.test.ts",
  "src/lib/cloudRowState.test.ts",
  "src/lib/cloudSchedules.test.ts",
  "src/lib/cloudSessionTabs.test.ts",
  "src/lib/cloudSessions.archive.test.ts",
  "src/lib/cloudSidebarSections.actions.test.ts",
  "src/lib/cloudSidebarSections.test.ts",
  "src/lib/cloudTabEntry.test.ts",
  "src/lib/cloudTicketRuns.test.ts",
  "src/lib/cloudWorkspaceDetails.test.ts",
  "src/lib/cloudWorkspaceHost.test.ts",
  "src/lib/cloudWorkspaceLinks.test.ts",
  "src/lib/cloudWorkspaceTransfer.test.ts",
  "src/lib/codeThemes.test.ts",
  "src/lib/codemirror.loadFailure.test.ts",
  "src/lib/codemirror.test.ts",
  "src/lib/commandPalette.test.ts",
  "src/lib/commandPaletteSessionActions.test.ts",
  "src/lib/commandPaletteStack.test.ts",
  "src/lib/composerChips.test.ts",
  "src/lib/continuation.test.ts",
  "src/lib/continuationPrompt.test.ts",
  "src/lib/dashboard.test.ts",
  "src/lib/dataPrivacy.test.ts",
  "src/lib/deleteSessionFlow.test.ts",
  "src/lib/desktopLinks.test.ts",
  "src/lib/desktopOrganizations.test.ts",
  "src/lib/diff.test.ts",
  "src/lib/environmentInfo.test.ts",
  "src/lib/environmentProposal.test.ts",
  "src/lib/environmentVerification.test.ts",
  "src/lib/errorMessage.test.ts",
  "src/lib/errorToasts.test.ts",
  "src/lib/excalidraw.test.ts",
  "src/lib/externalUrl.test.ts",
  "src/lib/favouriteSlots.test.ts",
  "src/lib/fleetPlacement.test.ts",
  "src/lib/forgeWords.test.ts",
  "src/lib/forkNotices.test.ts",
  "src/lib/ghInstall.test.ts",
  "src/lib/gitForWindows.test.ts",
  "src/lib/gitPrompts.test.ts",
  "src/lib/gitSource.test.ts",
  "src/lib/goalCommand.test.ts",
  "src/lib/graphiteStack.test.ts",
  "src/lib/heldQueue.test.ts",
  "src/lib/hiddenProviders.test.ts",
  "src/lib/imageAnnotations.test.ts",
  "src/lib/issueComments.test.ts",
  "src/lib/issueListFilter.test.ts",
  "src/lib/issueOps.test.ts",
  "src/lib/issueViewer.test.ts",
  "src/lib/issueWork.test.ts",
  "src/lib/localEnvironment.test.ts",
  "src/lib/localMerge.test.ts",
  "src/lib/localSections.test.ts",
  "src/lib/localSharing.copy.test.ts",
  "src/lib/machineAgents.test.ts",
  "src/lib/machineBranchStep.test.ts",
  "src/lib/machineFeatures.test.ts",
  "src/lib/machineNewSession.test.ts",
  "src/lib/machineProjects.test.ts",
  "src/lib/machineResources.test.ts",
  "src/lib/machineSession.test.ts",
  "src/lib/machineSessionActions.test.ts",
  "src/lib/machineWorkspaceHost.test.ts",
  "src/lib/markdownChunks.test.ts",
  "src/lib/mcpServers.test.ts",
  "src/lib/mentions.test.ts",
  "src/lib/mergeMethods.test.ts",
  "src/lib/messageActivity.test.ts",
  "src/lib/models.test.ts",
  "src/lib/moveChat.test.ts",
  "src/lib/multiOrg.test.ts",
  "src/lib/nativeUpdater.test.ts",
  "src/lib/orchestrateStart.test.ts",
  "src/lib/orchestration.test.ts",
  "src/lib/organizationCompute.test.ts",
  "src/lib/organizationEnvironment.test.ts",
  "src/lib/organizationName.test.ts",
  "src/lib/osSandbox.test.ts",
  "src/lib/pairing.test.ts",
  "src/lib/paneTree.test.ts",
  "src/lib/panelTab.test.ts",
  "src/lib/paths.test.ts",
  "src/lib/pickers.test.ts",
  "src/lib/pluginCatalog.test.ts",
  "src/lib/prErrors.test.ts",
  "src/lib/prUrl.test.ts",
  "src/lib/projectSearch.test.ts",
  "src/lib/projectTransfer.test.ts",
  "src/lib/quickChats.test.ts",
  "src/lib/readAloud.test.ts",
  "src/lib/releaseSafety.test.ts",
  "src/lib/remoteAuthRelay.test.ts",
  "src/lib/remoteDevProxy.test.ts",
  "src/lib/replace.test.ts",
  "src/lib/replicaCache.test.ts",
  "src/lib/repoSetup.test.ts",
  "src/lib/repositoryActions.test.ts",
  "src/lib/residentAgents.test.ts",
  "src/lib/reviewAnchors.test.ts",
  "src/lib/reviewComments.test.ts",
  "src/lib/reviewThreads.test.ts",
  "src/lib/rightPanelOverview.test.ts",
  "src/lib/runFamily.test.ts",
  "src/lib/runningLimit.test.ts",
  "src/lib/selfHostedConfig.test.ts",
  "src/lib/semanticReview.test.ts",
  "src/lib/sessionBackend.test.ts",
  "src/lib/sessionGuest.test.ts",
  "src/lib/sessionNames.test.ts",
  "src/lib/sessionPrs.test.ts",
  "src/lib/settingSources.test.ts",
  "src/lib/settingsDeepLink.test.ts",
  "src/lib/settingsSchemaDescriptions.test.ts",
  "src/lib/settingsSearch.test.ts",
  "src/lib/settingsSections.test.ts",
  "src/lib/sharedSetups.test.ts",
  "src/lib/sideQuestion.test.ts",
  "src/lib/sideQuestions.test.ts",
  "src/lib/sidebarFilter.test.ts",
  "src/lib/sidebarView.test.ts",
  "src/lib/snippetVariables.test.ts",
  "src/lib/starterTasks.test.ts",
  "src/lib/stats.test.ts",
  "src/lib/statsUsageStore.test.ts",
  "src/lib/statusSignals.test.ts",
  "src/lib/swarmBoard.test.ts",
  "src/lib/swarmCommand.test.ts",
  "src/lib/tabDeepLink.test.ts",
  "src/lib/taskDag.test.ts",
  "src/lib/terminalCounters.test.ts",
  "src/lib/terminalDrop.test.ts",
  "src/lib/terminalInput.test.ts",
  "src/lib/terminalOutputChannel.test.ts",
  "src/lib/terminalPrompt.test.ts",
  "src/lib/terminalSelection.test.ts",
  "src/lib/time.test.ts",
  "src/lib/transcriptCopy.test.ts",
  "src/lib/turnChanges.test.ts",
  "src/lib/turnDivider.test.ts",
  "src/lib/updates.privacy.test.ts",
  "src/lib/updates.windows.test.ts",
  "src/lib/vendorCloud.test.ts",
  "src/lib/verifyPr.test.ts",
  "src/lib/viewedChanges.test.ts",
  "src/lib/visibleTab.test.ts",
  "src/lib/voiceMode.test.ts",
  "src/lib/windowsPathNames.test.ts",
  "src/lib/wordDiff.test.ts",
  "src/lib/workerChat.test.ts",
  "src/lib/workspaceConfig.test.ts",
  "src/lib/workspaceFiles.test.ts",
  "src/lib/workstreams.test.ts",
  "src/lib/worktreeCleanup.test.ts",
  "src/lib/worktreeNames.test.ts",
  "src/styles/accentContrast.test.ts",
  "src/styles/accessibilityContrast.test.ts",
  "src/styles/controlLayer.test.ts",
  "src/styles/glass.test.ts",
  "src/styles/headerTokens.test.ts",
  "src/styles/inkContrast.test.ts",
  "src/styles/statusContrast.test.ts",
  "src/styles/statusPillFlat.test.ts",
  "src/styles/statusPinwheelMotion.test.ts",
  "src/types/pairing.test.ts",
  "src/types/target.localVm.test.ts",
  "src/types/target.machine.test.ts",
];
const NODE_TESTS = ["packages/**/*.test.ts", "scripts/*.test.mjs", ...NODE_SRC_TESTS];

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// Node 25+ turns Web Storage on by default, and its global `localStorage` (unusable without
// --localstorage-file) shadows jsdom's, so test workers switch it off. Node versions that do not
// know the flag never see it.
// @ts-expect-error process is a nodejs global
const nodeFlags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags;
const TEST_EXEC_ARGV = nodeFlags.has("--no-experimental-webstorage") ? ["--no-experimental-webstorage"] : [];

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [restrictShiki(), react(), tailwindcss(), pdfAssets()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    // Skip synchronous gzip size reporting over 150+ chunks at the end of every build.
    reportCompressedSize: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, "/");
          if (norm.includes("vite/preload-helper") || norm.includes("commonjsHelpers")) return "vendor-react";
          if (!norm.includes("/node_modules/")) return undefined;
          if (norm.includes("/react-dom/") || norm.includes("/react/") || norm.includes("/scheduler/")) return "vendor-react";
          if (norm.includes("/radix-ui/") || norm.includes("/@radix-ui/") || norm.includes("/clsx/") || norm.includes("/tailwind-merge/") || norm.includes("/class-variance-authority/")) return "vendor-radix";
          if (norm.includes("/@xterm/")) return "vendor-xterm";
          if ((norm.includes("/@codemirror/") && !norm.includes("/@codemirror/lang-") && !norm.includes("/@codemirror/legacy-modes/")) || norm.includes("/@lezer/highlight/") || norm.includes("/@lezer/common/") || norm.includes("/@lezer/lr/")) return "vendor-codemirror";
          if ((norm.includes("/streamdown/") && !norm.includes("highlighted-body")) || norm.includes("/remend/") || norm.includes("/remark-") || norm.includes("/unified/") || norm.includes("/mdast-") || norm.includes("/micromark") || norm.includes("/hast-") || norm.includes("/rehype-")) return "vendor-markdown";
          if ((norm.includes("/shiki/") || norm.includes("/@shikijs/core/") || norm.includes("/@shikijs/engine-javascript/") || norm.includes("/@streamdown/code/")) && !norm.includes("/@shikijs/langs/") && !norm.includes("/@shikijs/themes/")) return "vendor-shiki";
          if (norm.includes("/lucide-react/")) return "vendor-icons";
          if (norm.includes("/react-material-icon-theme/")) return "vendor-material-icons";
          if (norm.includes("/@dnd-kit/")) return "vendor-dnd";
          if (norm.includes("/@tauri-apps/")) return "vendor-tauri";
          return undefined;
        },
      },
    },
  },
  worker: { format: "es" as const },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**", "**/.raccoon/**"],
    },
  },
  test: {
    execArgv: TEST_EXEC_ARGV,
    projects: [
      {
        extends: true,
        test: { name: "dom", environment: "jsdom", include: TEST_FILES, exclude: [...defaultExclude, ...NODE_TESTS], setupFiles: ["./src/test/system.ts", "./src/test/setup.ts"] },
      },
      {
        extends: true,
        test: { name: "node", environment: "node", include: NODE_TESTS, setupFiles: ["./src/test/node-platform.ts", "./src/test/system.ts"] },
      },
    ],
  },
}));
