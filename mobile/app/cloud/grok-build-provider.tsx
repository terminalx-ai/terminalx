import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";
import { CloudApiError } from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { TitleWithOrganization } from "@mobile/ui/compute";
import { ConsentRow } from "@mobile/ui/ConsentRow";
import { FactRows } from "@mobile/ui/FactRows";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { StateWord } from "@mobile/ui/page";
import { Button, Card, EmptyState, Screen } from "@mobile/ui/primitives";
import { TextField, type TextFieldHandle } from "@mobile/ui/TextField";
import { useTheme } from "@mobile/ui/theme";
import {
  GROK_BUILD_API_KEY_HELP_URL,
  GROK_BUILD_DISCLOSURE_VERSION,
  grokBuildErrorMessage,
  isSafeHttpsUrl,
  type GrokBuildProviderSummary,
} from "@terminalx/portable/grokBuild";

/**
 * Connect, check, replace or disconnect an organization's Grok Build API key. The key is cleared from component state immediately on
 * submit and never retained after the request completes.
 */
export default function GrokBuildProviderScreen() {
  const { orgId } = useLocalSearchParams<{ orgId: string }>();
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  const organization = snapshot.organizations.find((entry) => entry.organization.orgId === orgId)?.organization.name ?? null;

  return (
    <>
      <Stack.Screen
        options={{
          title: "Grok Build",
          headerLargeTitle: false,
          headerTitle: () => <TitleWithOrganization title="Grok Build" organization={organization} />,
        }}
      />
      {catalog && orgId ? (
        <ProviderBody catalog={catalog} orgId={orgId} />
      ) : (
        <EmptyState title="Grok Build unavailable" detail="Sign in, then open the organization again." />
      )}
    </>
  );
}

function ProviderBody({ catalog, orgId }: { catalog: CloudCatalog; orgId: string }) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [provider, setProvider] = useState<GrokBuildProviderSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"connect" | "revalidate" | "disconnect" | null>(null);
  const keyFieldRef = useRef<TextFieldHandle>(null);
  const [keyFilled, setKeyFilled] = useState(false);
  const [billingAccepted, setBillingAccepted] = useState(false);
  const [orgUseAccepted, setOrgUseAccepted] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setProvider(await catalog.api.grokBuildProvider(orgId));
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setLoading(false);
    }
  }, [catalog.api, orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading && !provider) {
    return <EmptyState busy title="Reading Grok Build" detail="Checking the organization's key." />;
  }

  const connected = provider?.availability === "available";
  const needsAttention = provider?.availability === "attention-required";
  const connection = provider?.connection;
  const showForm = Boolean(provider?.canManage && (!connected || replacing));
  const rawHelpUrl = provider?.credentialFields?.[0]?.helpUrl;
  const helpUrl = isSafeHttpsUrl(rawHelpUrl) ? rawHelpUrl : GROK_BUILD_API_KEY_HELP_URL;

  const handleConnect = async () => {
    const key = keyFieldRef.current?.read().trim() ?? "";
    if (!key || !billingAccepted || !orgUseAccepted || busy) return;
    keyFieldRef.current?.clear();
    setKeyFilled(false);
    setBusy("connect");
    setError(null);
    setNotice(null);
    try {
      const updated = await catalog.api.grokBuildConnect(orgId, key, {
        version: GROK_BUILD_DISCLOSURE_VERSION,
        providerBillingAccepted: billingAccepted,
        organizationUseAccepted: orgUseAccepted,
      });
      setProvider(updated);
      setReplacing(false);
      setNotice("The key works and is connected.");
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setBusy(null);
    }
  };

  const handleRevalidate = async () => {
    if (busy) return;
    setBusy("revalidate");
    setError(null);
    setNotice(null);
    try {
      setProvider(await catalog.api.grokBuildRevalidate(orgId));
      setNotice("The key works.");
    } catch (failure) {
      const code = failure instanceof CloudApiError ? failure.code : null;
      setError(grokBuildErrorMessage(code));
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = () => {
    if (busy) return;
    Alert.alert(
      "Disconnect Grok Build?",
      "This removes the organization's API key. Runs on Grok Build are not deleted, but nobody can start a new agent from TerminalX until a key is connected again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            setBusy("disconnect");
            setError(null);
            setNotice(null);
            void catalog.api
              .grokBuildDisconnect(orgId)
              .then((updated) => {
                setProvider(updated);
                setReplacing(false);
                setNotice("Grok Build is disconnected.");
              })
              .catch((failure) => {
                const code = failure instanceof CloudApiError ? failure.code : null;
                setError(grokBuildErrorMessage(code));
              })
              .finally(() => setBusy(null));
          },
        },
      ],
    );
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: palette.page }]}
      behavior={keyboardAvoidingBehavior()}
      keyboardVerticalOffset={insets.top + 44}
    >
      <Screen testID="grok-build-provider-screen">
      <Text style={[styles.intro, { color: palette.muted }]}>
        Agents that work on Grok Build's own VMs. Members start them here or on the desktop.
      </Text>

      {notice ? <Notice tone="success" text={notice} /> : null}
      {error ? (
        <Notice tone="danger" text={error} action={provider ? undefined : { label: "Try again", disabled: loading, onPress: () => void load() }} />
      ) : null}

      {provider ? (
        <Card>
          <View style={styles.status}>
            <StateWord tone={connected ? "done" : needsAttention ? "attention" : "neutral"}>
              {connected ? "Connected" : needsAttention ? "Needs attention" : "Not connected"}
            </StateWord>
          </View>
          {connection ? (
            <FactRows
              embedded
              facts={[
                { label: "Key", value: connection.keyName || "No name" },
                ...(connection.keyOwner ? [{ label: "Belongs to", value: connection.keyOwner === "service-account" ? "A service account" : "One person" }] : []),
                { label: "Fingerprint", value: connection.credentialFingerprint, mono: true },
              ]}
            />
          ) : null}
        </Card>
      ) : null}

      {showForm ? (
        <>
          <TextField
            ref={keyFieldRef}
            label="Grok Build API key"
            placeholder="Paste API key"
            secret
            onFilledChange={setKeyFilled}
            autoCapitalize="none"
            autoCorrect={false}
            testID="grok-build-mobile-key-input"
          />
          <ConsentRow
            value={billingAccepted}
            onValueChange={setBillingAccepted}
            text="I understand that Grok Build bills agent use directly to this Grok Build account."
          />
          <ConsentRow
            value={orgUseAccepted}
            onValueChange={setOrgUseAccepted}
            text="Members of this organization may start Grok Build agents with this key."
          />
          <View style={styles.actions}>
            <Button
              label={replacing ? "Replace key" : "Connect Grok Build"}
              busy={busy === "connect"}
              disabled={!keyFilled || !billingAccepted || !orgUseAccepted || busy !== null}
              onPress={() => void handleConnect()}
              testID="grok-build-mobile-connect-btn"
            />
            <Button
              label="Get an API key"
              kind="secondary"
              onPress={() => {
                if (isSafeHttpsUrl(helpUrl)) void WebBrowser.openBrowserAsync(helpUrl);
              }}
            />
          </View>
        </>
      ) : provider?.canManage ? (
        <View style={styles.actions}>
          <Button
            label="New agent"
            onPress={() => router.push({ pathname: "/cloud/grok-build-new", params: { orgId } })}
          />
          <Button
            label="See the agents"
            kind="secondary"
            onPress={() => router.push({ pathname: "/cloud/grok-build", params: { orgId } })}
          />
          <Button
            label="Check key"
            kind="secondary"
            busy={busy === "revalidate"}
            disabled={busy !== null}
            onPress={() => void handleRevalidate()}
          />
          <Button label="Replace key" kind="secondary" disabled={busy !== null} onPress={() => setReplacing(true)} />
          <Button label="Disconnect…" kind="danger" busy={busy === "disconnect"} disabled={busy !== null} onPress={handleDisconnect} style={styles.last} />
        </View>
      ) : provider ? (
        <Notice
          tone="info"
          text={connected ? "Ready to use. Only an owner or admin of the organization can change the key." : "Ask an owner or admin of the organization to connect a Grok Build key."}
        />
      ) : null}
      </Screen>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  intro: { ...typography.body, marginHorizontal: 4 },
  status: { paddingHorizontal: 14, paddingVertical: 12 },
  actions: { gap: 10, marginTop: 4 },
  last: { marginTop: 14 },
});
