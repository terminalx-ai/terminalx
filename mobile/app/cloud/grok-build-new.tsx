import { typography } from "@mobile/ui/typography";
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import { CloudApiError } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { TitleWithOrganization } from "@mobile/ui/compute";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, EmptyState, Screen } from "@mobile/ui/primitives";
import { TextField } from "@mobile/ui/TextField";
import { switchColors } from "@mobile/ui/switch-colors";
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
          title: "New Grok Build agent",
          headerLargeTitle: false,
          headerTitle: () => <TitleWithOrganization title="New Grok Build agent" organization={resolvedOrg?.name ?? null} />,
        }}
      />
      {catalog && resolvedOrg ? (
        <LaunchBody catalog={catalog} orgId={resolvedOrg.orgId} />
      ) : (
        <EmptyState title="Sign in required" detail="Sign in to TerminalX to start a Grok Build agent." />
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
      <TextField
        label="Task"
        placeholder="Run the end-to-end tests, check every feature, and record a video."
        helper="It works on one task on its own VM. Grok Build bills the run to the connected account."
        error={prompt.trim() ? validation.prompt : undefined}
        value={prompt}
        onChangeText={setPrompt}
        multiline
        testID="grok-build-mobile-prompt"
      />

      <View style={styles.field}>
        <Text style={[styles.label, { color: palette.ink }]}>Operating system</Text>
        <View style={styles.choices} accessibilityRole="radiogroup" accessibilityLabel="Operating system">
          {GROK_BUILD_PLATFORMS.map((id) => (
            <Choice
              key={id}
              label={grokBuildPlatformLabel(id)}
              selected={platform === id}
              onPress={() => setPlatform(id)}
              testID={`grok-build-mobile-os-${id}`}
            />
          ))}
        </View>
        {branchSupported ? null : (
          <Text style={[styles.hint, { color: palette.muted }]}>{grokBuildPlatformLabel(platform)} VMs are in beta.</Text>
        )}
      </View>

      <TextField
        label="GitHub repository"
        placeholder="https://github.com/owner/repo"
        error={repository.trim() ? validation.repository : undefined}
        value={repository}
        onChangeText={setRepository}
        autoCapitalize="none"
        autoCorrect={false}
        testID="grok-build-mobile-repo"
      />

      <TextField
        label="Starting branch (optional)"
        placeholder="Default branch"
        helper={branchSupported ? undefined : `${grokBuildPlatformLabel(platform)} VMs always start from the default branch.`}
        error={branchSupported ? validation.branch : undefined}
        value={branchSupported ? branch : ""}
        onChangeText={setBranch}
        disabled={!branchSupported}
        autoCapitalize="none"
        autoCorrect={false}
        testID="grok-build-mobile-branch"
      />

      {models.length > 0 ? (
        <View style={styles.field}>
          <Text style={[styles.label, { color: palette.ink }]}>Model</Text>
          <View style={styles.choices} accessibilityRole="radiogroup" accessibilityLabel="Model">
            <Choice label="Chosen by Grok Build" selected={!model} onPress={() => setModel("")} />
            {models.slice(0, 6).map((item) => (
              <Choice key={item.id} label={item.displayName || item.id} selected={model === item.id} onPress={() => setModel(item.id)} />
            ))}
          </View>
        </View>
      ) : null}

      <View style={styles.switchRow}>
        <Text style={[styles.switchLabel, { color: palette.ink }]}>Open a pull request when the agent finishes</Text>
        <Switch
          accessibilityLabel="Open a pull request when the agent finishes"
          value={autoCreatePr}
          onValueChange={setAutoCreatePr}
          {...switchColors(palette, autoCreatePr)}
        />
      </View>

      {error ? (
        <Notice tone="danger" title={retrySameKey ? "It is not certain that the agent started" : "The agent did not start"} text={error} />
      ) : null}

      <Button
        label={retrySameKey ? "Try again" : `Start on ${grokBuildPlatformLabel(platform)}`}
        busy={submitting}
        disabled={!canLaunch}
        onPress={() => void handleLaunch()}
        testID="grok-build-mobile-launch-btn"
      />
      </Screen>
    </KeyboardAvoidingView>
  );
}

/** One of a few to choose from. */
function Choice({ label, selected, onPress, testID }: { label: string; selected: boolean; onPress(): void; testID?: string }) {
  const { palette } = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, checked: selected }}
      onPress={onPress}
      testID={testID}
      hitSlop={4}
      style={({ pressed }) => [
        styles.choice,
        { backgroundColor: selected ? palette.accent : palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
      ]}
    >
      <Text style={[styles.choiceText, { color: selected ? palette.accentInk : palette.ink }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  field: { gap: 8 },
  label: { ...typography.body, fontWeight: "600", marginLeft: 4 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { minHeight: 40, justifyContent: "center", borderRadius: 10, paddingHorizontal: 14, paddingVertical: 8 },
  choiceText: { ...typography.body, fontWeight: "500" },
  hint: { ...typography.support, marginLeft: 4 },
  switchRow: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, marginHorizontal: 4 },
  switchLabel: { flex: 1, ...typography.body },
});
