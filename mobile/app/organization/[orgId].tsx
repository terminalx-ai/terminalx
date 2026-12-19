import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { ChevronRight, Crown, UserMinus, UserPlus } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  CloudApiError,
  type CloudOrgAssignableRole,
  type CloudOrgMember,
  type CloudOrgMemberInvite,
  type CloudOrganization,
} from "@mobile/cloud/api";
import type { CloudCatalog } from "@mobile/cloud/catalog";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { githubAppRowStatus, repositoryCountLabel } from "@mobile/cloud/github";
import { storedLogin } from "@mobile/cloud/logins";
import { connectedCompute, managesOrganization, signedInAgents, type OrganizationSetup, type SetupStepKey } from "@mobile/cloud/setup";
import { stepHref, useSetupPages } from "@mobile/cloud/setup-routes";
import { useGithubApp, type GithubAppRead } from "@mobile/cloud/useGithubConnect";
import { useOrganizationSetups } from "@mobile/cloud/useSetup";
import { organizationRoleName as roleName } from "@mobile/cloud/words";
import { organizationDeletionOffered } from "@terminalx/portable/organizationDeletion";
import { OrganizationDelete } from "@mobile/ui/OrganizationDelete";
import { Button, Card, EmptyState, SectionTitle } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

/**
 * One organization of the signed-in account (#1292), opened from Account:
 * its name, this person's role in it, member & ownership administration
 * (PRO-643), and, for owners and admins, deleting it. Its compute and agent logins
 * are here too (25.02), where they are changed after the first setup: each
 * row opens its own page.
 */
export default function OrganizationScreen() {
  const { orgId } = useLocalSearchParams<{ orgId: string }>();
  const router = useRouter();
  const pages = useSetupPages();
  const catalog = useCloudCatalog();
  const snapshot = useCatalogSnapshot(catalog);
  useFocusEffect(useCallback(() => { void catalog?.refresh?.(); return catalog?.watch?.(); }, [catalog]));
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const organization = snapshot.organizations.find((entry) => entry.organization.orgId === orgId)?.organization ?? null;
  const { store, setups } = useOrganizationSetups(catalog);
  const listed = snapshot.organizations.some((entry) => entry.organization.orgId === orgId) ? orgId : null;
  const githubApi = catalog && listed && typeof catalog.api.githubApp === "function" ? catalog.api : null;
  const { read: githubRead, reload: reloadGithub } = useGithubApp(githubApi, listed ?? "");
  const githubFocused = useRef(false);
  // Read when the page opens and again on coming back from a row's page, which may have changed it.
  useFocusEffect(useCallback(() => {
    if (listed) void store?.read(listed);
    if (githubApi) {
      if (!githubFocused.current) githubFocused.current = true;
      else void reloadGithub();
    }
  }, [listed, store, githubApi, reloadGithub]));
  const setup = listed ? setups.get(listed) : undefined;
  const manages = !!organization && managesOrganization(organization);
  // A row opens only when its page is in the app: both are other issues' screens (PRO-528, PRO-529).
  const open = (step: SetupStepKey) => (manages && listed && pages(step) ? () => router.push(stepHref(step, listed)) : undefined);
  const openGithub = manages && listed && pages("agents")
    ? () => router.push({ pathname: "/agent-logins/[provider]", params: { provider: "github", orgId: listed } })
    : undefined;
  const canManageMembers =
    !snapshot.saved &&
    !!catalog &&
    typeof catalog.api.managesOrgMembers === "function" &&
    catalog.api.managesOrgMembers();
  const canTransferOwnership =
    !snapshot.saved &&
    !!catalog &&
    !!organization &&
    !organization.isPersonal &&
    organization.role === "owner" &&
    typeof catalog.api.transfersOrgOwnership === "function" &&
    catalog.api.transfersOrgOwnership();

  return <>
    <Stack.Screen options={{ title: organization?.name || "Organization" }} />
    {catalog && organization ? <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()} keyboardVerticalOffset={insets.top + 44}><ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" style={{ backgroundColor: palette.page }} contentContainerStyle={[styles.page, { paddingBottom: insets.bottom + 24 }]}>
      <Card style={styles.block}>
        <Text style={[styles.label, { color: palette.muted }]}>Organization</Text>
        <Text selectable style={[styles.name, { color: palette.ink }]}>{organization.name}</Text>
        <Text style={[styles.detail, { color: palette.muted }]}>{organization.isPersonal ? `Your personal organization · ${roleName(organization.role)}` : `Your role · ${roleName(organization.role)}`}</Text>
      </Card>
      <SectionTitle>Cloud workspaces</SectionTitle>
      <Card>
        <SetupRow title="Compute" detail={computeDetail(setup)} onPress={open("compute")} />
        <SetupRow title="GitHub" detail={githubDetail(githubApi ? githubRead : null, setup)} onPress={openGithub} divided />
        <SetupRow title="Agent logins" detail={loginsDetail(setup)} onPress={open("agents")} divided />
      </Card>
      <Text style={[styles.note, styles.under, { color: palette.muted }]}>Owners and admins manage these. Members use them when they launch a workspace.</Text>

      {/* PRO-643 Organization Members & Ownership Transfer (capability-gated) */}
      {canManageMembers ? (
        <OrganizationMembersSection
          catalog={catalog}
          organization={organization}
          canManage={manages}
          canTransferOwnership={canTransferOwnership}
        />
      ) : null}

      {/* The list is the server's answer from this run, not one kept from before: a role read earlier decides nothing. */}
      {snapshot.saved || snapshot.error ? null : snapshot.deletesOrganizations ? <OrganizationDelete organization={organization}
        remove={(name) => catalog.deleteOrganization(organization.orgId, name)}
        onDeleted={() => router.back()} />
        // A server that takes deletion from desktop tokens only (terminalx-saas#279): say where it can be done.
        : organizationDeletionOffered(organization) ? <Text style={[styles.note, { color: palette.muted }]}>To delete this organization, use the TerminalX desktop app or the web console. Your account service does not take deletion from the phone yet.</Text> : null}
    </ScrollView></KeyboardAvoidingView> : <EmptyState title={snapshot.loading ? "Loading organization…" : "Organization unavailable"} detail={snapshot.error ? "Could not refresh organizations. Go back to Account and retry." : catalog ? "It is no longer on this account. Go back to see your organizations." : "Sign in to see your organizations."} />}
  </>;
}

const NOT_CONNECTED = "Not connected";
const UNREAD = "Could not be read.";

/** "Boat · connected" or "TerminalX compute · ready", from the organization's provider list; nothing until it was read. */
export function computeDetail(setup: OrganizationSetup | undefined): string | null {
  if (!setup?.read) return null;
  if (!setup.providers.value) return UNREAD;
  const { connected, ready, attention } = connectedCompute(setup.providers.value);
  return connected.length
    ? `${connected.join(", ")} · connected`
    : ready.length
      ? `${ready.join(", ")} · ready`
      : attention.length
        ? `${attention.join(", ")} · needs attention`
        : NOT_CONNECTED;
}

/** "northwind-labs · 3 repositories", from the organization's GitHub App status (or stored token fallback). */
export function githubDetail(read: GithubAppRead | null, setup: OrganizationSetup | undefined): string | null {
  if (read) {
    if (read.status === "loading") return null;
    if (read.status === "failed") return UNREAD;
    if (read.app.configured) {
      const status = githubAppRowStatus(read.app);
      if (status.connected) {
        const suffix = status.repositoryCount > 0 ? repositoryCountLabel(status.repositoryCount) : "connected";
        return `${status.accounts} · ${suffix}`;
      }
      if (status.badge === "attention-required") return `${status.accounts} · suspended`;
    }
  }
  if (!setup?.read || setup.logins.refused) return null;
  if (!setup.logins.value) return UNREAD;
  const token = storedLogin(setup.logins.value, "github");
  return token?.state === "connected" ? "Personal access token · connected" : NOT_CONNECTED;
}

/** "Codex, Claude Code · connected", from the organization's agent logins; nothing for someone the service does not show them to. */
export function loginsDetail(setup: OrganizationSetup | undefined): string | null {
  if (!setup?.read || setup.logins.refused) return null;
  if (!setup.logins.value) return UNREAD;
  const agents = signedInAgents(setup.logins.value);
  return agents.length ? `${agents.join(", ")} · connected` : NOT_CONNECTED;
}

function orgAdminErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof CloudApiError) {
    if (error.reason === "network") return "No connection. Nothing was changed.";
    switch (error.code) {
      case "organization_owner_required":
        return "Only the organization owner can complete this action.";
      case "organization_admin_required":
        return "Only an organization owner or admin can manage members.";
      case "organization_member_already_exists":
        return "That person is already a member or has a pending invitation.";
      case "organization_member_not_found":
        return "That member is no longer in this organization.";
      case "organization_cannot_remove_owner":
      case "organization_cannot_demote_sole_owner":
        return "Transfer organization ownership before changing or removing the owner.";
      case "organization_ownership_transfer_invalid_target":
        return "Choose an active member of this organization as the new owner.";
      case "organization_personal_immutable":
        return "Personal organizations cannot be modified this way.";
      default:
        break;
    }
    if (error.refusal === "signed-out") return "Your sign-in has expired. Sign in again and retry.";
    if (error.refusal === "invalid-request") return "Check the details entered and try again.";
  }
  return fallback;
}

function initialsFor(member: Pick<CloudOrgMember, "displayName" | "email">): string {
  const source = (member.displayName || member.email || "?").trim();
  const words = source.split(/[\s@._-]+/).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function OrganizationMembersSection({
  catalog,
  organization,
  canManage,
  canTransferOwnership,
}: {
  catalog: CloudCatalog;
  organization: CloudOrganization;
  canManage: boolean;
  canTransferOwnership: boolean;
}) {
  const { palette } = useTheme();
  const [members, setMembers] = useState<CloudOrgMember[]>([]);
  const [pendingInvites, setPendingInvites] = useState<CloudOrgMemberInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Invite form state
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<CloudOrgAssignableRole>("member");
  const [inviting, setInviting] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  // Per-member role & removal state
  const [roleTargetId, setRoleTargetId] = useState<string | null>(null);
  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);
  const [removingUserId, setRemovingUserId] = useState<string | null>(null);

  // Ownership transfer state
  const [transferTargetId, setTransferTargetId] = useState<string | null>(null);
  const [transferConfirmName, setTransferConfirmName] = useState("");
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [transferSuccess, setTransferSuccess] = useState<string | null>(null);

  const loadMembers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await catalog.api.listOrgMembers(organization.orgId);
      setMembers(list);
    } catch (cause) {
      setError(orgAdminErrorMessage(cause, "Could not load organization members."));
    } finally {
      setLoading(false);
    }
  }, [catalog.api, organization.orgId]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  // Reset confirmation drawers when org changes
  useEffect(() => {
    setRemovingUserId(null);
    setRoleTargetId(null);
    setTransferOpen(false);
    setTransferConfirmName("");
  }, [organization.orgId, organization.name, organization.role]);

  const eligibleTransferTargets = useMemo(
    () => members.filter((member) => member.role !== "owner"),
    [members],
  );

  const selectedTransferTarget = useMemo(
    () =>
      eligibleTransferTargets.find((m) => m.userId === transferTargetId) ??
      eligibleTransferTargets[0] ??
      null,
    [eligibleTransferTargets, transferTargetId],
  );

  const canInvite = canManage && !organization.isPersonal;
  const emailTrimmed = inviteEmail.trim().toLowerCase();
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed);

  const submitInvite = async () => {
    if (!canInvite || inviting || !emailValid) return;
    setInviting(true);
    setError(null);
    setInviteNotice(null);
    try {
      const invite = await catalog.api.inviteOrgMember(organization.orgId, {
        email: emailTrimmed,
        role: inviteRole,
      });
      setPendingInvites((prev) => [
        invite,
        ...prev.filter((item) => item.email.toLowerCase() !== invite.email.toLowerCase()),
      ]);
      if (invite.member) {
        setMembers((prev) =>
          prev.some((m) => m.userId === invite.member!.userId)
            ? prev
            : [...prev, invite.member!],
        );
      }
      setInviteEmail("");
      setInviteOpen(false);
      setInviteNotice(`Invitation sent to ${invite.email}.`);
    } catch (cause) {
      setError(orgAdminErrorMessage(cause, "Could not send invitation."));
    } finally {
      setInviting(false);
    }
  };

  const changeRole = async (member: CloudOrgMember, nextRole: CloudOrgAssignableRole) => {
    if (updatingUserId || member.role === nextRole) {
      setRoleTargetId(null);
      return;
    }
    setUpdatingUserId(member.userId);
    setError(null);
    try {
      const updated = await catalog.api.updateOrgMemberRole(
        organization.orgId,
        member.userId,
        nextRole,
      );
      setMembers((prev) =>
        prev.map((entry) => (entry.userId === updated.userId ? updated : entry)),
      );
      setRoleTargetId(null);
    } catch (cause) {
      setError(orgAdminErrorMessage(cause, "Could not update member role."));
    } finally {
      setUpdatingUserId(null);
    }
  };

  const confirmRemove = async (member: CloudOrgMember) => {
    if (updatingUserId) return;
    setUpdatingUserId(member.userId);
    setError(null);
    try {
      await catalog.api.removeOrgMember(organization.orgId, member.userId);
      setMembers((prev) => prev.filter((entry) => entry.userId !== member.userId));
      setRemovingUserId(null);
    } catch (cause) {
      setError(orgAdminErrorMessage(cause, "Could not remove member."));
    } finally {
      setUpdatingUserId(null);
    }
  };

  const confirmTransfer = async () => {
    if (!selectedTransferTarget || transferring) return;
    if (transferConfirmName.trim() !== organization.name) return;
    setTransferring(true);
    setError(null);
    setTransferSuccess(null);
    try {
      await catalog.api.transferOrgOwnership(organization.orgId, {
        targetUserId: selectedTransferTarget.userId,
        confirmationName: organization.name,
      });
      setTransferOpen(false);
      setTransferConfirmName("");
      setTransferSuccess(
        `Ownership transferred to ${selectedTransferTarget.displayName || selectedTransferTarget.email}.`,
      );
      await loadMembers();
      if (typeof catalog.refresh === "function") {
        await catalog.refresh().catch(() => undefined);
      }
    } catch (cause) {
      setError(orgAdminErrorMessage(cause, "Could not transfer organization ownership."));
    } finally {
      setTransferring(false);
    }
  };

  const transferMatchesName = transferConfirmName.trim() === organization.name;

  return (
    <View testID="org-members-section" style={styles.membersSection}>
      <View style={styles.membersHeader}>
        <SectionTitle>
          {members.length > 0 ? `Members (${members.length})` : "Members"}
        </SectionTitle>
        {canInvite ? (
          <Button
            testID="org-invite-toggle"
            label={inviteOpen ? "Close" : "Invite"}
            kind="secondary"
            size="small"
            icon={(color) => <UserPlus size={14} color={color} />}
            onPress={() => {
              setError(null);
              setInviteNotice(null);
              setInviteOpen((open) => !open);
            }}
          />
        ) : null}
      </View>

      {error ? (
        <Card
          testID="org-members-error"
          style={[styles.noticeCard, { borderColor: `${palette.danger}66` }]}
        >
          <Text accessibilityRole="alert" style={[styles.detail, { color: palette.danger }]}>
            {error}
          </Text>
        </Card>
      ) : null}

      {inviteNotice ? (
        <Card testID="org-invite-success" style={styles.noticeCard}>
          <Text style={[styles.detail, { color: palette.success }]}>{inviteNotice}</Text>
        </Card>
      ) : null}

      {transferSuccess ? (
        <Card testID="org-transfer-success" style={styles.noticeCard}>
          <Text style={[styles.detail, { color: palette.success }]}>{transferSuccess}</Text>
        </Card>
      ) : null}

      {/* Invite Member Form */}
      {canInvite && inviteOpen ? (
        <Card testID="org-invite-form" style={styles.inviteCard}>
          <Text style={[styles.rowTitle, { color: palette.ink }]}>Invite member</Text>
          <TextInput
            testID="org-invite-email"
            accessibilityLabel="Work email"
            value={inviteEmail}
            editable={!inviting}
            onChangeText={setInviteEmail}
            placeholder="teammate@company.com"
            placeholderTextColor={palette.faint}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            style={[
              styles.input,
              {
                color: palette.ink,
                backgroundColor: palette.raised,
                borderColor: palette.border,
              },
            ]}
          />
          <View style={styles.roleSegment}>
            {(["member", "admin"] as const).map((role) => {
              const selected = inviteRole === role;
              return (
                <Pressable
                  key={role}
                  testID={`org-invite-role-${role}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  disabled={inviting}
                  onPress={() => setInviteRole(role)}
                  style={[
                    styles.roleSegmentItem,
                    {
                      backgroundColor: selected ? palette.selected : palette.raised,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.roleLabel,
                      { color: selected ? palette.ink : palette.muted },
                    ]}
                  >
                    {roleName(role)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Button
            testID="org-invite-submit"
            label={inviting ? "Sending invite…" : "Send invite"}
            disabled={inviting || !emailValid}
            onPress={() => {
              void submitInvite();
            }}
          />
        </Card>
      ) : null}

      {/* Members Card */}
      <Card testID="org-members-list">
        {loading && members.length === 0 ? (
          <View style={styles.memberRowWrap}>
            <Text style={[styles.detail, { color: palette.muted }]}>Loading members…</Text>
          </View>
        ) : members.length === 0 ? (
          <View style={styles.memberRowWrap}>
            <Text style={[styles.detail, { color: palette.muted }]}>No members listed yet.</Text>
          </View>
        ) : (
          members.map((member, index) => {
            const isOwner = member.role === "owner";
            const canEditMember = canManage && !organization.isPersonal && !isOwner;
            const showingRoles = roleTargetId === member.userId;
            const confirmingRemove = removingUserId === member.userId;
            const busy = updatingUserId === member.userId;
            const display = member.displayName || member.email;
            return (
              <View
                key={member.userId}
                testID={`org-member-row-${member.userId}`}
                style={[
                  styles.memberRowWrap,
                  index > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                ]}
              >
                <View style={styles.memberRow}>
                  <View style={[styles.avatar, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.avatarText, { color: palette.ink }]}>
                      {initialsFor(member)}
                    </Text>
                  </View>
                  <View style={styles.flex}>
                    <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                      {display}
                    </Text>
                    <Text numberOfLines={1} style={[styles.rowDetail, { color: palette.muted }]}>
                      {member.email}
                    </Text>
                  </View>

                  {canEditMember ? (
                    <View style={styles.memberActions}>
                      <Pressable
                        testID={`org-member-role-btn-${member.userId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Change role for ${display}, currently ${roleName(member.role)}`}
                        disabled={busy}
                        onPress={() => {
                          setRemovingUserId(null);
                          setRoleTargetId((cur) => (cur === member.userId ? null : member.userId));
                        }}
                        style={[
                          styles.rolePillBtn,
                          { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <Text style={[styles.rolePillText, { color: palette.ink }]}>
                          {roleName(member.role)}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID={`org-member-remove-btn-${member.userId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${display}`}
                        disabled={busy}
                        onPress={() => {
                          setRoleTargetId(null);
                          setRemovingUserId((cur) =>
                            cur === member.userId ? null : member.userId,
                          );
                        }}
                        style={[
                          styles.removeIconBtn,
                          { backgroundColor: `${palette.danger}20` },
                        ]}
                      >
                        <UserMinus size={14} color={palette.danger} />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={[styles.roleBadge, { backgroundColor: palette.raised }]}>
                      <Text style={[styles.rolePillText, { color: palette.muted }]}>
                        {roleName(member.role)}
                      </Text>
                    </View>
                  )}
                </View>

                {/* Inline Role Picker */}
                {showingRoles ? (
                  <View
                    testID={`org-member-role-picker-${member.userId}`}
                    style={[
                      styles.inlinePanel,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.rowDetail, { color: palette.muted }]}>
                      {`Select role for ${display}`}
                    </Text>
                    <View style={styles.inlineRow}>
                      {(["member", "admin"] as const).map((nextRole) => {
                        const selected = member.role === nextRole;
                        return (
                          <Button
                            key={nextRole}
                            testID={`org-member-set-role-${member.userId}-${nextRole}`}
                            label={roleName(nextRole)}
                            kind={selected ? "primary" : "secondary"}
                            size="small"
                            disabled={busy}
                            style={styles.flex}
                            onPress={() => {
                              void changeRole(member, nextRole);
                            }}
                          />
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {/* Inline Remove Confirmation */}
                {confirmingRemove ? (
                  <View
                    testID={`org-member-remove-confirm-${member.userId}`}
                    style={[
                      styles.inlinePanel,
                      { backgroundColor: palette.raised, borderColor: `${palette.danger}66` },
                    ]}
                  >
                    <Text style={[styles.rowDetail, { color: palette.ink }]}>
                      {`Remove ${display} from ${organization.name}? Their active cloud sessions in this organization will close immediately.`}
                    </Text>
                    <View style={styles.inlineRow}>
                      <Button
                        testID={`org-member-remove-yes-${member.userId}`}
                        label={busy ? "Removing…" : "Remove member"}
                        kind="danger"
                        size="small"
                        disabled={busy}
                        style={styles.flex}
                        onPress={() => {
                          void confirmRemove(member);
                        }}
                      />
                      <Button
                        testID={`org-member-remove-cancel-${member.userId}`}
                        label="Cancel"
                        kind="secondary"
                        size="small"
                        disabled={busy}
                        style={styles.flex}
                        onPress={() => setRemovingUserId(null)}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {/* Pending Invitations created in this session */}
        {pendingInvites.map((invite) => (
          <View
            key={`invite:${invite.email}`}
            testID={`org-pending-invite-${invite.email}`}
            style={[
              styles.memberRowWrap,
              {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: palette.border,
              },
            ]}
          >
            <View style={styles.memberRow}>
              <View style={[styles.avatar, { backgroundColor: palette.raised }]}>
                <UserPlus size={14} color={palette.muted} />
              </View>
              <View style={styles.flex}>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                  {invite.email}
                </Text>
                <Text style={[styles.rowDetail, { color: palette.muted }]}>
                  {`Pending invite · ${roleName(invite.role)}`}
                </Text>
              </View>
            </View>
          </View>
        ))}
      </Card>

      {/* Transfer Organization Ownership Flow */}
      {canTransferOwnership && eligibleTransferTargets.length > 0 ? (
        <Card testID="org-transfer-ownership-card" style={styles.transferCard}>
          <View style={styles.transferHeader}>
            <Crown size={18} color={palette.warning} />
            <View style={styles.flex}>
              <Text style={[styles.name, { color: palette.ink }]}>
                Transfer organization ownership
              </Text>
              <Text style={[styles.rowDetail, { color: palette.muted }]}>
                Make another member the owner. Your role changes to Admin, unblocking leaving or
                account deletion on mobile.
              </Text>
            </View>
          </View>

          <View style={styles.targetList}>
            {eligibleTransferTargets.map((candidate) => {
              const selected = selectedTransferTarget?.userId === candidate.userId;
              const label = candidate.displayName || candidate.email;
              return (
                <Pressable
                  key={candidate.userId}
                  testID={`org-transfer-target-${candidate.userId}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setTransferTargetId(candidate.userId)}
                  style={[
                    styles.targetRow,
                    {
                      backgroundColor: selected ? palette.selected : palette.raised,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <View style={styles.flex}>
                    <Text style={[styles.rowTitle, { color: palette.ink }]}>{label}</Text>
                    <Text style={[styles.rowDetail, { color: palette.muted }]}>
                      {`${candidate.email} · ${roleName(candidate.role)}`}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>

          {!transferOpen ? (
            <Button
              testID="org-transfer-begin"
              label={
                selectedTransferTarget
                  ? `Transfer to ${selectedTransferTarget.displayName || selectedTransferTarget.email}`
                  : "Transfer ownership"
              }
              kind="secondary"
              disabled={!selectedTransferTarget}
              onPress={() => setTransferOpen(true)}
            />
          ) : (
            <View testID="org-transfer-confirm-panel" style={styles.confirmTransfer}>
              <Text style={[styles.rowDetail, { color: palette.muted }]}>
                {`Type "${organization.name}" to confirm transferring ownership to ${selectedTransferTarget?.displayName || selectedTransferTarget?.email}.`}
              </Text>
              <TextInput
                testID="org-transfer-confirm-input"
                accessibilityLabel="Organization name to confirm ownership transfer"
                value={transferConfirmName}
                editable={!transferring}
                onChangeText={setTransferConfirmName}
                placeholder={organization.name}
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    color: palette.ink,
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                  },
                ]}
              />
              <View style={styles.inlineRow}>
                <Button
                  testID="org-transfer-confirm-submit"
                  label={transferring ? "Transferring…" : "Confirm transfer"}
                  kind="danger"
                  disabled={transferring || !transferMatchesName}
                  style={styles.flex}
                  onPress={() => {
                    void confirmTransfer();
                  }}
                />
                <Button
                  testID="org-transfer-confirm-cancel"
                  label="Cancel"
                  kind="secondary"
                  disabled={transferring}
                  style={styles.flex}
                  onPress={() => {
                    setTransferOpen(false);
                    setTransferConfirmName("");
                  }}
                />
              </View>
            </View>
          )}
        </Card>
      ) : null}
    </View>
  );
}

/** A row of the Cloud workspaces section: it opens its page for someone who manages the organization. */
function SetupRow({ title, detail, onPress, divided }: { title: string; detail: string | null; onPress?: () => void; divided?: boolean }) {
  const { palette } = useTheme();
  const line = divided ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null;
  const body = <>
    <View style={styles.flex}>
      <Text style={[styles.rowTitle, { color: palette.ink }]}>{title}</Text>
      {detail ? <Text style={[styles.rowDetail, { color: palette.muted }]}>{detail}</Text> : null}
    </View>
    {onPress ? <ChevronRight size={18} color={palette.faint} /> : null}
  </>;
  const said = detail ? `${title}, ${detail}` : title;
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityLabel={said} onPress={onPress} style={({ pressed }) => [styles.row, line, { backgroundColor: pressed ? palette.raised : undefined }]}>{body}</Pressable>
    : <View accessible accessibilityLabel={said} style={[styles.row, line]}>{body}</View>;
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  row: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
  rowTitle: { fontSize: 16 },
  rowDetail: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  under: { marginTop: -8 },
  page: { padding: 16, gap: 14 },
  block: { padding: 16, gap: 4 },
  label: { fontSize: 13 },
  name: { fontSize: 17, fontWeight: "600" },
  detail: { fontSize: 15, lineHeight: 21 },
  note: { fontSize: 13, lineHeight: 18, marginHorizontal: 4 },
  membersSection: { gap: 10 },
  membersHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  noticeCard: { padding: 12 },
  inviteCard: { padding: 14, gap: 10 },
  input: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  roleSegment: { flexDirection: "row", gap: 8 },
  roleSegmentItem: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  roleLabel: { fontSize: 14, fontWeight: "600" },
  memberRowWrap: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  memberRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { fontSize: 13, fontWeight: "700" },
  memberActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  rolePillBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  roleBadge: {
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 8,
    justifyContent: "center",
  },
  rolePillText: { fontSize: 12, fontWeight: "600" },
  removeIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  inlinePanel: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  inlineRow: { flexDirection: "row", gap: 8 },
  transferCard: { padding: 14, gap: 12 },
  transferHeader: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  targetList: { gap: 8 },
  targetRow: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
  },
  confirmTransfer: { gap: 10 },
});
