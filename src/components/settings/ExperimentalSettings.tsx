import { NudgePreference } from "./NudgePreference";
import { useSettingsFile } from "@/lib/settingsFile";
import { RegisteredSetting } from "./settingsRegistry";
import { SETTINGS_CARD_CONTAINER_CLASS, SETTINGS_CARD_TITLE_CLASS, SettingsCardGroup } from "./SettingsCard";
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { FlaskConical } from "@/icons";
import { Switch } from "@/components/ui/controls";
import { errorMessage, experimental, type ExperimentalSettings } from "@/lib/api";
import { noteExperimentalSettings } from "@/lib/experimentalSettings";
import { refreshModels } from "@/lib/models";
import { refreshHarnesses } from "@/lib/sessions";
import { familyNow } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";

export { NATIVE_CODEX_DESCRIPTION, ORCHESTRATOR_RUNS_DESCRIPTION } from "./settingsRegistry";

/** Features that are on only when the reader turns them on. */
export function ExperimentalTab() {
  const { revision } = useSettingsFile();
  // The intro's switch (PRO-241, key desktop.intro-slides.v1) is this app's own preference, not the runtime's.
  const prefs = usePrefs();
  const [nativeCodex, setNativeCodex] = useState<boolean | null>(null);
  const [sessionCost, setSessionCost] = useState<boolean | null>(null);
  const [localVmTasks, setLocalVmTasks] = useState<boolean | null>(null);
  const [openCode, setOpenCode] = useState<boolean | null>(null);
  const [cursor, setCursor] = useState<boolean | null>(null);
  const [customAgents, setCustomAgents] = useState<boolean | null>(null);
  const [jira, setJira] = useState<boolean | null>(null);
  const [gitlab, setGitlab] = useState<boolean | null>(null);
  const [matrixWorkingIndicator, setMatrixWorkingIndicator] = useState<boolean | null>(null);
  const [agentToolsMcp, setAgentToolsMcp] = useState<boolean | null>(null);
  const [agentSessionToolsMcp, setAgentSessionToolsMcp] = useState<boolean | null>(null);
  const [graphiteStacks, setGraphiteStacks] = useState<boolean | null>(null);
  const [chatTerminalHandoff, setChatTerminalHandoff] = useState<boolean | null>(null);
  const [legacyPtyAgent, setLegacyPtyAgent] = useState<boolean | null>(null);
  const [computerUseOwnApp, setComputerUseOwnApp] = useState<boolean | null>(null);
  const [worktreeFromRemoteMain, setWorktreeFromRemoteMain] = useState<boolean | null>(null);
  const [antigravityClaudeGptLimits, setAntigravityClaudeGptLimits] = useState<boolean | null>(null);
  const [portfolio, setPortfolio] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState<{ localVmTasks?: string }>({});

  // What cannot be on here, as the runtime says: Local VM tasks off a Mac
  // with Apple silicon or Linux.
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => experimental.unsupported())
      .then((reasons) => { if (live) setUnsupported(reasons ?? {}); })
      .catch(() => {
        if (live && familyNow() === "windows") setUnsupported({ localVmTasks: "Local VM tasks need a Mac with Apple silicon, or Linux." });
      });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => experimental.settings())
      .then((settings) => {
        if (!live) return;
        setNativeCodex(settings?.nativeCodex ?? false);
        setSessionCost(settings?.sessionCost ?? false);
        setLocalVmTasks(settings?.localVmTasks ?? false);
        setOpenCode(settings?.opencode ?? false);
        setCursor(settings?.cursor ?? false);
        setCustomAgents(settings?.customAgents ?? false);
        setJira(settings?.jira ?? false);
        setGitlab(settings?.gitlab ?? false);
        setMatrixWorkingIndicator(settings?.matrixWorkingIndicator ?? false);
        setAgentToolsMcp(settings?.agentToolsMcp ?? true);
        setAgentSessionToolsMcp(settings?.agentSessionToolsMcp ?? false);
        setGraphiteStacks(settings?.graphiteStacks ?? false);
        setChatTerminalHandoff(settings?.experimentalChatTerminalHandoff ?? false);
        setLegacyPtyAgent(settings?.experimentalLegacyPtyAgent ?? false);
        setComputerUseOwnApp(settings?.computerUseOwnApp ?? true);
        setWorktreeFromRemoteMain(settings?.worktreeFromRemoteMain ?? true);
        setAntigravityClaudeGptLimits(settings?.antigravityClaudeGptLimits ?? false);
        setPortfolio(settings?.portfolio ?? false);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setNativeCodex(false);
        setSessionCost(false);
        setLocalVmTasks(false);
        setCursor(false);
        setCustomAgents(false);
        setJira(false);
        setGitlab(false);
        setMatrixWorkingIndicator(false);
        setAgentToolsMcp(true);
        setAgentSessionToolsMcp(false);
        setGraphiteStacks(false);
        setChatTerminalHandoff(false);
        setLegacyPtyAgent(false);
        setComputerUseOwnApp(true);
        setWorktreeFromRemoteMain(true);
        setAntigravityClaudeGptLimits(false);
        setPortfolio(false);
        setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [revision]);

  // A paired phone can change it too (Settings → This Mac on the phone).
  useEffect(() => {
    let live = true;
    const unlisten = listen<{ nativeCodex?: boolean; sessionCost?: boolean; localVmTasks?: boolean; opencode?: boolean; cursor?: boolean; customAgents?: boolean; jira?: boolean; gitlab?: boolean; matrixWorkingIndicator?: boolean; agentToolsMcp?: boolean; agentSessionToolsMcp?: boolean; graphiteStacks?: boolean; experimentalChatTerminalHandoff?: boolean; experimentalLegacyPtyAgent?: boolean; computerUseOwnApp?: boolean; worktreeFromRemoteMain?: boolean; antigravityClaudeGptLimits?: boolean; portfolio?: boolean }>("experimental_settings_changed", (event) => {
      if (live && typeof event.payload?.opencode === "boolean") setOpenCode(event.payload.opencode);
      if (live && typeof event.payload?.cursor === "boolean") setCursor(event.payload.cursor);
      if (live && typeof event.payload?.customAgents === "boolean") setCustomAgents(event.payload.customAgents);
      if (live && typeof event.payload?.jira === "boolean") setJira(event.payload.jira);
      if (live && typeof event.payload?.gitlab === "boolean") setGitlab(event.payload.gitlab);
      if (live && typeof event.payload?.nativeCodex === "boolean") setNativeCodex(event.payload.nativeCodex);
      if (live && typeof event.payload?.sessionCost === "boolean") setSessionCost(event.payload.sessionCost);
      if (live && typeof event.payload?.localVmTasks === "boolean") setLocalVmTasks(event.payload.localVmTasks);
      if (live && typeof event.payload?.matrixWorkingIndicator === "boolean") setMatrixWorkingIndicator(event.payload.matrixWorkingIndicator);
      if (live && typeof event.payload?.agentToolsMcp === "boolean") setAgentToolsMcp(event.payload.agentToolsMcp);
      if (live && typeof event.payload?.agentSessionToolsMcp === "boolean") setAgentSessionToolsMcp(event.payload.agentSessionToolsMcp);
      if (live && typeof event.payload?.graphiteStacks === "boolean") setGraphiteStacks(event.payload.graphiteStacks);
      if (live && typeof event.payload?.experimentalChatTerminalHandoff === "boolean") setChatTerminalHandoff(event.payload.experimentalChatTerminalHandoff);
      if (live && typeof event.payload?.experimentalLegacyPtyAgent === "boolean") setLegacyPtyAgent(event.payload.experimentalLegacyPtyAgent);
      if (live && typeof event.payload?.computerUseOwnApp === "boolean") setComputerUseOwnApp(event.payload.computerUseOwnApp);
      if (live && typeof event.payload?.worktreeFromRemoteMain === "boolean") setWorktreeFromRemoteMain(event.payload.worktreeFromRemoteMain);
      if (live && typeof event.payload?.antigravityClaudeGptLimits === "boolean") setAntigravityClaudeGptLimits(event.payload.antigravityClaudeGptLimits);
      if (live && typeof event.payload?.portfolio === "boolean") setPortfolio(event.payload.portfolio);
    }).catch(() => null);
    return () => {
      live = false;
      void unlisten.then((stop) => stop?.());
    };
  }, []);

  const change = async (on: boolean) => {
    const before = nativeCodex;
    setNativeCodex(on);
    setError(null);
    try {
      const saved = await experimental.setNativeCodex(on);
      setNativeCodex(saved.nativeCodex);
      noteExperimentalSettings(saved);
    } catch (e) {
      setNativeCodex(before);
      setError(errorMessage(e));
    }
  };

  const changeLocalVmTasks = async (on: boolean) => {
    const before = localVmTasks;
    setLocalVmTasks(on);
    setError(null);
    try {
      const saved = await experimental.setLocalVmTasks(on);
      setLocalVmTasks(saved.localVmTasks ?? false);
      // Settings → Local VMs and the Computer tab's choice follow at once.
      noteExperimentalSettings(saved);
    } catch (e) {
      setLocalVmTasks(before);
      setError(errorMessage(e));
    }
  };

  const changeOpenCode = async (on: boolean) => {
    const before = openCode;
    setOpenCode(on);
    setError(null);
    try {
      const saved = await experimental.setOpenCode(on);
      setOpenCode(saved.opencode ?? false);
      noteExperimentalSettings(saved);
      // Settings → Agents, the agent pickers and the model picker offer OpenCode, or stop offering it, at once (PRO-157).
      await Promise.all([refreshHarnesses(), refreshModels()]);
    } catch (e) {
      setOpenCode(before);
      setError(errorMessage(e));
    }
  };

  const changeCursor = async (on: boolean) => {
    const before = cursor;
    setCursor(on);
    setError(null);
    try {
      const saved = await experimental.setCursor(on);
      setCursor(saved.cursor ?? false);
      noteExperimentalSettings(saved);
      // The agent pickers, Settings → Agents and the model picker offer Cursor, or stop offering it, at once.
      await Promise.all([refreshHarnesses(), refreshModels()]);
    } catch (e) {
      setCursor(before);
      setError(errorMessage(e));
    }
  };

  const changeCustomAgents = async (on: boolean) => {
    const before = customAgents;
    setCustomAgents(on);
    setError(null);
    try {
      const saved = await experimental.setCustomAgents(on);
      setCustomAgents(saved.customAgents ?? false);
      noteExperimentalSettings(saved);
      // Settings → Agents and the agent pickers offer the added agents, or stop offering them, at once.
      await refreshHarnesses();
    } catch (e) {
      setCustomAgents(before);
      setError(errorMessage(e));
    }
  };

  const changeJira = async (on: boolean) => {
    const before = jira;
    setJira(on);
    setError(null);
    try {
      const saved = await experimental.setJira(on);
      setJira(saved.jira ?? false);
      // The Issues page offers Jira, and Settings → Integrations its connection, or stop, at once.
      noteExperimentalSettings(saved);
    } catch (e) {
      setJira(before);
      setError(errorMessage(e));
    }
  };

  const changeGitlab = async (on: boolean) => {
    const before = gitlab;
    setGitlab(on);
    setError(null);
    try {
      const saved = await experimental.setGitlab(on);
      setGitlab(saved.gitlab ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setGitlab(before);
      setError(errorMessage(e));
    }
  };

  const changeSessionCost = async (on: boolean) => {
    const before = sessionCost;
    setSessionCost(on);
    setError(null);
    try {
      const saved: ExperimentalSettings = await experimental.setSessionCost(on);
      setSessionCost(saved.sessionCost ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setSessionCost(before);
      setError(errorMessage(e));
    }
  };

  const changeMatrixWorkingIndicator = async (on: boolean) => {
    const before = matrixWorkingIndicator;
    setMatrixWorkingIndicator(on);
    setError(null);
    try {
      const saved = await experimental.setMatrixWorkingIndicator(on);
      setMatrixWorkingIndicator(saved.matrixWorkingIndicator ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setMatrixWorkingIndicator(before);
      setError(errorMessage(e));
    }
  };

  const changeAgentToolsMcp = async (on: boolean) => {
    const before = agentToolsMcp;
    setAgentToolsMcp(on);
    setError(null);
    try {
      const saved = await experimental.setAgentToolsMcp(on);
      setAgentToolsMcp(saved.agentToolsMcp ?? true);
      noteExperimentalSettings(saved);
    } catch (e) {
      setAgentToolsMcp(before);
      setError(errorMessage(e));
    }
  };

  const changeAgentSessionToolsMcp = async (on: boolean) => {
    const before = agentSessionToolsMcp;
    setAgentSessionToolsMcp(on);
    setError(null);
    try {
      const saved = await experimental.setAgentSessionToolsMcp(on);
      setAgentSessionToolsMcp(saved.agentSessionToolsMcp ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setAgentSessionToolsMcp(before);
      setError(errorMessage(e));
    }
  };

  const changeGraphiteStacks = async (on: boolean) => {
    const before = graphiteStacks;
    setGraphiteStacks(on);
    setError(null);
    try {
      const saved = await experimental.setGraphiteStacks(on);
      setGraphiteStacks(saved.graphiteStacks ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setGraphiteStacks(before);
      setError(errorMessage(e));
    }
  };

  const changeChatTerminalHandoff = async (on: boolean) => {
    const before = chatTerminalHandoff;
    setChatTerminalHandoff(on);
    setError(null);
    try {
      const saved = await experimental.setExperimentalChatTerminalHandoff(on);
      setChatTerminalHandoff(saved.experimentalChatTerminalHandoff ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setChatTerminalHandoff(before);
      setError(errorMessage(e));
    }
  };

  const changeLegacyPtyAgent = async (on: boolean) => {
    const before = legacyPtyAgent;
    setLegacyPtyAgent(on);
    setError(null);
    try {
      const saved = await experimental.setExperimentalLegacyPtyAgent(on);
      setLegacyPtyAgent(saved.experimentalLegacyPtyAgent ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setLegacyPtyAgent(before);
      setError(errorMessage(e));
    }
  };

  const changeComputerUseOwnApp = async (on: boolean) => {
    const before = computerUseOwnApp;
    setComputerUseOwnApp(on);
    setError(null);
    try {
      const saved = await experimental.setComputerUseOwnApp(on);
      setComputerUseOwnApp(saved.computerUseOwnApp ?? true);
      noteExperimentalSettings(saved);
    } catch (e) {
      setComputerUseOwnApp(before);
      setError(errorMessage(e));
    }
  };

  const changeWorktreeFromRemoteMain = async (on: boolean) => {
    const before = worktreeFromRemoteMain;
    setWorktreeFromRemoteMain(on);
    setError(null);
    try {
      const saved = await experimental.setWorktreeFromRemoteMain(on);
      setWorktreeFromRemoteMain(saved.worktreeFromRemoteMain ?? true);
      noteExperimentalSettings(saved);
    } catch (e) {
      setWorktreeFromRemoteMain(before);
      setError(errorMessage(e));
    }
  };

  const changeAntigravityClaudeGptLimits = async (on: boolean) => {
    const before = antigravityClaudeGptLimits;
    setAntigravityClaudeGptLimits(on);
    setError(null);
    try {
      const saved = await experimental.setAntigravityClaudeGptLimits(on);
      setAntigravityClaudeGptLimits(saved.antigravityClaudeGptLimits ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setAntigravityClaudeGptLimits(before);
      setError(errorMessage(e));
    }
  };

  const changePortfolio = async (on: boolean) => {
    const before = portfolio;
    setPortfolio(on);
    setError(null);
    try {
      const saved = await experimental.setPortfolio(on);
      setPortfolio(saved.portfolio ?? false);
      noteExperimentalSettings(saved);
    } catch (e) {
      setPortfolio(before);
      setError(errorMessage(e));
    }
  };

  const vmOff = unsupported.localVmTasks;

  return (
    <div className="flex flex-col gap-6" data-testid="experimental-settings">
      <div className="tx-card-calm flex items-center gap-3 rounded-xl px-4 py-3 text-xs text-muted-foreground">
        <span
          aria-hidden
          className="grid size-6 shrink-0 place-items-center rounded-control border border-border-subtle bg-background/75 text-muted-foreground"
        >
          <FlaskConical className="size-3.5" />
        </span>
        <p className="min-w-0 leading-relaxed">
          <span className="font-medium text-foreground">Opt-in previews.</span>{" "}
          Experimental capabilities start off by default and apply cleanly when enabled.
        </p>
      </div>

      <SettingsCardGroup title="Agent runtimes & workflows">
        <RegisteredSetting setting="experimental.nativeCodex"
          control={<Switch aria-label="Native Codex" checked={nativeCodex ?? false} disabled={nativeCodex === null} onCheckedChange={(on) => void change(on)} />}
        />
        <RegisteredSetting setting="experimental.sessionCost"
          control={<Switch aria-label="Session cost" checked={sessionCost ?? false} disabled={sessionCost === null} onCheckedChange={(on) => void changeSessionCost(on)} />}
        />
        <RegisteredSetting setting="experimental.localVmTasks"
          control={<Switch aria-label="Local VM tasks" checked={!vmOff && (localVmTasks ?? false)} disabled={!!vmOff || localVmTasks === null} onCheckedChange={(on) => void changeLocalVmTasks(on)} />}
        />
        <RegisteredSetting setting="experimental.opencode"
          control={<Switch aria-label="OpenCode" checked={openCode ?? false} disabled={openCode === null} onCheckedChange={(on) => void changeOpenCode(on)} />}
        />
        <RegisteredSetting setting="experimental.cursor"
          control={<Switch aria-label="Cursor" checked={cursor ?? false} disabled={cursor === null} onCheckedChange={(on) => void changeCursor(on)} />}
        />
        <RegisteredSetting setting="experimental.customAgents"
          control={<Switch aria-label="Custom ACP agents" checked={customAgents ?? false} disabled={customAgents === null} onCheckedChange={(on) => void changeCustomAgents(on)} />}
        />
        <RegisteredSetting setting="experimental.jira"
          control={<Switch aria-label="Jira" checked={jira ?? false} disabled={jira === null} onCheckedChange={(on) => void changeJira(on)} />}
        />
        <RegisteredSetting setting="experimental.gitlab"
          control={<Switch aria-label="GitLab" checked={gitlab ?? false} disabled={gitlab === null} onCheckedChange={(on) => void changeGitlab(on)} />}
        />
        <RegisteredSetting setting="experimental.matrixWorkingIndicator"
          control={<Switch aria-label="Matrix working indicator" checked={matrixWorkingIndicator ?? false} disabled={matrixWorkingIndicator === null} onCheckedChange={(on) => void changeMatrixWorkingIndicator(on)} />}
        />
        <RegisteredSetting setting="experimental.agentToolsMcp"
          control={<Switch aria-label="Agent tools over MCP" checked={agentToolsMcp ?? true} disabled={agentToolsMcp === null} onCheckedChange={(on) => void changeAgentToolsMcp(on)} />}
        />
        {/* The session tools are part of the built-in MCP tools: with those off, there is nothing to add them to. */}
        <RegisteredSetting setting="experimental.agentSessionToolsMcp"
          control={<Switch aria-label="Let agents start and prompt sessions" checked={(agentToolsMcp ?? true) && (agentSessionToolsMcp ?? false)} disabled={agentSessionToolsMcp === null || agentToolsMcp === false} onCheckedChange={(on) => void changeAgentSessionToolsMcp(on)} />}
        />
        <RegisteredSetting setting="experimental.graphiteStacks"
          control={<Switch aria-label="Graphite stacks" checked={graphiteStacks ?? false} disabled={graphiteStacks === null} onCheckedChange={(on) => void changeGraphiteStacks(on)} />}
        />
        <RegisteredSetting setting="experimental.computerUseOwnApp"
          control={<Switch aria-label="Computer Use on TerminalX" checked={computerUseOwnApp ?? true} disabled={computerUseOwnApp === null} onCheckedChange={(on) => void changeComputerUseOwnApp(on)} />}
        />
        <RegisteredSetting setting="experimental.worktreeFromRemoteMain"
          control={<Switch aria-label="New worktrees from remote main" checked={worktreeFromRemoteMain ?? true} disabled={worktreeFromRemoteMain === null} onCheckedChange={(on) => void changeWorktreeFromRemoteMain(on)} />}
        />
        <RegisteredSetting setting="experimental.antigravityClaudeGptLimits"
          control={<Switch aria-label="Antigravity Claude & GPT limits" checked={antigravityClaudeGptLimits ?? false} disabled={antigravityClaudeGptLimits === null} onCheckedChange={(on) => void changeAntigravityClaudeGptLimits(on)} />}
        />
        <RegisteredSetting setting="experimental.portfolio"
          control={<Switch aria-label="Portfolio & workstreams" checked={portfolio ?? false} disabled={portfolio === null} onCheckedChange={(on) => void changePortfolio(on)} />}
        />
      </SettingsCardGroup>

      <div role="region" aria-label="Terminal & handoff">
        <div className="mb-2 flex items-center gap-2">
          <h3 className={SETTINGS_CARD_TITLE_CLASS + " mb-0"}>Terminal &amp; handoff</h3>
          <span className="tx-status-pill tx-pill-neutral text-2xs">Off by default</span>
        </div>
        <div data-settings-card="" className={SETTINGS_CARD_CONTAINER_CLASS}>
          <RegisteredSetting setting="experimental.experimentalChatTerminalHandoff"
            control={<Switch aria-label="Chat↔Terminal handoff" checked={chatTerminalHandoff ?? false} disabled={chatTerminalHandoff === null} onCheckedChange={(on) => void changeChatTerminalHandoff(on)} />}
          />
          <RegisteredSetting setting="experimental.experimentalLegacyPtyAgent"
            control={<Switch aria-label="Legacy PTY agent mode" checked={legacyPtyAgent ?? false} disabled={legacyPtyAgent === null} onCheckedChange={(on) => void changeLegacyPtyAgent(on)} />}
          />
        </div>
      </div>

      <SettingsCardGroup title="Onboarding & guidance">
        <RegisteredSetting setting="experimental.intro"
          control={<Switch aria-label="Intro" checked={prefs.introSlides} onCheckedChange={(on) => setPrefs({ introSlides: on })} />}
        />
        <NudgePreference />
      </SettingsCardGroup>

      {vmOff && (
        <p
          data-testid="experimental-unsupported-note"
          className="tx-card-calm rounded-xl px-4 py-3 text-xs leading-relaxed text-muted-foreground"
        >
          {vmOff}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-xl border border-pill-error-border bg-pill-error-bg px-4 py-3 text-xs text-pill-error-fg"
        >
          {error}
        </p>
      )}
    </div>
  );
}
