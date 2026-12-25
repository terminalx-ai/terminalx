import { Channel, Resource } from "@tauri-apps/api/core";
import { invoke } from "./api";
import type { Configuration, ConfigurationLayer } from "@/types/configuration";
import type { SettingsFileLayer } from "@/types/settingsSources";
export type { Configuration, ConfigurationLayer } from "@/types/configuration";
export interface CodexProjectLeftOut {
  files: string[];
  approvable: boolean;
}
export const configuration = {
  watch: async (projectPath: string | null, changed: () => void): Promise<() => void> => {
    const channel = new Channel<null>();
    channel.onmessage = changed;
    const resource = new Resource(await invoke<number>("configuration_watch", { projectPath, onChange: channel }));
    return () => { channel.onmessage = () => {}; void resource.close().catch(() => {}); };
  },
  resolve: (projectPath: string | null) => invoke<Configuration>("configuration_resolve", { projectPath }),
  write: (projectPath: string | null, layer: ConfigurationLayer, key: string, value: unknown) => invoke<void>("configuration_write", { projectPath, layer, key, value }),
  review: (projectPath: string) => invoke<boolean>("configuration_review", { projectPath }),
  /** What a project brings along for Codex and this chat leaves out until a person approves it; null when nothing is. */
  codexLeftOut: (sessionId: string, tabId: string) => invoke<CodexProjectLeftOut | null>("codex_project_left_out", { sessionId, tabId }),
  /** Asks in a native window; true once those settings are used from the chat's next start on. */
  codexReview: (sessionId: string, tabId: string) => invoke<boolean>("codex_project_review", { sessionId, tabId }),
  /** PRO-140: every settings file the project resolves, highest first (user and defaults without a project). */
  files: (projectPath: string | null) => invoke<SettingsFileLayer[]>("settings_files_list", { projectPath }),
  /** Open a settings file in its default app, or in one of the editors native code allows. */
  openFile: (path: string, editor: SettingsEditor | null = null) => invoke<void>("open_settings_file", { path, editor }),
};
/** The editors native code may open a settings file in (open_settings_file's fixed list). */
export type SettingsEditor = "cursor" | "vscode" | "zed";
export const layerLabels: Record<ConfigurationLayer, string> = { defaults: "Default", user: "User", repositoryShared: "Repository shared", repositoryLocal: "Repository local", managed: "Managed" };
