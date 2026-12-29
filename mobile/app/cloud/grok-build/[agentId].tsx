import { useCallback, useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";
import { CloudApiError } from "@mobile/cloud/api";
import { useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { TextField } from "@mobile/ui/TextField";
import { useTheme } from "@mobile/ui/theme";
import {
  formatArtifactBytes,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  grokBuildRepoShortName,
  grokBuildStatusLabel,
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
      <Stack.Screen options={{ title: "Grok Build Agent", headerLargeTitle: false }} />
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
    return <EmptyState busy title="Loading agent" detail="Checking status on Grok Build." />;
  }
  if (!agent) {
    return <EmptyState title="Agent not found" detail={error ?? "Could not load this Grok Build agent."} />;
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
    Alert.alert("Archive agent?", "Archived agents can no longer receive follow-up runs.", [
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
          <Text style={[styles.title, { color: palette.ink }]}>
            {agent.name || grokBuildRepoShortName(agent.repository)}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {grokBuildPlatformLabel(agent.platform)} · {grokBuildStatusLabel(agent.status)} · {grokBuildRepoShortName(agent.repository)}
          </Text>
          {agent.pushedBranch ? (
            <Text style={[styles.meta, { color: palette.muted }]}>Branch: {agent.pushedBranch}</Text>
          ) : null}
          <View style={styles.actions}>
            {isSafeHttpsUrl(agent.webUrl) ? (
              <Button label="Open Cloud Desktop" onPress={() => void WebBrowser.openBrowserAsync(agent.webUrl)} />
            ) : null}
            {isSafeHttpsUrl(agent.prUrl) ? (
              <Button label="Open pull request" kind="secondary" onPress={() => void WebBrowser.openBrowserAsync(agent.prUrl!)} />
            ) : null}
            {agent.canManage && active ? (
              <Button label="Cancel run" kind="secondary" disabled={busy !== null} onPress={() => void handleCancel()} />
            ) : null}
            {agent.canManage && !archived ? (
              <Button label="Archive" kind="danger" disabled={busy !== null} onPress={handleArchive} />
            ) : null}
          </View>
        </View>
      </Card>

      {latestRun?.result ? (
        <Card>
          <View style={styles.section}>
            <Text style={[styles.heading, { color: palette.ink }]}>Latest output</Text>
            <Text style={[styles.body, { color: palette.ink }]}>{latestRun.result}</Text>
          </View>
        </Card>
      ) : null}

      <Card>
        <View style={styles.section}>
          <Text style={[styles.heading, { color: palette.ink }]}>Artifacts ({artifacts.length})</Text>
          {artifacts.length === 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>No recordings or screenshots yet.</Text>
          ) : (
            artifacts.map((artifact) => (
              <View key={artifact.path} style={styles.artifactRow}>
                <View style={styles.artifactMeta}>
                  <Text numberOfLines={2} ellipsizeMode="middle" style={[styles.body, { color: palette.ink }]}>
                    {artifact.path}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>{formatArtifactBytes(artifact.sizeBytes)}</Text>
                </View>
                <Button
                  label="Open"
                  kind="secondary"
                  size="small"
                  disabled={busy !== null}
                  onPress={() => void handleOpenArtifact(artifact.path)}
                />
              </View>
            ))
          )}
        </View>
      </Card>

      {agent.canManage && !archived ? (
        <Card>
          <View style={styles.section}>
            <TextField
              label="Follow-up prompt"
              placeholder={active ? "Wait for the current run to finish…" : "Send a follow-up task"}
              value={followUp}
              onChangeText={setFollowUp}
              disabled={active || busy !== null}
              multiline
            />
            <Button
              label={busy === "followup" ? "Sending…" : "Send follow-up"}
              disabled={active || !followUp.trim() || busy !== null}
              onPress={() => void handleFollowUp()}
            />
          </View>
        </Card>
      ) : null}
      </Screen>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  section: { padding: 14, gap: 10 },
  title: { fontSize: 17, fontWeight: "600" },
  heading: { fontSize: 15, fontWeight: "600" },
  body: { fontSize: 14, lineHeight: 20 },
  meta: { fontSize: 13 },
  actions: { gap: 8, marginTop: 4 },
  artifactRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  artifactMeta: { flex: 1, minWidth: 0 },
});
