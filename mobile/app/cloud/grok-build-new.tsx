import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import { CloudApiError } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { TitleWithOrganization } from "@mobile/ui/compute";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { TextField } from "@mobile/ui/TextField";
import { useTheme } from "@mobile/ui/theme";
import {
  GROK_BUILD_PLATFORMS,
  grokBuildErrorMessage,
  grokBuildPlatformLabel,
  normalizeGrokBuildRepository,
  validateGrokBuildLaunch,
  type GrokBuildModel,
  type GrokBuildPlatform,
} from "@terminalx/portable/grokBuild";

export default function GrokBuildNewAgentScreen() {
  const { orgId } = useLocalSearchParams<{ orgId?: string }>();
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  const resolvedOrg =
    snapshot.organizations.find((entry) => entry.organization.orgId === orgId)?.organization ??
    snapshot.organizations[0]?.organization ??
    null;

  return (
    <>
      <Stack.Screen
        options={{
          title: "Launch Grok Build",
          headerLargeTitle: false,
          headerTitle: () => <TitleWithOrganization title="Launch Grok Build" organization={resolvedOrg?.name ?? null} />,
        }}
      />
      {catalog && resolvedOrg ? (
        <LaunchBody catalog={catalog} orgId={resolvedOrg.orgId} />
      ) : (
        <EmptyState title="Sign in required" detail="Sign in to TerminalX to launch a Grok Build cloud agent." />
      )}
    </>
  );
}

function LaunchBody({ catalog, orgId }: { catalog: CloudCatalog; orgId: string }) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [platform, setPlatform] = useState<GrokBuildPlatform>("ubuntu");
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<GrokBuildModel[]>([]);
  const [prompt, setPrompt] = useState("");
  const [autoCreatePr, setAutoCreatePr] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrySameKey, setRetrySameKey] = useState(false);
  const idempotencyKeyRef = useRef(`gb-${Crypto.randomUUID()}`);
  const signatureRef = useRef("");

  useEffect(() => {
    let live = true;
    void catalog.api
      .grokBuildModels(orgId)
      .then((list) => {
        if (live) setModels(list);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [catalog.api, orgId]);

  const branchSupported = platform === "ubuntu";
  const validation = useMemo(
    () =>
      validateGrokBuildLaunch({
        repository,
        platform,
        branch: branchSupported ? branch : null,
        prompt,
      }),
    [repository, platform, branchSupported, branch, prompt],
  );
  const canLaunch = !submitting && Object.keys(validation).length === 0;

  const handleLaunch = async () => {
    if (!canLaunch) return;
    const normalizedRepo = normalizeGrokBuildRepository(repository);
    if (!normalizedRepo) return;

    const payload = {
      repository: normalizedRepo,
      platform,
      prompt: prompt.trim(),
      branch: branchSupported && branch.trim() ? branch.trim() : null,
      model: model || null,
      autoCreatePr,
    };
    const sig = JSON.stringify(payload);
    if (signatureRef.current && signatureRef.current !== sig) {
      idempotencyKeyRef.current = `gb-${Crypto.randomUUID()}`;
      setRetrySameKey(false);
    }
    signatureRef.current = sig;

    setSubmitting(true);
    setError(null);
    try {
      const launched = await catalog.api.grokBuildLaunchAgent(orgId, idempotencyKeyRef.current, payload);
      setRetrySameKey(false);
      router.replace({
        pathname: "/cloud/grok-build/[agentId]",
        params: { orgId, agentId: launched.agent.id },
      });
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      const status = failure instanceof CloudApiError ? failure.status : null;
      // Keep the same Idempotency-Key when the outcome is ambiguous (network
      // timeout/drop where status is null, or 502/503/504 gateway failures) so
      // retrying does not launch and bill a duplicate cloud VM.
      const keepKey = status === null || status === 502 || status === 503 || status === 504;
      setRetrySameKey(keepKey);
      if (!keepKey) {
        idempotencyKeyRef.current = `gb-${Crypto.randomUUID()}`;
      }
      setError(grokBuildErrorMessage(code));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: palette.page }]}
      behavior={keyboardAvoidingBehavior()}
      keyboardVerticalOffset={insets.top + 44}
    >
      <Screen testID="grok-build-new-screen">
      {error ? <Notice tone="danger" text={error} /> : null}

      <Card>
        <View style={styles.section}>
          <Text style={[styles.label, { color: palette.ink }]}>Operating system</Text>
          <View style={styles.osRow}>
            {GROK_BUILD_PLATFORMS.map((id) => {
              const selected = platform === id;
              return (
                <Pressable
                  key={id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  onPress={() => setPlatform(id)}
                  testID={`grok-build-mobile-os-${id}`}
                  style={[
                    styles.osPill,
                    {
                      borderColor: selected ? palette.accent : palette.border,
                      backgroundColor: selected ? palette.raised : palette.card,
                    },
                  ]}
                >
                  <Text style={[styles.osLabel, { color: palette.ink }]}>{grokBuildPlatformLabel(id)}</Text>
                  <Text style={[styles.osSub, { color: palette.muted }]}>{id === "ubuntu" ? "Standard" : "Beta"}</Text>
                </Pressable>
              );
            })}
          </View>

          <TextField
            label="GitHub repository"
            placeholder="https://github.com/owner/repo"
            value={repository}
            onChangeText={setRepository}
            autoCapitalize="none"
            autoCorrect={false}
            testID="grok-build-mobile-repo"
          />

          <TextField
            label="Starting branch (optional)"
            placeholder={branchSupported ? "Default branch" : "Default branch (Ubuntu only)"}
            value={branchSupported ? branch : ""}
            onChangeText={setBranch}
            disabled={!branchSupported}
            autoCapitalize="none"
            autoCorrect={false}
            testID="grok-build-mobile-branch"
          />
          {!branchSupported ? (
            <Text style={[styles.hint, { color: palette.muted }]}>
              {grokBuildPlatformLabel(platform)} launches use the repository's default branch.
            </Text>
          ) : null}

          {models.length > 0 ? (
            <View style={styles.modelWrap}>
              <Text style={[styles.label, { color: palette.ink }]}>Model</Text>
              <View style={styles.modelPills}>
                <Pressable
                  onPress={() => setModel("")}
                  style={[
                    styles.modelChip,
                    { borderColor: !model ? palette.accent : palette.border, backgroundColor: !model ? palette.raised : palette.card },
                  ]}
                >
                  <Text style={[styles.modelText, { color: palette.ink }]}>Auto</Text>
                </Pressable>
                {models.slice(0, 6).map((item) => {
                  const selected = model === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      onPress={() => setModel(item.id)}
                      style={[
                        styles.modelChip,
                        { borderColor: selected ? palette.accent : palette.border, backgroundColor: selected ? palette.raised : palette.card },
                      ]}
                    >
                      <Text style={[styles.modelText, { color: palette.ink }]}>{item.displayName || item.id}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <TextField
            label="Task prompt"
            placeholder="Run end-to-end tests and record a video."
            value={prompt}
            onChangeText={setPrompt}
            multiline
            testID="grok-build-mobile-prompt"
          />

          <View style={styles.switchRow}>
            <Text style={[styles.switchLabel, { color: palette.ink }]}>Auto-create pull request</Text>
            <Switch
              accessibilityLabel="Auto-create pull request"
              value={autoCreatePr}
              onValueChange={setAutoCreatePr}
              trackColor={{ false: palette.selected, true: palette.accent }}
              thumbColor={Platform.OS === "android" ? (autoCreatePr ? palette.accentInk : palette.ink) : undefined}
            />
          </View>
        </View>
      </Card>

      <Button
        label={submitting ? "Launching…" : retrySameKey ? "Retry launch" : `Launch on ${grokBuildPlatformLabel(platform)}`}
        disabled={!canLaunch}
        onPress={() => void handleLaunch()}
        testID="grok-build-mobile-launch-btn"
      />
      </Screen>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  section: { padding: 14, gap: 12 },
  label: { fontSize: 14, fontWeight: "600" },
  osRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  osPill: { flex: 1, minWidth: 96, borderWidth: 1, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 10 },
  osLabel: { fontSize: 14, fontWeight: "600" },
  osSub: { fontSize: 11, marginTop: 2 },
  hint: { fontSize: 12 },
  modelWrap: { gap: 6 },
  modelPills: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  modelChip: { minHeight: 38, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, justifyContent: "center" },
  modelText: { fontSize: 12 },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  switchLabel: { flex: 1, minWidth: 0, fontSize: 14 },
});
