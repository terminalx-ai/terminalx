import { lazy, type ReactNode } from "react";
import { OrchestratorTab, SwarmTab } from "./OrchestratorSettings";
import type { SettingId, SettingsSection } from "./settingsRegistry";
import { AccountTab } from "./AccountTab";
import { OrganizationsTab } from "./OrganizationsTab";
import type { OrganizationPage } from "./OrganizationSettings";
import { GeneralTab, AppearanceTab, AgentsTab, IntegrationsTab, AboutTab } from "./SettingsSections";
import { NotificationsSettingsTab } from "./NotificationsSettingsTab";
import { RepositoriesTab, type ProjectPage } from "./RepositoriesTab";
import { ExperimentalTab } from "./ExperimentalSettings";
import { AgentPermissionsSettings } from "./AgentPermissionsSettings";
import { BrowserSettingsTab } from "./BrowserSettingsTab";
import { ConversationsSettingsTab } from "./ConversationsSettingsTab";
import { RegisteredSetting } from "./settingsRegistry";

const DevicesTab = lazy(() => import("./DevicesTab").then((m) => ({ default: m.DevicesTab })));
const TranscriptionTab = lazy(() => import("./TranscriptionTab").then((m) => ({ default: m.TranscriptionTab })));
const MergedCleanupSettings = lazy(() => import("./MergedCleanupSettings").then((m) => ({ default: m.MergedCleanupSettings })));
const StorageTab = lazy(() => import("./StorageTab").then((m) => ({ default: m.StorageTab })));
const ShortcutsTab = lazy(() => import("./ShortcutsTab").then((m) => ({ default: m.ShortcutsTab })));
const AdvancedTab = lazy(() => import("./AdvancedSettings").then((m) => ({ default: m.AdvancedTab })));
const GitSettingsTab = lazy(() => import("./GitSettingsTab").then((m) => ({ default: m.GitSettingsTab })));
const EnvironmentSettings = lazy(() => import("./EnvironmentSettings").then((m) => ({ default: m.EnvironmentSettings })));
const SecuritySandboxSettings = lazy(() => import("./SecuritySandboxSettings").then((m) => ({ default: m.SecuritySandboxSettings })));
const McpSettings = lazy(() => import("./McpSettings").then((m) => ({ default: m.McpSettings })));
const EnvironmentsTab = lazy(() => import("@/components/localVm/EnvironmentsTab").then((m) => ({ default: m.EnvironmentsTab })));
const ProjectTemplatesSettings = lazy(() => import("./ProjectTemplatesSettings").then((m) => ({ default: m.ProjectTemplatesSettings })));
const MachinesSettings = lazy(() => import("@/components/machines/MachinesSettings").then((m) => ({ default: m.MachinesSettings })));
const StatsUsageView = lazy(() => import("@/components/stats/StatsUsageView").then((m) => ({ default: m.StatsUsageView })));
const DefaultModelsSettings = lazy(() => import("./DefaultModelsSettings").then((m) => ({ default: m.DefaultModelsSettings })));
const PromptsSettings = lazy(() => import("./PromptsSettings").then((m) => ({ default: m.PromptsSettings })));

interface SectionContext {
  onOpenSkills?: () => void;
  onOpenSearch?: () => void;
  projectPath?: string;
  /** The project page open in the sidebar (PRO-387). */
  projectPage?: ProjectPage;
  row?: string | null;
  /** The agent the link to `row` was about. */
  rowAgent?: string | null;
  openRequest?: number;
  onSelectRow?: (row: SettingId) => void;
  /** The organization, and its page, open in the menu (PRO-464); none: the list of organizations. */
  organizationId?: string;
  organizationPage?: OrganizationPage;
  onOpenOrganization?: (organizationId: string | null) => void;
  /** Ways from a setting to the page that has the rest of it. */
  onOpenProjectPreview?: () => void;
  onOpenPortForwarding?: () => void;
  onOpenProjectVariables?: (path: string) => void;
}
/** The state adapters mount only for the selected section. Their stores and lifetimes are unchanged. */
export const settingsSectionRenderers: Record<SettingsSection, (context: SectionContext) => ReactNode> = {
  account: () => <AccountTab />,
  devices: () => <DevicesTab />,
  machines: () => <MachinesSettings showIntroduction={false} />,
  stats: () => <StatsUsageView />,
  general: () => <GeneralTab />,
  notifications: () => <NotificationsSettingsTab />,
  appearance: () => <AppearanceTab />,
  conversations: () => <ConversationsSettingsTab />,
  browser: ({ onOpenProjectPreview, onOpenPortForwarding }) => <BrowserSettingsTab onOpenProjectPreview={onOpenProjectPreview} onOpenPortForwarding={onOpenPortForwarding} />,
  organizations: ({ organizationId, organizationPage, onOpenOrganization }) => <OrganizationsTab organizationId={organizationId} page={organizationPage} onOpenOrganization={onOpenOrganization} />,
  agents: ({ onOpenSkills, row, rowAgent, openRequest }) => <AgentsTab onOpenSkills={onOpenSkills} row={row} rowAgent={rowAgent} openRequest={openRequest} showIntroduction={false} />,
  defaultModels: () => <DefaultModelsSettings />,
  prompts: () => <PromptsSettings />,
  swarm: () => <SwarmTab />,
  orchestrator: () => <OrchestratorTab />,
  environment: ({ onOpenProjectVariables }) => <EnvironmentSettings onOpenProject={onOpenProjectVariables} />,
  securitySandbox: () => <div className="flex flex-col gap-6"><SecuritySandboxSettings /><AgentPermissionsSettings /></div>,
  mcp: () => <McpSettings />,
  localVms: () => <RegisteredSetting setting="localVms.tasks"><section><EnvironmentsTab /></section></RegisteredSetting>,
  transcription: () => <TranscriptionTab />,
  integrations: () => <IntegrationsTab />,
  git: () => <GitSettingsTab />,
  projects: () => <ProjectTemplatesSettings />,
  repositories: ({ projectPath, projectPage }) => <RepositoriesTab projectPath={projectPath} page={projectPage} />,
  storage: () => <div className="flex flex-col gap-6"><MergedCleanupSettings /><StorageTab /></div>,
  shortcuts: () => <ShortcutsTab />,
  experimental: () => <ExperimentalTab />,
  advanced: () => <AdvancedTab />,
  about: ({ row }) => <AboutTab row={row} />,
};
