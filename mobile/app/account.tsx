import { typography } from "@mobile/ui/typography";
import { useCallback, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { ChevronRight } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { accountDeletionText } from "@mobile/account/deletion";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { organizationRoleName } from "@mobile/cloud/words";
import { useApp } from "@mobile/state/AppProvider";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, Card, SectionTitle } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { OrganizationDeleteBulk } from "@mobile/ui/OrganizationDeleteBulk";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";

/**
 * The TerminalX account this phone is signed in to, opened from its row at
 * the top of Settings (22.05). Signing out is here, one step away from a
 * stray tap. Each organization of the account opens its own page (#1292).
 * Delete account is a row below Sign out (PRO-584): it opens its own page.
 */
export default function AccountScreen() {
  const app = useApp();
  const router = useRouter();
  const split = useSplitPane();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const connectedCatalog = useCloudCatalog();
  const user = app.session?.user;
  const accountId = user?.userId ?? user?.email ?? null;
  // Provider teardown follows render. Never display or act on the previous
  // person's catalog during that transition, even before its close runs.
  const catalogOwners = useRef(new WeakMap<object, string>());
  if (connectedCatalog && accountId && !catalogOwners.current.has(connectedCatalog)) catalogOwners.current.set(connectedCatalog, accountId);
  const changedAccount = !!connectedCatalog && catalogOwners.current.get(connectedCatalog) !== accountId;
  const catalog = changedAccount ? null : connectedCatalog;
  const snapshot = useCatalogSnapshot(catalog);
  const organizations = changedAccount ? [] : snapshot.organizations.map((entry) => entry.organization);
  useFocusEffect(useCallback(() => {
    if (!user || !catalog) return;
    void catalog.refresh?.();
    return catalog.watch?.();
  }, [catalog, accountId]));
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await app.signOut();
      if (!split.isEmbeddedInSplit) router.back();
    } catch (cause) {
      setSignOutError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSigningOut(false);
    }
  };
  const askSignOut = () => Alert.alert(
    "Sign out?",
    "Signing out removes the machines this phone paired through your account, and the conversations it saved. Machines you paired with a QR code stay.",
    [
      { text: "Cancel", style: "cancel" },
      { text: "Sign out", style: "destructive", onPress: () => void signOut() },
    ],
  );
  return <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()} keyboardVerticalOffset={insets.top + 44}>
    <ScrollView keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: palette.page }} contentContainerStyle={[styles.page, { paddingBottom: Math.max(insets.bottom, tabBarInset) + 24 }]}>
    {user ? <>
      <Card style={styles.block}>
        <Text style={[styles.label, { color: palette.muted }]}>Signed in as</Text>
        {user.displayName ? <Text selectable style={[styles.name, { color: palette.ink }]}>{user.displayName}</Text> : null}
        <Text selectable style={[styles.detail, { color: palette.muted }]}>{user.email}</Text>
      </Card>
      <>
        <SectionTitle>Organizations</SectionTitle>
        <Text style={[styles.note, { color: palette.muted }]}>All organizations on your account, including those without cloud VMs.</Text>
        <Button label={snapshot.loading ? "Refreshing organizations…" : "Refresh organizations"} kind="secondary" disabled={!catalog || snapshot.loading} onPress={() => void catalog?.refresh()} />
        {snapshot.error ? <Text accessibilityRole="alert" style={[styles.note, { color: palette.danger }]}>Could not refresh organizations. Check your connection or sign in again, then retry.</Text> : null}
        {snapshot.saved ? <Text style={[styles.note, { color: palette.muted }]}>Showing saved organizations. Refresh to check your current access.</Text> : null}
        {!organizations.length ? <Text style={[styles.note, { color: palette.muted }]}>{!catalog || snapshot.loading ? "Loading organizations…" : snapshot.error ? "Organizations are unavailable until the list can be refreshed." : "No organizations are listed for this account."}</Text> : <Card>{organizations.map((organization, index) =>
          <Pressable key={organization.orgId} accessibilityRole="button" accessibilityLabel={`${organization.name}, ${organizationRoleName(organization.role)}`}
            onPress={() => router.push({ pathname: "/organization/[orgId]", params: { orgId: organization.orgId } })}
            style={({ pressed }) => [styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, pressed && { backgroundColor: palette.raised }]}>
            <View style={styles.flex}>
              <Text numberOfLines={1} style={[styles.rowName, { color: palette.ink }]}>{organization.name}</Text>
              <Text style={[styles.detail, { color: palette.muted }]}>{organization.isPersonal ? `Personal · ${organizationRoleName(organization.role)}` : organizationRoleName(organization.role)}</Text>
            </View>
            <ChevronRight size={18} color={palette.faint} />
          </Pressable>)}</Card>}
        {catalog ? <OrganizationDeleteBulk key={user.userId ?? user.email} catalog={catalog} snapshot={snapshot} /> : null}
      </>
      <Text style={[styles.note, { color: palette.muted }]}>Signing out removes the machines this phone paired through your account, and the conversations it saved. Machines you paired with a QR code stay.</Text>
      {signOutError ? <Text accessibilityRole="alert" style={[styles.note, { color: palette.danger }]}>{signOutError}</Text> : null}
      <Button label={signingOut ? "Signing out…" : "Sign out"} kind="danger" disabled={signingOut} accessibilityState={{ disabled: signingOut, busy: signingOut }} onPress={askSignOut} />
      {/* PRO-584: a row below Sign out, not a second red button beside it as an equal. */}
      <Card>
        <Pressable testID="account-delete-row" accessibilityRole="button" accessibilityLabel={`${accountDeletionText.rowTitle}. ${accountDeletionText.rowHint}`}
          onPress={() => router.push("/delete-account")}
          style={({ pressed }) => [styles.row, pressed && { backgroundColor: palette.raised }]}>
          <View style={styles.flex}>
            <Text style={[styles.rowName, { color: palette.danger }]}>{accountDeletionText.rowTitle}</Text>
            <Text style={[styles.small, { color: palette.muted }]}>{accountDeletionText.rowHint}</Text>
          </View>
          <ChevronRight size={18} color={palette.faint} />
        </Pressable>
      </Card>
    </> : <View style={styles.block}>
      <Text style={[styles.detail, { color: palette.muted }]}>Not signed in.</Text>
      <Button label={app.signingIn ? "Signing in…" : "Sign in"} disabled={app.signingIn} accessibilityState={{ disabled: app.signingIn, busy: app.signingIn }} icon={app.signingIn ? (color) => <Spinner size={16} color={color} /> : undefined} onPress={() => void app.signIn()} />
    </View>}
  </ScrollView>
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 14 },
  block: { padding: 16, gap: 4 },
  label: { ...typography.body },
  name: { fontSize: 17, fontWeight: "600" },
  detail: { ...typography.support },
  row: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 12 },
  rowName: { fontSize: 16 },
  flex: { flex: 1 },
  small: { ...typography.body },
  note: { ...typography.support, marginHorizontal: 4 },
});
