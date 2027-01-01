import { typography } from "@mobile/ui/typography";
import { useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Stack, usePreventRemove } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ChevronRight, ExternalLink, KeyRound } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { CloudApi, CloudCredential, CloudGithubApp } from "@mobile/cloud/api";
import { WORDS, chooseableInstallations, repositoryCountLabel } from "@mobile/cloud/github";
import { loginDetail, type LoginAgent } from "@mobile/cloud/logins";
import { useGithubConnect } from "@mobile/cloud/useGithubConnect";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, SectionTitle } from "@mobile/ui/primitives";
import { ProviderRow } from "@mobile/ui/ProviderRow";
import { ChooseRepositories } from "@mobile/ui/repositories/ChooseRepositories";
import { GithubConnectCard } from "@mobile/ui/repositories/GithubConnectCard";
import type { RepositoriesPage } from "@mobile/ui/repositories/parts";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { credentialBadge, StateBadge } from "@mobile/ui/StateBadge";
import { useTheme } from "@mobile/ui/theme";
import { Help, Lead, LoginHeaderTitle, LoginPage } from "./LoginPage";

/**
 * GitHub App connection and repository management for an organization, opened
 * from Organization → GitHub or Agent logins → GitHub. Mirrors the desktop
 * GitHub App flow (install / connect existing → browser OAuth callback →
 * choose repositories), while keeping personal access tokens as an optional
 * secondary fallback rather than requiring one.
 */
export function GithubAppLogin({
  api,
  orgId,
  organization,
  agent,
  app,
  storedToken,
  onReload,
  onPut,
  onUseToken,
  onManageToken,
}: {
  api: CloudApi;
  orgId: string;
  organization: string;
  agent: LoginAgent;
  app: CloudGithubApp;
  storedToken: CloudCredential | null;
  onReload(): void;
  onPut(app: CloudGithubApp): void;
  onUseToken(): void;
  onManageToken(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const connect = useGithubConnect(api, orgId, onReload);
  const [choosing, setChoosing] = useState<string | null>(null);
  const chooseBackRef = useRef<(() => void) | null>(null);

  usePreventRemove(choosing !== null, () => {
    (chooseBackRef.current ?? (() => setChoosing(null)))();
  });

  const installations = chooseableInstallations(app);
  const accessibleCount = app.repositories.filter((repository) => repository.state === "accessible").length;
  const activeConnect = connect.state.phase === "starting" || connect.state.phase === "waiting" || connect.state.phase === "checking";
  const over = connect.state.phase === "ended" ? connect.state : null;
  const showOutcomeRetry = !!over && !over.outcome.connected && !!over.outcome.again && app.configured && app.canManage;

  const openChoose = (installationId?: string | null) => {
    if (!app.canManage) return;
    const id = installationId ?? installations[0]?.id;
    if (!id) return;
    Keyboard.dismiss();
    setChoosing(id);
  };

  const manageOnGithub = (manageUrl: string) => {
    void WebBrowser.openBrowserAsync(manageUrl).catch(() => undefined).then(() => {
      onReload();
    });
  };

  const page: RepositoriesPage = (title, onBack, body, foot, subtitle, options) => (
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()}>
      <Stack.Screen options={{ title, headerShown: false, gestureEnabled: false }} />
      <ScreenHeader title={title} subtitle={subtitle ?? organization} onBack={onBack} />
      {options?.scroll === false
        ? <View style={styles.flex}>{body}</View>
        : <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.chooseContent}>{body}</ScrollView>}
      {foot ? <View style={[styles.foot, { paddingBottom: insets.bottom + 12 }]}>{foot}</View> : null}
    </KeyboardAvoidingView>
  );

  if (choosing) {
    return (
      <ChooseRepositories
        api={api}
        orgId={orgId}
        app={app}
        installationId={choosing}
        page={page}
        onRegisterBack={(handler) => { chooseBackRef.current = handler; }}
        onBack={() => setChoosing(null)}
        onReload={onReload}
        onSaved={(next) => {
          onPut(next);
          connect.dismiss();
          setChoosing(null);
        }}
      />
    );
  }

  return (
    <>
      <Stack.Screen
        options={{
          title: agent.name,
          headerShown: true,
          headerLargeTitle: false,
          gestureEnabled: true,
          headerTitle: () => <LoginHeaderTitle title={agent.name} organization={organization} />,
        }}
      />
      <LoginPage testID="github-app-login">
        <Lead>{`Connect the TerminalX GitHub App so ${organization}’s cloud VMs can clone private repositories.`}</Lead>

        {over ? (
          <>
            <Notice testID="github-outcome" tone={over.outcome.tone} text={over.outcome.text} />
            {over.outcome.connected && app.canManage ? (
              <>
                <Button
                  testID="choose-repositories"
                  label="Choose repositories"
                  onPress={() => openChoose(over.installationId)}
                />
                <Help>{WORDS.connectedHelp}</Help>
              </>
            ) : showOutcomeRetry ? (
              <>
                <Button testID="connect-again" label={over.outcome.again!} onPress={connect.connect} />
                <Button
                  testID="connect-installed"
                  label={WORDS.existing}
                  kind="secondary"
                  onPress={connect.connectExisting}
                />
                <Help>{WORDS.existingHelp}</Help>
              </>
            ) : null}
          </>
        ) : null}

        {activeConnect ? (
          <GithubConnectCard connect={connect} />
        ) : installations.length === 0 ? (
          !over ? (app.canManage ? <GithubConnectCard connect={connect} /> : <Notice testID="github-ask" tone="info" text={WORDS.ask} />) : null
        ) : (
          <>
            <SectionTitle>Connected accounts</SectionTitle>
            <Card testID="github-installations">
              {installations.map((installation, index) => {
                const count = app.repositories.filter(
                  (repository) => repository.installationId === installation.id && repository.state === "accessible",
                ).length;
                const detail = installation.state === "suspended"
                  ? "Suspended on GitHub"
                  : count > 0
                    ? `${repositoryCountLabel(count)} chosen`
                    : "No repositories chosen";
                const divided = index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null;
                const rowBody = (
                  <>
                    <View style={styles.grow}>
                      <Text style={[styles.installName, { color: palette.ink }]}>{installation.accountLogin}</Text>
                      <Text style={[styles.installDetail, { color: palette.muted }]}>{detail}</Text>
                    </View>
                    <StateBadge state={installation.state === "suspended" ? "attention-required" : "connected"} />
                    {app.canManage ? <ChevronRight size={18} color={palette.faint} /> : null}
                  </>
                );
                return (
                  <View key={installation.id} style={divided}>
                    {app.canManage ? (
                      <Pressable
                        testID={`github-installation-${installation.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${installation.accountLogin}, ${detail}`}
                        onPress={() => openChoose(installation.id)}
                        style={({ pressed }) => [styles.installRow, pressed ? { backgroundColor: palette.raised } : null]}
                      >
                        {rowBody}
                      </Pressable>
                    ) : (
                      <View
                        testID={`github-installation-${installation.id}`}
                        accessible
                        accessibilityLabel={`${installation.accountLogin}, ${detail}`}
                        style={styles.installRow}
                      >
                        {rowBody}
                      </View>
                    )}
                    {app.canManage && installation.manageUrl ? (
                      <Pressable hitSlop={1}
                        testID={`manage-github-${installation.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Manage ${installation.accountLogin} on GitHub`}
                        onPress={() => manageOnGithub(installation.manageUrl!)}
                        style={({ pressed }) => [
                          styles.manageRow,
                          { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                          pressed ? { backgroundColor: palette.raised } : null,
                        ]}
                      >
                        <ExternalLink size={15} color={palette.muted} />
                        <Text style={[styles.manageLabel, { color: palette.muted }]}>Manage on GitHub</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </Card>
            {app.canManage && !over?.outcome.connected ? (
              <Button
                testID="choose-repositories"
                label={accessibleCount > 0 ? `Choose repositories (${accessibleCount})` : "Choose repositories"}
                onPress={() => openChoose()}
              />
            ) : null}
            {app.canManage && !showOutcomeRetry ? (
              <>
                <Button
                  testID="connect-another-github"
                  label="Connect another GitHub account"
                  kind="secondary"
                  onPress={connect.connect}
                />
                <Button
                  testID="connect-installed"
                  label={WORDS.existing}
                  kind="secondary"
                  onPress={connect.connectExisting}
                />
              </>
            ) : null}
          </>
        )}

        {app.canManage ? (
          <>
            <SectionTitle>Personal access token (optional)</SectionTitle>
            {storedToken ? (
              <Card>
                <ProviderRow
                  testID="github-saved-token-row"
                  name="Personal access token"
                  letter="G"
                  description={loginDetail(agent, storedToken)}
                  badge={credentialBadge(storedToken.state)}
                  onPress={onManageToken}
                />
              </Card>
            ) : (
              <Card>
                <Pressable
                  testID="use-github-token"
                  accessibilityRole="button"
                  accessibilityLabel="Use a personal access token instead"
                  onPress={onUseToken}
                  style={({ pressed }) => [styles.tokenFallbackRow, pressed ? { backgroundColor: palette.raised } : null]}
                >
                  <KeyRound size={18} color={palette.muted} />
                  <View style={styles.grow}>
                    <Text style={[styles.installName, { color: palette.ink }]}>Use a personal access token instead</Text>
                    <Text style={[styles.installDetail, { color: palette.muted }]}>
                      Only needed for typed repository URLs outside the GitHub App.
                    </Text>
                  </View>
                  <ChevronRight size={18} color={palette.faint} />
                </Pressable>
              </Card>
            )}
          </>
        ) : null}
      </LoginPage>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  chooseContent: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16, gap: 12 },
  foot: { paddingHorizontal: 16, paddingTop: 10, gap: 8 },
  installRow: { minHeight: 60, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  installName: { fontSize: 16, lineHeight: 21 },
  installDetail: { ...typography.support, marginTop: 2 },
  manageRow: { minHeight: 42, paddingHorizontal: 14, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 8 },
  manageLabel: { ...typography.body },
  tokenFallbackRow: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
});
