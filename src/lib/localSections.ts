import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { errorMessage, invoke } from "@/lib/api";
import { groupSidebarItems } from "@/lib/sidebarSections";
import type { SessionEntry } from "@/types/session";

export type WorkstreamState = "active" | "paused" | "completed" | "queued";

export interface WorkstreamMeta {
  priority?: number | null;
  previousPriority?: number | null;
  priorityBasis?: string | null;
  priorityUpdatedAt?: string | null;
  managerSessionIds: string[];
  state: WorkstreamState;
  compactSidebar: boolean;
  quotaShareTarget?: number | null;
}

export interface LocalSection {
  id: string;
  name: string;
  emoji?: string | null;
  sessions: string[];
  workstream?: WorkstreamMeta | null;
}

export interface LocalSectionState { revision: number; sections: LocalSection[] }

export interface AgentSidebarEdit {
  editId: string;
  actorSessionId?: string | null;
  actorLabel: string;
  summary: string;
  revertible?: boolean;
}

export interface SectionsChangedPayload {
  state: LocalSectionState;
  edit?: AgentSidebarEdit | null;
}

export type LocalSectionEdit =
  | { kind: "create"; name: string; emoji: string | null; sessionIds?: string[] }
  | { kind: "rename"; id: string; name: string }
  | { kind: "emoji"; id: string; emoji: string | null }
  | { kind: "delete"; id: string }
  | { kind: "reorder"; id: string; by: -1 | 1 }
  | { kind: "move"; sessionIds: string[]; sectionId: string | null }
  | { kind: "setPriority"; id: string; priority: number | null; basis?: string | null }
  | { kind: "setManagers"; id: string; managerSessionIds: string[] }
  | { kind: "addManager"; id: string; sessionId: string }
  | { kind: "removeManager"; id: string; sessionId: string }
  | { kind: "setState"; id: string; state: WorkstreamState }
  | { kind: "setCompact"; id: string; compactSidebar: boolean }
  | { kind: "setQuotaShare"; id: string; quotaShareTarget: number | null }
  | { kind: "revert"; editId: string };

type SectionDialog = { kind: "create"; sessionIds?: string[] } | { kind: "rename" | "emoji" | "delete"; section: LocalSection };
let state: LocalSectionState & {
  error: string | null;
  dialog: SectionDialog | null;
  lastAgentEdit: { editId: string; actorLabel: string; summary: string } | null;
} = { revision: 0, sections: [], error: null, dialog: null, lastAgentEdit: null };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function set(patch: Partial<typeof state>) { state = { ...state, ...patch }; for (const listener of listeners) listener(); }
export const getLocalSections = () => state;
function receive(saved: LocalSectionState) {
  // A delayed read or another window's earlier event must not undo a newer edit.
  if (saved && saved.revision >= state.revision) set({ ...saved, error: null });
}
export async function refreshLocalSections() { receive(await invoke<LocalSectionState>("local_sections")); }
let booting: Promise<void> | undefined;
export function bootLocalSections(): Promise<void> {
  return booting ??= (async () => {
    try {
      await listen<LocalSectionState>("local_sections_changed", ({ payload }) => receive(payload));
      await listen<SectionsChangedPayload>("sections_changed", ({ payload }) => {
        if (!payload) return;
        if (payload.state) receive(payload.state);
        if (payload.edit && payload.edit.revertible !== false) {
          set({
            lastAgentEdit: {
              editId: payload.edit.editId,
              actorLabel: payload.edit.actorLabel,
              summary: payload.edit.summary,
            },
          });
        } else if (payload.edit && payload.edit.revertible === false && state.lastAgentEdit?.editId === payload.edit.editId) {
          set({ lastAgentEdit: null });
        }
      });
      for (const event of ["session_created", "session_deleted", "local_runtime_reattached"]) {
        await listen(event, () => { void refreshLocalSections().catch((cause) => set({ error: errorMessage(cause) })); });
      }
    } catch { /* A window outside Tauri has no event stream; still try the saved layout. */ }
    try { await refreshLocalSections(); } catch (cause) { set({ error: errorMessage(cause) }); }
  })();
}
export function useLocalSections() {
  useEffect(() => { void bootLocalSections(); }, []);
  return useSyncExternalStore(subscribe, getLocalSections, getLocalSections);
}
export async function editLocalSection(edit: LocalSectionEdit) {
  const saved = await invoke<LocalSectionState>("edit_local_section", { edit });
  receive(saved);
  return saved;
}
/** Report failed menu actions in the sidebar; dialogs keep their own inline error. */
export function runSectionEdit(edit: LocalSectionEdit) {
  void editLocalSection(edit).catch((cause) => set({ error: errorMessage(cause) }));
}
export async function undoAgentSidebarEdit(editId: string) {
  try {
    const saved = await editLocalSection({ kind: "revert", editId });
    if (state.lastAgentEdit?.editId === editId) set({ lastAgentEdit: null });
    return saved;
  } catch (cause) {
    set({ error: errorMessage(cause) });
    throw cause;
  }
}
export function dismissAgentSidebarEdit() {
  set({ lastAgentEdit: null });
}
export function openSectionDialog(dialog: SectionDialog) { set({ dialog }); }
export function closeSectionDialog() { set({ dialog: null }); }
export function groupLocalSessions(sessions: readonly SessionEntry[], sections: readonly LocalSection[]) {
  return groupSidebarItems(sessions, sections, (session) => session.id, (section) => section.sessions);
}
