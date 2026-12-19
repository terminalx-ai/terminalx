import { Alert } from "react-native";
import { CloudApiError, type CloudProvider, type CloudWorkspaceItem } from "@mobile/cloud/api";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { deleteState, launchRefusal, mayManage, stopQuestion, stopState } from "@mobile/cloud/launch";
import { resumeFailure } from "@mobile/cloud/resume";
import type { RowAction } from "./row-actions";

/**
 * What a workspace's manager can do to it from its header's ••• and from a
 * long press on its row (25.06): stop it, start it, delete it. Offered to
 * whoever the server lets do them (the workspace's creator and the
 * organization's owners and admins); for anyone else there is nothing, and
 * the server would refuse them anyway.
 *
 * Stop asks first: the tap is small and its effect is not. Delete opens its
 * own page (`openDelete`), which is where it is confirmed.
 *
 * In the workspace itself, while it runs and the runtime lets this phone
 * start agents (25.10), New conversation and Add agent tab come first: each
 * is given only where it can be done (`start`).
 */
export function workspaceActions({ catalog, item, openDelete, openSettings, openAntigravitySignIn, start }: {
  catalog: CloudCatalog | null;
  item: CloudWorkspaceItem | null | undefined;
  openDelete(): void;
  /** Opens Workspace Settings & Snapshots sheet when the server supports settings or snapshots (PRO-632). */
  openSettings?(): void;
  /** Opens per-workspace Antigravity sign-in (`agy acp --login` on the VM) while running. */
  openAntigravitySignIn?(): void;
  start?: { newConversation?(): void; addTab?(): void };
}): RowAction[] {
  if (!catalog || !item || !mayManage(item.workspace)) return [];
  const { workspace } = item;
  const { orgId, id } = workspace;
  const stopping = stopState(workspace, item.latestOperation);
  const deleting = deleteState(workspace, item.latestOperation) === "deleting";
  const actions: RowAction[] = [];
  if (start?.newConversation && !deleting) actions.push({ name: "new-conversation", label: "New conversation", run: start.newConversation });
  if (start?.addTab && !deleting) actions.push({ name: "add-tab", label: "Add agent tab", run: start.addTab });

  const canSettings = catalog.api?.updatesWorkspaceSettings?.() === true || catalog.api?.listsWorkspaceSnapshots?.() === true;
  if (openSettings && canSettings && !deleting) {
    actions.push({ name: "settings", label: "Workspace settings", run: openSettings });
  }
  if (openAntigravitySignIn && !deleting) {
    actions.push({ name: "antigravity-sign-in", label: "Antigravity sign-in", run: openAntigravitySignIn });
  }

  const refused = (title: string, error: unknown) => {
    const busy = error instanceof CloudApiError && error.refusal === "workspace-busy";
    Alert.alert(busy ? "Not right now" : title, launchRefusal(error).text, [{ text: "OK" }]);
  };
  const stop = () => void catalog.stop(orgId, id).catch((error: unknown) => refused("The workspace was not stopped", error));
  const askStop = async () => {
    // The provider's own billing line is quoted in the question; without it the question still asks.
    const providers = await catalog.api.providers(orgId).catch(() => [] as CloudProvider[]);
    const working = (catalog.workspace(orgId, id)?.runtimeActivity?.activeTurns ?? 0) > 0;
    const { title, message } = stopQuestion(providers.find((provider) => provider.id === workspace.provider) ?? null, working);
    Alert.alert(title, message, working
      ? [{ text: "Stop anyway", style: "destructive", onPress: stop }, { text: "Cancel", style: "cancel" }]
      : [{ text: "Cancel", style: "cancel" }, { text: "Stop", onPress: stop }]);
  };
  const askStart = () => Alert.alert("Start this workspace?", "It is billed to the organization while it runs.", [
    { text: "Cancel", style: "cancel" },
    { text: "Start", onPress: () => void catalog.start(orgId, id).catch((error: unknown) => Alert.alert("The workspace did not start", resumeFailure(error).text, [{ text: "OK" }])) },
  ]);

  if (!deleting) {
    if (stopping === "failed") actions.push({ name: "stop", label: "Retry stop", run: stop });
    else if (workspace.state === "ready" && !stopping) actions.push({ name: "stop", label: "Stop workspace", run: () => void askStop() });
    else if (workspace.state === "suspended") actions.push({ name: "start", label: "Start workspace", run: askStart });
  }

  // PRO-632: Archive / Unarchive lifecycle action gated on server capability flag.
  const canArchive = catalog.api?.archivesWorkspaces?.() === true;
  if (canArchive && !deleting) {
    if (workspace.state === "archived") {
      const unarchive = () =>
        void catalog.api
          .unarchiveWorkspace(orgId, id)
          .then((lifecycle) => catalog.adopt(orgId, lifecycle))
          .catch((error: unknown) => refused("The workspace was not unarchived", error));
      const askUnarchive = () =>
        Alert.alert(
          "Unarchive this workspace?",
          "Restores this workspace to the active list in a stopped state until you explicitly start it.",
          [{ text: "Cancel", style: "cancel" }, { text: "Unarchive", onPress: unarchive }],
        );
      actions.push({ name: "unarchive", label: "Unarchive workspace", run: askUnarchive });
    } else {
      const archive = () =>
        void catalog.api
          .archiveWorkspace(orgId, id)
          .then((lifecycle) => catalog.adopt(orgId, lifecycle))
          .catch((error: unknown) => refused("The workspace was not archived", error));
      const askArchive = () =>
        Alert.alert(
          "Archive this workspace?",
          "Stops compute and moves this workspace out of the active list. Saved encrypted conversations remain readable, and managers can unarchive anytime.",
          [{ text: "Cancel", style: "cancel" }, { text: "Archive", style: "destructive", onPress: archive }],
        );
      actions.push({ name: "archive", label: "Archive workspace", run: askArchive });
    }
  }

  if (!deleting) actions.push({ name: "delete", label: "Delete workspace…", destructive: true, run: openDelete });
  return actions;
}
