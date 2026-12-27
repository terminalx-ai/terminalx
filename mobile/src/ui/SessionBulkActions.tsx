import { StyleSheet, Text, View } from "react-native";
import { isQuick } from "@mobile/data/session-list";
import type { useSessionLifecycleSelection } from "@mobile/data/use-session-lifecycle-selection";
import { Button } from "./primitives";
import { GuardedDeleteModal } from "./lifecycle/GuardedDeleteModal";
import { useTheme } from "./theme";

export function SessionBulkActions({ selection, count, hostName }: {
  selection: ReturnType<typeof useSessionLifecycleSelection>;
  count: number;
  hostName: string;
}) {
  const { palette } = useTheme();
  const flow = selection.deleteFlow;
  // Selecting begins in the list's menu; with nothing selected and nothing to report, nothing is drawn.
  if (!selection.selecting && !selection.report && !flow) return null;
  return <View style={styles.container}>
    {selection.selecting ? <>
      <View style={styles.actions}>
        <Text accessibilityLiveRegion="polite" testID="selected-session-count" style={{ color: palette.ink }}>{selection.selected.length} selected</Text>
        <Button label="Select all shown" size="small" kind="secondary" disabled={selection.busy || !count} onPress={selection.selectAll} />
        <Button label="Done" accessibilityLabel="Done selecting sessions" size="small" kind="secondary" disabled={selection.busy} onPress={selection.finish} />
      </View>
      <View style={styles.actions}>
        <Button testID="bulk-archive-sessions" label="Archive" accessibilityLabel="Archive selected sessions" size="small" kind="secondary"
          disabled={selection.busy || !selection.selected.some((row) => !row.archived)} onPress={() => { void selection.archive(true); }} />
        <Button testID="bulk-restore-sessions" label="Restore" accessibilityLabel="Restore selected sessions" size="small" kind="secondary"
          disabled={selection.busy || !selection.selected.some((row) => row.archived)} onPress={() => { void selection.archive(false); }} />
        <Button testID="bulk-delete-sessions" label="Delete…" accessibilityLabel="Review deletion of selected sessions" size="small" kind="danger"
          disabled={selection.busy || !selection.selected.length} onPress={selection.startDelete} />
      </View>
      <Text style={{ color: palette.muted }}>Review each deletion separately. Project workspaces are kept. Quick chat scratch files are deleted.</Text>
    </> : null}
    {selection.report ? <Text testID="bulk-session-result" accessibilityLiveRegion="polite" style={{ color: palette.ink }}>{selection.report}</Text> : null}
    <GuardedDeleteModal
      key={flow?.row.session.id ?? "none"}
      visible={flow !== null}
      sessionTitle={flow?.row.title ?? ""}
      quickChat={!!flow && isQuick(flow.row.session)}
      branch={flow?.row.branch ?? null}
      project={flow?.row.session.project ?? ""}
      hostName={hostName}
      loadingPreflight={flow?.loading ?? false}
      preflight={flow?.preflight ?? null}
      preflightError={flow && !flow.preflight ? flow.error : null}
      deleting={flow?.deleting ?? false}
      deleteError={flow?.preflight ? flow.error : null}
      onConfirm={(options) => { void selection.confirmDelete(options); }}
      onRetryPreflight={selection.retryPreflight}
      onSkip={selection.skipDelete}
      onClose={selection.cancelDelete}
    />
  </View>;
}

const styles = StyleSheet.create({
  container: { gap: 8, alignItems: "flex-start" },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
});
