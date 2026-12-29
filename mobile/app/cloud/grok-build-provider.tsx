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
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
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
 * Connect, revalidate, or disconnect an organization's Grok Build Cloud Agents
 * API key on mobile. The key is cleared from component state immediately on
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
    return <EmptyState busy title="Reading Grok Build" detail="Checking your organization's connection." />;
  }

  const connected = provider?.availability === "available";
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
      setNotice("Grok Build API key connected and validated.");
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
      setNotice("Grok Build API key validated.");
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
      "Remove this organization's Grok Build Cloud Agents API key. Existing runs on Grok Build are not deleted.",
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
                setNotice("Grok Build disconnected.");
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
        Launch autonomous Grok Build Cloud Agent tasks on Ubuntu, Windows, and macOS VMs directly from desktop and mobile.
      </Text>

      {notice ? <Notice tone="info" text={notice} /> : null}
      {error ? <Notice tone="danger" text={error} /> : null}

      {provider?.connection ? (
        <Card>
          <View style={styles.section}>
            <Text style={[styles.title, { color: palette.ink }]}>
              {provider.connection.keyName || "Cloud Agents API key"}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {provider.connection.credentialFingerprint}
              {provider.connection.keyOwner ? ` · ${provider.connection.keyOwner === "service-account" ? "Service account" : "Personal key"}` : ""}
            </Text>
          </View>
        </Card>
      ) : null}

      {showForm ? (
        <>
          <Card>
            <View style={styles.section}>
              <TextField
                ref={keyFieldRef}
                label="Grok Build Cloud Agents API key"
                placeholder="Paste API key"
                secret
                onFilledChange={setKeyFilled}
                autoCapitalize="none"
                autoCorrect={false}
                testID="grok-build-mobile-key-input"
              />
            </View>
          </Card>
          <ConsentRow
            value={billingAccepted}
            onValueChange={setBillingAccepted}
            text="Cloud Agent usage is billed directly to this Grok Build account."
          />
          <ConsentRow
            value={orgUseAccepted}
            onValueChange={setOrgUseAccepted}
            text="Allow organization members to launch Grok Build Cloud Agents with this key."
          />
          <View style={styles.actions}>
            <Button
              label={busy === "connect" ? "Connecting…" : replacing ? "Replace key" : "Connect Grok Build"}
              disabled={!keyFilled || !billingAccepted || !orgUseAccepted || busy !== null}
              onPress={() => void handleConnect()}
              testID="grok-build-mobile-connect-btn"
            />
            <Button
              label="Open Grok Build dashboard"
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
            label="View Grok Build agents"
            onPress={() => router.push({ pathname: "/cloud/grok-build", params: { orgId } })}
          />
          <Button
            label="Launch Grok Build agent"
            kind="secondary"
            onPress={() => router.push({ pathname: "/cloud/grok-build-new", params: { orgId } })}
          />
          <Button
            label={busy === "revalidate" ? "Checking…" : "Check API key"}
            kind="secondary"
            disabled={busy !== null}
            onPress={() => void handleRevalidate()}
          />
          <Button label="Replace API key" kind="secondary" disabled={busy !== null} onPress={() => setReplacing(true)} />
          <Button label="Disconnect" kind="danger" disabled={busy !== null} onPress={handleDisconnect} />
        </View>
      ) : (
        <Notice
          tone="info"
          text={connected ? "Connected and ready. Only organization owners and admins can replace the key." : "Ask an organization owner or administrator to connect Grok Build."}
        />
      )}
      </Screen>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  intro: { fontSize: 15, lineHeight: 21, marginHorizontal: 4 },
  section: { padding: 14, gap: 12 },
  title: { fontSize: 16, fontWeight: "600" },
  meta: { fontSize: 13 },
  actions: { gap: 10 },
});
