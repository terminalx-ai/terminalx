import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";
import { CloudApiError } from "@mobile/cloud/api";
import { useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { GrokBuildStatusWord } from "@mobile/ui/GrokBuildStatusWord";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen, SectionTitle } from "@mobile/ui/primitives";
import { TextField } from "@mobile/ui/TextField";
import { useTheme } from "@mobile/ui/theme";
import {
  formatArtifactBytes,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  isGrokBuildActiveStatus,
  isSafeHttpsUrl,
  type GrokBuildAgent,
  type GrokBuildArtifact,
  type GrokBuildRun,
} from "@terminalx/portable/grokBuild";

export default function GrokBuildAgentDetailScreen() {
  const { orgId, agentId } = useLocalSearchParams<{ orgId: string; agentId: string }>();
  const catalog = useCloudCatalog();

  return (
    <>
      <Stack.Screen options={{ title: "Grok Build agent", headerLargeTitle: false }} />
      {catalog && orgId && agentId ? (
        <AgentBody catalog={catalog} orgId={orgId} agentId={agentId} />
      ) : (
        <EmptyState title="Agent unavailable" detail="Sign in and open the agent again." />
      )}
    </>
  );
}

function AgentBody({ catalog, orgId, agentId }: { catalog: CloudCatalog; orgId: string; agentId: string }) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [agent, setAgent] = useState<GrokBuildAgent | null>(null);
  const [latestRun, setLatestRun] = useState<GrokBuildRun | null>(null);
  const [artifacts, setArtifacts] = useState<GrokBuildArtifact[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [followUp, setFollowUp] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [detail, arts] = await Promise.all([
        catalog.api.grokBuildAgent(orgId, agentId),
        catalog.api.grokBuildArtifacts(orgId, agentId).catch(() => []),
      ]);
      setAgent(detail.agent);
      setLatestRun(detail.latestRun);
      setArtifacts(arts);
      setError(null);
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setLoading(false);
    }
  }, [catalog.api, orgId, agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = Boolean(agent && isGrokBuildActiveStatus(agent.status));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      void load();
    }, 6_000);
    return () => clearInterval(timer);
  }, [active, load]);

  if (loading && !agent) {
    return <EmptyState busy title="Loading agent" detail="Reading how it stands on Grok Build." />;
  }
  if (!agent) {
    return (
      <EmptyState
        title="The agent could not be opened"
        detail={error ?? "Grok Build did not answer."}
        action={<Button label="Try again" kind="secondary" onPress={() => { setLoading(true); void load(); }} />}
      />
    );
  }

  const archived = agent.status === "archived";

  const handleFollowUp = async () => {
    const prompt = followUp.trim();
    if (!prompt || busy) return;
    setBusy("followup");
    setError(null);
    try {
      const res = await catalog.api.grokBuildSendFollowUp(orgId, agentId, { prompt });
      setAgent(res.agent);
      setLatestRun(res.run);
      setFollowUp("");
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy("cancel");
    setError(null);
    try {
      const res = await catalog.api.grokBuildCancelAgent(orgId, agentId);
      setAgent(res.agent);
      if (res.run) setLatestRun(res.run);
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setBusy(null);
    }
  };

  const handleArchive = () => {
    if (busy) return;
    Alert.alert("Archive this agent?", "It can no longer be given follow-ups. Its result and artifacts stay.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Archive",
        style: "destructive",
        onPress: () => {
          setBusy("archive");
          void catalog.api
            .grokBuildArchiveAgent(orgId, agentId)
            .then((res) => setAgent(res.agent))
            .catch((failure) => {
              const code = failure instanceof CloudApiError ? failure.code : null;
              setError(grokBuildErrorMessage(code));
            })
            .finally(() => setBusy(null));
        },
      },
    ]);
  };

  const handleOpenArtifact = async (path: string) => {
    if (busy) return;
    setBusy(path);
    try {
      const download = await catalog.api.grokBuildArtifactDownload(orgId, agentId, path);
      if (!isSafeHttpsUrl(download.url)) {
        setError(grokBuildErrorMessage("cloud_provider_invalid_response"));
        return;
      }
      await WebBrowser.openBrowserAsync(download.url);
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setBusy(null);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: palette.page }]}
      behavior={keyboardAvoidingBehavior()}
      keyboardVerticalOffset={insets.top + 44}
    >
      <Screen testID="grok-build-detail-screen">
      {error ? <Notice tone="danger" text={error} /> : null}

      <Card>
        <View style={styles.section}>
          <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
            {agent.name || grokBuildRepoShortName(agent.repository)}
          </Text>
          <GrokBuildStatusWord status={agent.status} />
          <Text style={[styles.meta, { color: palette.muted }]}>
            {[grokBuildPlatformLabel(agent.platform), grokBuildRepoShortName(agent.repository), agent.pushedBranch].filter(Boolean).join(" · ")}
          </Text>
          <View style={styles.actions}>
            {isSafeHttpsUrl(agent.webUrl) ? (
              <Button label="Open desktop" kind="secondary" onPress={() => void WebBrowser.openBrowserAsync(agent.webUrl)} />
            ) : null}
            {isSafeHttpsUrl(agent.prUrl) ? (
              <Button label="Open pull request" kind="secondary" onPress={() => void WebBrowser.openBrowserAsync(agent.prUrl!)} />
            ) : null}
            {agent.canManage && active ? (
              <Button label="Cancel run" kind="plain" busy={busy === "cancel"} disabled={busy !== null} onPress={() => void handleCancel()} />
            ) : null}
          </View>
        </View>
      </Card>

      {latestRun ? (
        <>
          <SectionTitle>Result</SectionTitle>
          <Text selectable style={[styles.result, { color: latestRun.result ? palette.ink : palette.muted }]}>
            {latestRun.result || (active ? "The result appears here when this run has finished." : "The agent left no summary of this run.")}
          </Text>
        </>
      ) : null}

      <SectionTitle>Artifacts</SectionTitle>
      {artifacts.length === 0 ? (
        <Text style={[styles.note, { color: palette.muted }]}>Recordings, screenshots and logs the agent saves appear here.</Text>
      ) : (
        <Card>
          {artifacts.map((artifact, index) => (
            <View
              key={artifact.path}
              style={[styles.artifactRow, index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null]}
            >
              <View style={styles.artifactMeta}>
                <Text numberOfLines={2} ellipsizeMode="middle" style={[styles.artifactPath, { color: palette.ink }]}>{artifact.path}</Text>
                <Text style={[styles.meta, { color: palette.muted }]}>{formatArtifactBytes(artifact.sizeBytes)}</Text>
              </View>
              <Button
                label="Open"
                accessibilityLabel={`Open ${artifact.path}`}
                kind="secondary"
                size="small"
                busy={busy === artifact.path}
                disabled={busy !== null}
                onPress={() => void handleOpenArtifact(artifact.path)}
              />
            </View>
          ))}
        </Card>
      )}

      {agent.canManage && !archived ? (
        <>
          <View style={styles.followUp}>
            <TextField
              label="Follow-up"
              placeholder="What should it do next?"
              helper={active ? "You can send a follow-up when this run has finished." : undefined}
              value={followUp}
              onChangeText={setFollowUp}
              disabled={active || busy !== null}
              multiline
            />
            <Button
              label="Send"
              accessibilityLabel="Send follow-up"
              busy={busy === "followup"}
              disabled={active || !followUp.trim() || busy !== null}
              onPress={() => void handleFollowUp()}
            />
          </View>
          <Button label="Archive…" kind="danger" busy={busy === "archive"} disabled={busy !== null} onPress={handleArchive} style={styles.archive} />
        </>
      ) : null}
      </Screen>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  section: { padding: 14, gap: 6 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  result: { ...typography.body, marginHorizontal: 4 },
  note: { ...typography.support, marginHorizontal: 4 },
  meta: { ...typography.support },
  actions: { gap: 8, marginTop: 8 },
  artifactRow: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 10 },
  artifactMeta: { flex: 1, minWidth: 0, gap: 1 },
  artifactPath: { ...typography.code },
  followUp: { gap: 10, marginTop: 14 },
  archive: { marginTop: 14 },
});
