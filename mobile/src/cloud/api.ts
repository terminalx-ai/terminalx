import { z } from "zod";
import {
  GROK_BUILD_CAPABILITY,
  GROK_BUILD_DISCLOSURE_VERSION,
  type GrokBuildAgent,
  type GrokBuildArtifact,
  type GrokBuildArtifactDownload,
  type GrokBuildEnvironment,
  type GrokBuildLaunchRequest,
  type GrokBuildModel,
  type GrokBuildProviderSummary,
  type GrokBuildRun,
} from "@terminalx/portable/grokBuild";
import { ORGANIZATION_DELETION_REFUSALS, organizationDeletionBlockers } from "@terminalx/portable/organizationDeletion";
import { accountDeletionAttemptSchema, accountDeletionReadSchema, type AccountDeletionAttempt, type AccountDeletionRead } from "../account/deletion";
import { isPhoneMode, type PhoneMode } from "./agent-settings";
import type { CheckpointEnvelope, CommandEnvelope } from "./crypto";
import {
  buildProviderConnectPayload,
  isValidDisconnectDisposition,
  type CloudDisconnectDisposition,
} from "./provider-fields";

/**
 * The account service's cloud workspace API as the phone uses it
 * (`/v1/mobile/orgs/:orgId/…`, terminalx-saas contract §2, §11, §12, §20,
 * §21). Every call carries the signed-in account's access token; the server
 * re-reads membership, role and the workspace's visibility on each one, and a
 * phone is always a `participate` attachment. The phone never receives an
 * organization's compute credentials.
 *
 * Nothing here resumes a stopped workspace on its own. The list and the
 * checkpoints only read. `open` is refused by the server for a stopped
 * workspace, and this client never asks it to reconcile the provider. A
 * workspace is started only when the person asks: by a queued command
 * (`enqueue`), which the server reports back as `wake`, or by `resume`, which
 * only its managers may call (§10). With `wake: false` the server starts
 * nothing and refuses a stopped workspace instead (`WORKSPACE_STOPPED`, §11.2.1).
 */

/** The server's refusal of a `wake: false` command for a workspace that is not running. Nothing was stored. */
export const WORKSPACE_STOPPED = "cloud_workspace_stopped";
/** The capability flag of a server that knows `wake: false`; an older one rejects the key. */
const DO_NOT_WAKE_CAPABILITY = "cloud.workspaces.agent-command-wake.v1";
/**
 * The capability flag of a server whose organization delete route takes a
 * phone's token (terminalx-saas#279). Without it the route takes desktop
 * tokens only, so the phone does not offer deletion.
 */
export const ORGANIZATION_DELETE_CAPABILITY = "organizations.delete.mobile.v1";
/**
 * The capability flag of a server that says its organization create route
 * takes a phone's token (terminalx-saas `organizationCreation`, PRO-526).
 * Without it the phone does not offer creating one.
 */
export const ORGANIZATION_CREATE_CAPABILITY = "organizations.create.mobile.v1";
/**
 * Capability flags for mobile cloud workspace lifecycle & settings routes (PRO-632).
 * Older servers omit these flags, so mobile degrades gracefully without sending unsupported requests.
 */
export const WORKSPACE_ARCHIVE_CAPABILITY = "cloud.workspaces.archive.mobile.v1";
export const WORKSPACE_SETTINGS_CAPABILITY = "cloud.workspaces.settings.mobile.v1";
export const WORKSPACE_SNAPSHOTS_CAPABILITY = "cloud.workspaces.snapshots.mobile.v1";
/**
 * Capability flags for mobile organization cloud schedules / automations routes (PRO-640).
 * Older servers omit these flags so mobile degrades gracefully without sending unsupported requests.
 */
export const ORG_SCHEDULES_CAPABILITY = "cloud.automations.organization.v1";
export const ORG_SCHEDULES_MOBILE_CAPABILITY = "cloud.schedules.mobile.v1";
/**
 * Capability flags for mobile organization member management and ownership transfer (PRO-643).
 * Older servers omit these flags so mobile degrades gracefully without offering unsupported actions.
 */
export const ORG_MEMBERS_MANAGE_CAPABILITY = "organizations.members.manage.mobile.v1";
export const ORG_MEMBERS_MOBILE_CAPABILITY = "organizations.members.mobile.v1";
export const ORG_OWNERSHIP_TRANSFER_CAPABILITY = "organizations.ownership.transfer.mobile.v1";
export const ORG_OWNERSHIP_TRANSFER_ALT_CAPABILITY = "organizations.transferOwnership.mobile.v1";
/** Valid organization membership roles and roles assignable via invite / role change. */
export const ORG_MEMBER_ROLES = ["owner", "admin", "member"] as const;
export type CloudOrgMemberRole = (typeof ORG_MEMBER_ROLES)[number];
export const ORG_ASSIGNABLE_ROLES = ["admin", "member"] as const;
export type CloudOrgAssignableRole = (typeof ORG_ASSIGNABLE_ROLES)[number];
/** Maximum archive retention days accepted by the server (`cloud_workspaces.rs::MAX_ARCHIVE_RETENTION_DAYS`). */
export const MAX_ARCHIVE_RETENTION_DAYS = 365;
/** Organization schedule validation bounds matching `src-tauri/src/cloud_workspaces.rs`. */
export const ORG_SCHEDULE_LIMITS = {
  nameChars: 80,
  promptBytes: 32 * 1024,
  minRunMinutes: 5,
  maxRunMinutes: 240,
  defaultRunMinutes: 60,
} as const;
/** Modes an org scheduled automation may run in. */
export const ORG_SCHEDULE_MODES = ["plan", "manual", "auto", "acceptEdits", "bypassPermissions"] as const;
export type CloudOrgScheduleMode = (typeof ORG_SCHEDULE_MODES)[number];
/** An organization's name as the server takes it, after trimming (`inputValidation.ORGANIZATION_NAME`). */
export const ORGANIZATION_NAME = { min: 2, max: 60 } as const;

// Ask for every registered provider. The names are for servers that predate
// the described-provider contract (PRO-415).
export const SUPPORTED_PROVIDERS = "described,machine0,box,terminalx-cloud";

const CONTRACT_HEADERS = {
  "X-TerminalX-Cloud-Workspace-Contract": "providers-v1",
  "X-TerminalX-Cloud-Workspace-Providers": SUPPORTED_PROVIDERS,
  "X-TerminalX-Cloud-Workspace-Lifecycle": "archive-v1",
  // This app can read automations that tickets start; the server leaves them out for one that cannot.
  "X-TerminalX-Cloud-Ticket-Runs": "v1",
} as const;

/**
 * Why a request got no usable answer, beside its code: `timeout` (no answer in
 * time, so the server may still have acted on it), `network` (it never left
 * the phone or the connection failed), `unreadable` (an error answer that was
 * not the service's JSON).
 */
export type CloudApiFailureReason = "timeout" | "network" | "unreadable";

export class CloudApiError extends Error {
  constructor(
    readonly code: string,
    /** The HTTP status; null when the request never got an answer (offline, timed out). */
    readonly status: number | null,
    readonly reason: CloudApiFailureReason | null = null,
    /** For `organization_delete_blocked`: what is still in the way, as known blocker codes only. */
    readonly blockers: string[] = [],
  ) {
    super(code);
    this.name = "CloudApiError";
  }

  /** The network or the service, not the workspace: what was shown stays, and the request may be tried again. */
  get unreachable(): boolean {
    return this.status === null || this.status >= 500 || this.status === 408 || this.status === 429;
  }

  /**
   * What went wrong, as one of the kinds a screen has words for. A code the
   * server added since this app was built is `unreachable` when its status
   * says the service could not answer, and `unknown` otherwise; the code
   * itself stays on the error.
   */
  get refusal(): CloudRefusal {
    if (this.status === null || this.reason !== null) return "unreachable";
    return REFUSALS[this.code] ?? (this.unreachable ? "unreachable" : "unknown");
  }
}

/**
 * No request was sent: the phone holds no session (signed out, or its refresh was refused). For every screen it is
 * `account_signed_out` like the server's own refusal; only what needs to know that the server said nothing (the
 * account deletion, where the server's 401 means "scheduled") tells it apart (PRO-584).
 */
export class NotSentSignedOutError extends CloudApiError {
  readonly sent = false;
  constructor() {
    super("account_signed_out", 401);
    this.name = "NotSentSignedOutError";
  }
}

/**
 * The kinds of refusal the cloud setup screens tell apart (connecting
 * compute, agent logins, launching a workspace). Each code the account
 * service answers these routes with is one of them (`REFUSALS`).
 */
export type CloudRefusal =
  | "signed-out"
  | "admin-required"
  | "manager-required"
  | "not-found"
  | "provider-not-connected"
  | "provider-needs-attention"
  | "provider-key-invalid"
  | "provider-key-other-account"
  | "provider-permission-denied"
  | "provider-billing-required"
  | "provider-not-offered"
  | "provider-has-machines"
  | "provider-busy"
  | "provider-rate-limited"
  | "provider-unavailable"
  | "plan-required"
  | "limit-reached"
  | "provisioning-paused"
  | "policy-denied"
  | "quote-expired"
  | "idempotency-key-reused"
  | "workspace-busy"
  | "workspace-archived"
  | "operation-not-found"
  | "login-missing"
  | "login-invalid"
  | "login-in-use"
  | "login-check-unavailable"
  | "repository-login-required"
  | "repository-not-accessible"
  | "repository-check-unavailable"
  | "device-login-unavailable"
  | "device-login-not-found"
  | "agent-login-not-found"
  | "rate-limited"
  | "invalid-request"
  | "invalid-response"
  | "unreachable"
  | "unknown";

/** The account service's codes for these routes (terminalx-saas `CloudWorkspaceErrorCode`, the auth middleware's `unauthorized`) and this client's own. */
const REFUSALS: Readonly<Record<string, CloudRefusal>> = {
  account_signed_out: "signed-out",
  unauthorized: "signed-out",
  invalid_access_token: "signed-out",
  organization_admin_required: "admin-required",
  active_organization_required: "admin-required",
  cloud_workspace_manager_required: "manager-required",
  cloud_workspace_not_found: "not-found",
  cloud_provider_not_found: "not-found",
  cloud_provider_connection_required: "provider-not-connected",
  machine0_connection_required: "provider-not-connected",
  cloud_provider_connection_attention_required: "provider-needs-attention",
  cloud_provider_credential_invalid: "provider-key-invalid",
  cloud_provider_account_mismatch: "provider-key-other-account",
  cloud_provider_permission_denied: "provider-permission-denied",
  cloud_provider_billing_required: "provider-billing-required",
  cloud_provider_disabled: "provider-not-offered",
  cloud_provider_creation_disabled: "provider-not-offered",
  cloud_workspace_provider_unsupported: "provider-not-offered",
  cloud_provider_disposition_required: "provider-has-machines",
  cloud_provider_operation_in_progress: "provider-busy",
  cloud_provider_rate_limited: "provider-rate-limited",
  cloud_provider_unavailable: "provider-unavailable",
  cloud_provider_invalid_response: "provider-unavailable",
  machine0_unavailable: "provider-unavailable",
  machine0_invalid_response: "provider-unavailable",
  cloud_workspace_runtime_not_ready: "provider-unavailable",
  terminalx_pro_required: "plan-required",
  cloud_workspace_quota_exceeded: "limit-reached",
  COMPUTE_QUOTA_EXCEEDED: "limit-reached",
  compute_suspended: "policy-denied",
  cloud_workspace_concurrency_exceeded: "limit-reached",
  cloud_workspace_member_concurrency_exceeded: "limit-reached",
  cloud_workspace_create_budget_exceeded: "limit-reached",
  cloud_provisioning_paused: "provisioning-paused",
  cloud_workspace_policy_denied: "policy-denied",
  cloud_workspace_quote_expired: "quote-expired",
  cloud_environment_changed: "quote-expired",
  idempotency_key_reused: "idempotency-key-reused",
  organization_idempotency_key_reused: "idempotency-key-reused",
  organization_idempotency_key_invalid: "invalid-request",
  organization_name_invalid: "invalid-request",
  cloud_workspace_operation_in_progress: "workspace-busy",
  cloud_workspace_active_work: "workspace-busy",
  cloud_workspace_archived: "workspace-archived",
  cloud_workspace_operation_not_found: "operation-not-found",
  cloud_workspace_credential_required: "login-missing",
  cloud_workspace_agent_credential_required: "login-missing",
  cloud_workspace_credential_invalid: "login-invalid",
  cloud_agent_credential_reauth_required: "login-invalid",
  cloud_workspace_credential_in_use: "login-in-use",
  cloud_workspace_credential_verification_unavailable: "login-check-unavailable",
  cloud_workspace_repository_credential_required: "repository-login-required",
  cloud_workspace_repository_not_accessible: "repository-not-accessible",
  cloud_workspace_repository_ref_not_found: "repository-not-accessible",
  cloud_workspace_github_installation_unavailable: "repository-not-accessible",
  cloud_workspace_repository_verification_unavailable: "repository-check-unavailable",
  cloud_workspace_device_auth_unavailable: "device-login-unavailable",
  cloud_workspace_device_auth_not_found: "device-login-not-found",
  cloud_workspace_agent_login_not_found: "agent-login-not-found",
  cloud_workspace_rate_limited: "rate-limited",
  cloud_workspace_request_invalid: "invalid-request",
  cloud_workspace_invalid_response: "invalid-response",
  cloud_workspace_unavailable: "unreachable",
  cloud_workspace_prompt_too_long: "invalid-request",
  cloud_schedule_not_found: "not-found",
  cloud_schedule_run_active: "workspace-busy",
  cloud_schedule_cleanup_pending: "workspace-busy",
  cloud_schedule_revision_conflict: "workspace-busy",
  cloud_schedule_needs_approval: "policy-denied",
  cloud_schedule_runtime_unsupported: "provider-unavailable",
  cloud_schedule_prompt_shell_command: "invalid-request",
  cloud_schedule_prompt_slash_command: "invalid-request",
  cloud_schedule_prompt_file_mention: "invalid-request",
  organization_owner_required: "admin-required",
  organization_member_not_found: "not-found",
  organization_member_already_exists: "invalid-request",
  organization_invite_not_found: "not-found",
  organization_cannot_remove_owner: "policy-denied",
  organization_cannot_demote_sole_owner: "policy-denied",
  organization_ownership_transfer_invalid_target: "invalid-request",
  organization_personal_immutable: "policy-denied",
};

const ROLE = z.enum(["manager", "driver", "viewer", "none"]);
const youSchema = z.object({ role: ROLE, canApprove: z.boolean(), canManageShares: z.boolean().optional() }).passthrough();

const workspaceSchema = z
  .object({
    id: z.string().min(1),
    orgId: z.string().min(1),
    name: z.string(),
    provider: z.string(),
    providerDescriptor: z.object({ label: z.string().trim().min(1) }).nullish().catch(undefined),
    state: z.string(),
    accessMode: z.string().optional(),
    authority: z.string().nullish(),
    you: youSchema.nullish(),
    sharedWith: z.number().int().nonnegative().nullish(),
    createdBy: z.string().nullish(),
    lastActivityAt: z.number().nullish(),
    archivedAt: z.number().nullish(),
    deletedAt: z.number().nullish(),
    idleSuspendMinutes: z.number().int().nonnegative().nullish().catch(undefined),
    machineClassId: z.string().min(1).nullish().catch(undefined),
    // The server's word that the machine is gone at the provider (#1589); a malformed value reads as absent.
    machineMissingAt: z.number().nullish().catch(undefined),
    runtimeActivity: z
      .object({ online: z.boolean().optional(), activeTurns: z.number().optional(), pendingApprovals: z.number().optional(), reportedAt: z.number().optional(), stale: z.boolean().optional() })
      .passthrough()
      .nullish(),
    repositories: z.array(z.object({ identity: z.string().nullish(), fullName: z.string().nullish(), primary: z.boolean().optional() }).passthrough()).nullish(),
    // A launch's first task as the server reports it (contract 19.2): where it is, and once running the tab holding it.
    launch: z
      .object({
        workBranch: z.string().nullish(),
        sessionId: z.string().nullish(),
        tabId: z.string().nullish(),
        phase: z.string().nullish(),
        state: z.string().nullish(),
        agent: z.string().nullish(),
        model: z.string().nullish(),
        effort: z.string().nullish(),
        mode: z.string().nullish(),
        hasPrompt: z.boolean().nullish(),
        category: z.string().nullish(),
        timings: z
          .object({ requestedAt: z.number().nullish(), bootingAt: z.number().nullish(), authenticatingAt: z.number().nullish(), syncingAt: z.number().nullish(), startingAgentAt: z.number().nullish(), runningAt: z.number().nullish(), failedAt: z.number().nullish() })
          .partial()
          .nullish()
          .catch(undefined),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const operationSchema = z.object({ id: z.string(), state: z.string(), action: z.string().nullish(), errorCode: z.string().nullish() }).passthrough();
const snapshotSchema = z.object({ workspace: workspaceSchema, operation: operationSchema }).passthrough();
const listItemSchema = z.object({ workspace: workspaceSchema, latestOperation: operationSchema.nullish() }).passthrough();
const tombstoneSchema = z.object({ id: z.string(), orgId: z.string(), deletedAt: z.number(), expiresAt: z.number() });
const listSchema = z.object({ workspaces: z.array(listItemSchema), tombstones: z.array(tombstoneSchema).optional() }).passthrough();

export type CloudWorkspace = z.infer<typeof workspaceSchema>;
export type CloudWorkspaceItem = z.infer<typeof listItemSchema>;
export type CloudWorkspaceSnapshot = z.infer<typeof snapshotSchema>;
export type CloudTombstone = z.infer<typeof tombstoneSchema>;
export type CloudRole = z.infer<typeof ROLE>;

const organizationSchema = z.object({ orgId: z.string().min(1), name: z.string(), role: z.string(), isPersonal: z.boolean().optional() }).passthrough();
export type CloudOrganization = z.infer<typeof organizationSchema>;
/** The create route's answer (`desktopCreateOrganization`): the new organization and this person's role in it. */
const createdOrganizationSchema = z.object({ id: z.string().min(1), name: z.string(), role: z.string() });

const attachTicketSchema = z.object({ v: z.literal(1), token: z.string().min(1), expiresAt: z.number(), runtimeGeneration: z.number().int().nonnegative(), protocol: z.literal("terminalx-workspace-rpc/1") });
const attachmentSchema = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    state: z.enum(["waiting-for-runtime", "ready"]),
    // A phone never holds runtime scope, whatever its owner's role.
    authority: z.literal("participate"),
    expiresAt: z.number(),
    pairingCode: z.string().min(1).optional(),
    attachTicket: attachTicketSchema.optional(),
  })
  .passthrough();
export type CloudAttachment = z.infer<typeof attachmentSchema>;
export type AttachTicket = z.infer<typeof attachTicketSchema>;

const commandSchema = z
  .object({
    clientCommandId: z.string(),
    tabId: z.string(),
    kind: z.string(),
    state: z.string(),
    actorId: z.string().nullish(),
    keyId: z.string(),
    outcomeCategory: z.string().optional(),
    resultIv: z.string().optional(),
    resultCiphertext: z.string().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .passthrough();
export type CloudCommand = z.infer<typeof commandSchema>;
/** What a queued command did to the workspace's compute (§11.2). */
export type WakeResult = string;

const checkpointMetaSchema = z.object({ tabId: z.string(), epoch: z.number().int(), version: z.number().int(), schemaVersion: z.number().int(), keyId: z.string(), sha256: z.string() }).passthrough();
const checkpointSchema = checkpointMetaSchema.extend({ iv: z.string(), ciphertext: z.string() });
export type CheckpointMeta = z.infer<typeof checkpointMetaSchema>;

const shareSchema = z.object({ userId: z.string(), email: z.string(), name: z.string().nullish(), role: z.enum(["viewer", "driver"]), canApprove: z.boolean(), createdBy: z.string(), createdAt: z.number(), updatedAt: z.number() });
const sharesSchema = z.object({ shares: z.array(shareSchema), you: z.object({ role: ROLE, canApprove: z.boolean(), canManageShares: z.boolean() }) });
export type CloudShare = z.infer<typeof shareSchema>;
export type CloudShares = z.infer<typeof sharesSchema>;

const memberSchema = z.object({ userId: z.string().min(1), email: z.string(), displayName: z.string().nullish(), role: z.string() }).passthrough();
export type CloudMember = z.infer<typeof memberSchema>;

const orgMemberSchema = memberSchema.extend({
  joinedAt: z.number().nullish(),
  status: z.string().nullish(),
});
export type CloudOrgMember = z.infer<typeof orgMemberSchema>;

const orgMemberInviteSchema = z.object({
  id: z.string().min(1).optional(),
  email: z.string().min(1),
  role: z.string().min(1),
  status: z.string().default("pending"),
  invitedAt: z.number().nullish(),
  expiresAt: z.number().nullish(),
  member: orgMemberSchema.nullish(),
}).passthrough();
export type CloudOrgMemberInvite = z.infer<typeof orgMemberInviteSchema>;

const orgOwnershipTransferSchema = z.object({
  organizationId: z.string().min(1),
  previousOwnerUserId: z.string().min(1).nullish(),
  newOwnerUserId: z.string().min(1),
  transferred: z.boolean(),
}).passthrough();
export type CloudOrgOwnershipTransfer = z.infer<typeof orgOwnershipTransferSchema>;

// ── Cloud setup: compute providers, agent logins, launching a workspace ──
//
// The schemas written for these calls drop unknown keys: what the server
// did not promise about a provider, a connection, a login or an operation
// never reaches the app's state. The one exception is the workspace inside a
// lifecycle answer, which is the list's `workspaceSchema` and passes its keys
// through as the list does.

/** The disclosure a person accepts when connecting compute (terminalx-saas `cloudProviderConnection.DISCLOSURE_VERSION`). */
export const PROVIDER_DISCLOSURE_VERSION = "cloud-provider-connections-2026-08-13";
/** What the server takes as an `Idempotency-Key` (`IDEMPOTENCY_KEY_PATTERN`). */
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,128}$/;

/** The only kind of address a screen is ever handed to open. */
const HTTPS_URL = z.string().refine((value) => /^https:\/\/[^\s]+$/.test(value));
const millis = z.number();
const micros = z.number();

const credentialFieldSchema = z.object({
  name: z.string().min(1),
  // A kind this app does not know is treated as a secret: never shown, never kept.
  kind: z.enum(["secret", "text"]).catch("secret"),
  label: z.string(),
  // Anything but an https address is dropped, not shown: the field is still asked for.
  helpUrl: HTTPS_URL.optional().catch(undefined),
});
const providerDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().min(1),
  icon: z.string(),
  order: z.number(),
  description: z.string(),
  billing: z.string(),
  billedByProvider: z.boolean(),
  listed: z.boolean(),
  credentialSource: z.enum(["organization", "platform"]),
  credentialFields: z.array(credentialFieldSchema),
  capabilities: z.object({ pauseResumeWithMemory: z.boolean(), stopStart: z.boolean(), snapshots: z.boolean(), exec: z.boolean(), computeRunsUntilStopped: z.boolean() }),
  offering: z.object({ locations: z.string(), sources: z.string(), machineClasses: z.string(), pricingSource: z.string(), suspendedBilling: z.string() }),
  allowedIdleSuspendMinutes: z.array(z.number()),
  allowedRetentionDays: z.array(z.number()),
});
const providerSchema = z.object({
  id: z.string().min(1),
  displayName: z.string(),
  /** `available`, `not-connected`, `attention-required` or `disabled-for-create`. */
  availability: z.string(),
  canManage: z.boolean(),
  connection: z.object({ state: z.string(), connectedAt: millis, lastValidatedAt: millis.optional(), credentialFingerprint: z.string().optional() }).optional(),
  /** What becomes of a machine the provider releases (`archived` or `destroyed`); the descriptor does not say. */
  capabilities: z.object({ releaseDisposition: z.string() }).optional().catch(undefined),
  descriptor: providerDescriptorSchema,
});
export type CloudProvider = z.infer<typeof providerSchema>;
export type CloudProviderDescriptor = z.infer<typeof providerDescriptorSchema>;
export type CloudProviderCredentialField = z.infer<typeof credentialFieldSchema>;

const providerResourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  kind: z.string(),
  cleanupRequired: z.boolean(),
  currency: z.string(),
  activeHourlyMicros: micros.nullable(),
  suspendedMonthlyMicros: micros.nullable(),
  releaseDisposition: z.string().nullable(),
  operationState: z.string().nullable(),
  deleteAfter: millis.optional(),
});
const providerConnectionSchema = z.object({
  provider: z.string().min(1),
  state: z.enum(["not-connected", "connected", "attention-required"]),
  canManage: z.boolean(),
  credentialVersion: z.number().optional(),
  providerAccount: z.string().optional(),
  operationsBlocked: z.boolean().optional(),
  disconnectDisposition: z.string().optional(),
  disconnectRetention: z.string().optional(),
  retentionDeadline: millis.optional(),
  resources: z.array(providerResourceSchema).optional(),
  credentialFingerprint: z.string().optional(),
  connectedAt: millis.optional(),
  lastValidatedAt: millis.optional(),
});
export type CloudProviderConnection = z.infer<typeof providerConnectionSchema>;

const NETWORK_POLICY = z.enum(["relay-only", "provider-public-network"]);
const selectionSchema = z.object({ sourceId: z.string(), locationId: z.string(), machineClassId: z.string(), idleSuspendMinutes: z.number(), retentionDays: z.number(), networkPolicy: NETWORK_POLICY });
const providerSetupSchema = z.object({
  provider: z.string().min(1),
  credentialFingerprint: z.string(),
  currency: z.string(),
  pricing: z.string(),
  pricingObservedAt: millis,
  sources: z.array(z.object({ id: z.string(), kind: z.string(), label: z.string(), description: z.string().optional() })),
  locations: z.array(z.object({ id: z.string(), label: z.string(), placement: z.string() })),
  machineClasses: z.array(z.object({ id: z.string(), label: z.string(), vcpu: z.number(), memoryMiB: z.number(), diskGiB: z.number(), activeHourlyMicros: micros.optional() })),
  defaults: selectionSchema,
  allowedIdleSuspendMinutes: z.array(z.number()),
  allowedRetentionDays: z.array(z.number()),
  maxIdleSuspendMinutes: z.number().nullish(),
});
export type CloudProviderSetup = z.infer<typeof providerSetupSchema>;

const quoteSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  expiresAt: millis,
  currency: z.string(),
  pricing: z.string(),
  pricingObservedAt: millis,
  activeHourlyMicros: micros,
  alwaysOnThirtyDayMicros: micros,
  estimatedSuspendedMonthlyMicros: micros.optional(),
  configuration: selectionSchema.extend({ sourceLabel: z.string(), locationLabel: z.string(), machineClassLabel: z.string(), vcpu: z.number(), memoryMiB: z.number(), diskGiB: z.number(), architecture: z.string() }),
});
export type CloudQuote = z.infer<typeof quoteSchema>;
/** What a quote is asked for: one choice of each thing the provider's setup offers. */
export type CloudQuoteInput = z.infer<typeof selectionSchema> & { provider: string };

const CHECK_STATUS = z.enum(["verified", "failed"]);
const preflightCheckSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repository"), cloneUrl: z.string().optional(), status: CHECK_STATUS, errorCode: z.string().optional(), retryable: z.boolean().optional() }),
  z.object({ kind: z.literal("credential"), provider: z.string(), credentialId: z.string(), status: CHECK_STATUS, errorCode: z.string().optional(), retryable: z.boolean().optional() }),
  z.object({ kind: z.literal("agent-credential"), agent: z.string().optional(), provider: z.string().optional(), status: CHECK_STATUS, errorCode: z.string().optional(), reason: z.string().optional(), retryable: z.boolean().optional() }),
]);
const preflightSchema = z.object({ version: z.literal(1), ready: z.boolean(), checks: z.array(preflightCheckSchema) });
export type CloudPreflight = z.infer<typeof preflightSchema>;
export type CloudPreflightCheck = z.infer<typeof preflightCheckSchema>;

/** The first task a launch carries (contract 19.1): the agent to start, how, and what it is told first. */
export interface CloudLaunch {
  v: 1;
  /** The runtime's name for the agent: `claude`, `codex`, `cursor`. */
  agent: string;
  /** Left out for the agent's own default. */
  model?: string;
  effort?: string;
  /** Always named, and never bypass: a launch that names no mode starts in bypass (`cloud_agents/launch.rs`). */
  mode: PhoneMode;
  /** Left out for none; otherwise 1 to 32 KB, as typed. */
  prompt?: string;
}

/** What the server takes as a first task's text: at most 32 KB, no NUL (`launchIntentConstants.maxPromptBytes`). */
export const MAX_LAUNCH_PROMPT_BYTES = 32 * 1024;

/** A first task as the server's parser takes it: exactly these keys, and a mode a phone may send. */
function launchBody(launch: CloudLaunch): CloudLaunch {
  const prompt = launch.prompt;
  if (launch.v !== 1 || !/^[a-z0-9-]{1,32}$/.test(launch.agent) || !isPhoneMode(launch.mode)
    || (launch.model !== undefined && !/^[\x21-\x7e]{1,100}$/.test(launch.model))
    || (launch.effort !== undefined && !/^[a-z]{1,16}$/.test(launch.effort))
    || (prompt !== undefined && (!prompt || prompt.includes("\u0000") || new TextEncoder().encode(prompt).length > MAX_LAUNCH_PROMPT_BYTES))) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  return { v: 1, agent: launch.agent, ...(launch.model !== undefined ? { model: launch.model } : {}), ...(launch.effort !== undefined ? { effort: launch.effort } : {}), mode: launch.mode, ...(prompt !== undefined ? { prompt } : {}) };
}

/** What a new workspace starts with: the repositories to clone and the stored logins to install. */
export interface CloudFirstRunSetup {
  /** At most five, each a GitHub clone URL; none for an empty workspace. */
  repositories?: readonly { cloneUrl: string; ref?: string }[];
  /** Ids from `credentials()`, at most four. */
  credentialIds: readonly string[];
}

// An operation as the lifecycle routes answer it. Its raw provisioning `logs` are left out.
const lifecycleOperationSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  type: z.string(),
  action: z.string().optional(),
  state: z.string(),
  stage: z.string().nullable(),
  cancelable: z.boolean(),
  createdAt: millis,
  updatedAt: millis,
  lastProviderContactAt: millis.optional(),
  nextAttemptAt: millis.optional(),
  retryReason: z.string().optional(),
  errorCode: z.string().optional(),
  providerErrorCode: z.string().optional(),
  detailCode: z.string().optional(),
  reason: z.string().optional(),
  reasonDetail: z.string().optional(),
  progress: z.object({ phase: z.string(), retryAt: millis.optional() }).optional(),
  events: z.array(z.object({ code: z.string(), occurredAt: millis })).optional(),
  checkpoint: z.string().optional(),
  checkpointAt: millis.optional(),
  cleanup: z.object({ complete: z.boolean(), items: z.array(z.object({ kind: z.string(), state: z.string(), providerStage: z.string().optional(), expectedBy: millis.optional() })) }).optional(),
});
const lifecycleSchema = z.object({ workspace: workspaceSchema, operation: lifecycleOperationSchema });
export type CloudOperation = z.infer<typeof lifecycleOperationSchema>;
/** A workspace and the operation acting on it: the answer to create, suspend, archive, unarchive, delete, and to reading or cancelling an operation. */
export type CloudLifecycle = z.infer<typeof lifecycleSchema>;

const workspaceIdleSuspendSchema = z.object({
  workspaceId: z.string().min(1),
  idleSuspendMinutes: z.number().int().nonnegative().nullable(),
  allowedIdleSuspendMinutes: z.array(z.number().int().nonnegative()),
  maxIdleSuspendMinutes: z.number().int().nonnegative().nullish(),
});
export type CloudWorkspaceIdleSuspend = z.infer<typeof workspaceIdleSuspendSchema>;

/** Post-launch workspace settings update (auto-stop idle timeout and/or machine size, PRO-632). */
export interface CloudWorkspaceSettingsPatch {
  /** Minutes of inactivity before auto-stop; 0 disables auto-stop. */
  idleSuspendMinutes?: number;
  /** Target machine class id for post-launch resize. */
  machineClassId?: string;
  /** Optional quote id confirming the price impact of a machine resize. */
  quoteId?: string;
  /** Explicit spend confirmation when resizing machine class. */
  confirmProviderSpend?: true;
}

const workspaceSettingsResultSchema = z.object({
  workspace: workspaceSchema,
  operation: lifecycleOperationSchema.nullish(),
});
export type CloudWorkspaceSettingsResult = z.infer<typeof workspaceSettingsResultSchema>;

const workspaceSnapshotItemSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  label: z.string().nullish(),
  state: z.string().min(1),
  kind: z.string().optional(),
  sizeBytes: z.number().nonnegative().nullish(),
  createdAt: millis,
  expiresAt: millis.nullish(),
});
const workspaceSnapshotsSchema = z.object({
  snapshots: z.array(workspaceSnapshotItemSchema),
});
export type CloudWorkspaceSnapshotItem = z.infer<typeof workspaceSnapshotItemSchema>;

/** The agents and services an organization stores a login for. */
export type CloudCredentialProvider = "github" | "codex" | "claude" | "cursor" | "antigravity";
export type CloudCredentialAuthKind = "personal-access-token" | "api-key" | "oauth-credentials-json";
const credentialSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  authKind: z.string(),
  fingerprint: z.string(),
  displayIdentity: z.string().optional(),
  version: z.number(),
  updatedAt: millis,
  /** `connected`, `revoked`, `disconnected` or `sign-in-required`. */
  state: z.string(),
  stateReason: z.string().optional(),
  stateChangedAt: millis.optional(),
  sharedUse: z.string(),
  epoch: z.number(),
  configurerLeft: z.boolean().optional(),
});
/** A stored login as the server describes it: who it is and its state, never the secret. */
export type CloudCredential = z.infer<typeof credentialSchema>;

/**
 * The two things a person agrees to before a login is stored: that the
 * organization's workspaces use it, and that it is installed on their
 * machines. The server refuses a save without both, so the screen that asked
 * passes them; this client never fills them in.
 */
export interface CredentialConsent {
  organizationSharing: true;
  machineInstallation: true;
}

const deviceLoginSchema = z.object({ attemptId: z.string().min(1), deviceAuthId: z.string().min(1), userCode: z.string().min(1), verificationUri: HTTPS_URL, intervalSeconds: z.number().positive(), expiresInSeconds: z.number().positive() });
/** A Codex device login in progress. `userCode` is shown to the person; the rest only names the attempt to the server. */
export type CodexDeviceLogin = z.infer<typeof deviceLoginSchema>;
type DeviceLoginReference = Pick<CodexDeviceLogin, "attemptId" | "deviceAuthId" | "userCode">;
const deviceLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.enum(["failed", "expired", "canceled"]) }),
  z.object({ status: z.literal("complete"), credential: credentialSchema }),
]);
export type CodexDeviceLoginPoll = z.infer<typeof deviceLoginPollSchema>;
const deviceLoginCancelSchema = z.object({ status: z.enum(["waiting", "connected", "expired", "canceled", "failed"]) });
export type CodexDeviceLoginState = z.infer<typeof deviceLoginCancelSchema>["status"];

/** Only open Claude/Anthropic OAuth pages over HTTPS (mirrors desktop `claude_login_page`). */
const CLAUDE_AUTH_URL = z.string().refine((value) => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" &&
      (host === "claude.com" || host.endsWith(".claude.com") || host === "claude.ai" || host.endsWith(".claude.ai") || host === "anthropic.com" || host.endsWith(".anthropic.com"))
    );
  } catch {
    return false;
  }
});
const claudeLoginStartSchema = z.object({
  attemptId: z.string().min(1),
  authorizeUrl: CLAUDE_AUTH_URL,
  expiresInSeconds: z.number().positive(),
  mode: z.enum(["paste", "redirect"]),
});
/** A Claude subscription sign-in attempt in progress: open `authorizeUrl`, then paste back the code it shows. */
export type ClaudeOAuthLogin = z.infer<typeof claudeLoginStartSchema>;
const claudeLoginCompleteSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("complete"), credential: credentialSchema }),
  z.object({ status: z.literal("code-invalid"), attemptsLeft: z.number().int().nonnegative() }),
  z.object({ status: z.enum(["unavailable", "pending", "expired", "canceled", "failed"]) }),
]);
export type ClaudeOAuthLoginComplete = z.infer<typeof claudeLoginCompleteSchema>;
const claudeLoginCancelSchema = z.object({ status: z.enum(["waiting", "connected", "expired", "canceled", "failed"]) });
export type ClaudeOAuthLoginState = z.infer<typeof claudeLoginCancelSchema>["status"];

// ── The GitHub App (PRO-537; terminalx-saas `docs/mobile-github-app.md`) ──

/** The only GitHub address a screen is ever handed to open: a page on github.com itself. */
const GITHUB_URL = z.string().refine((value) => /^https:\/\/github\.com\/\S*$/.test(value));
/** The server takes at most this many repositories in an organization's set. */
export const MAX_GITHUB_REPOSITORIES = 100;
/** The longest `query` the installation's list takes. */
export const MAX_GITHUB_QUERY = 200;

const githubInstallationSchema = z.object({
  /** The TerminalX id: what the repository routes take, never GitHub's own number. */
  id: z.string().min(1),
  accountLogin: z.string(),
  /** `connected`, `suspended` or `revoked`. */
  state: z.string(),
  // Anything but a github.com address is dropped, not opened.
  manageUrl: GITHUB_URL.optional().catch(undefined),
});
const githubRepositorySchema = z.object({
  installationId: z.string().min(1),
  githubRepositoryId: z.number(),
  fullName: z.string().min(1),
  cloneUrl: z.string().nullish(),
  defaultBranch: z.string().nullish(),
  private: z.boolean(),
  /** `accessible`, `missing`, `installation-suspended` or `installation-revoked`. */
  state: z.string(),
  reason: z.string().nullish(),
});
const githubAppSchema = z.object({
  /** False when this server has no GitHub App: nothing to connect. */
  configured: z.boolean(),
  /** True for an owner or admin; a server that does not say so is answering a member. */
  canManage: z.boolean().default(false),
  installations: z.array(githubInstallationSchema),
  /** The organization's set: what its cloud workspaces may clone. */
  repositories: z.array(githubRepositorySchema),
});
/** An organization's GitHub App as this person may see it: its installations and its chosen repositories. */
export type CloudGithubApp = z.infer<typeof githubAppSchema>;
export type CloudGithubInstallation = z.infer<typeof githubInstallationSchema>;
export type CloudGithubRepository = z.infer<typeof githubRepositorySchema>;

const githubConnectStartSchema = z.object({ attemptId: z.string().min(1), installUrl: GITHUB_URL, resumeUrl: GITHUB_URL.optional().catch(undefined), expiresAt: millis });
/**
 * A connect attempt just started. Both addresses carry the attempt's secret
 * `state`: they are opened, and never shown, logged or kept in what is drawn.
 */
export type GithubConnectStart = z.infer<typeof githubConnectStartSchema>;
const githubConnectAttemptSchema = z.object({
  attemptId: z.string().min(1),
  /** `waiting`, `connected`, `canceled`, `expired` or `failed`. */
  state: z.string(),
  expiresAt: millis.optional(),
  installation: z.object({ id: z.string().min(1), accountLogin: z.string(), state: z.string() }).optional(),
  /** `mobile`, `desktop` or `confirmation_page`, on a canceled attempt. */
  canceledBy: z.string().optional(),
  errorCode: z.string().optional(),
});
export type GithubConnectAttempt = z.infer<typeof githubConnectAttemptSchema>;

const githubLiveRepositorySchema = z.object({ githubRepositoryId: z.number(), fullName: z.string().min(1), cloneUrl: z.string().nullish(), defaultBranch: z.string().nullish(), private: z.boolean(), selected: z.boolean() });
const githubLiveRepositoriesSchema = z.object({
  installation: z.object({ id: z.string().min(1), accountLogin: z.string(), state: z.string() }),
  repositories: z.array(githubLiveRepositorySchema),
  /** The installation grants more than the 1,000 the server reads: the list, and a search of it, is incomplete. */
  truncated: z.boolean(),
  /** Chosen repositories the installation no longer makes usable. */
  missing: z.array(z.object({ githubRepositoryId: z.number(), fullName: z.string(), reason: z.string() })),
  manageUrl: GITHUB_URL.optional().catch(undefined),
});
/** What an installation grants right now, as GitHub lists it, with which of them the organization has chosen. */
export type GithubLiveRepositories = z.infer<typeof githubLiveRepositoriesSchema>;
export type GithubLiveRepository = z.infer<typeof githubLiveRepositorySchema>;
/** One entry of the organization's set as it is saved. */
export interface GithubRepositoryChoice { installationId: string; githubRepositoryId: number }

// ── Organization Cloud Schedules / Automations (PRO-640; saas contract §24) ──

const orgScheduleTimingSchema = z.object({
  preset: z.enum(["hourly", "daily", "weekdays", "weekly"]),
  hour: z.number().int().min(0).max(23).default(0),
  minute: z.number().int().min(0).max(59),
  weekdays: z.array(z.string()).default([]),
  timezone: z.string().min(1),
});
export type CloudOrgScheduleTiming = z.infer<typeof orgScheduleTimingSchema>;

// Read as any name: one a newer server added must not make the whole list unreadable.
const orgScheduleGithubFilterSchema = z.object({
  field: z.string().min(1),
  operator: z.string().min(1),
  value: z.string().min(1),
});
export type CloudOrgScheduleGithubFilter = z.infer<typeof orgScheduleGithubFilterSchema>;

/** The events this app can set. A saved automation may have another one (`TICKET_EVENT`, or a newer server's). */
export const ORG_SCHEDULE_GITHUB_EVENTS = [
  "opened",
  "pushed",
  "merged",
  "updated",
  "closed",
  "issueOpened",
  "issueEdited",
  "issueDeleted",
  "issueClosed",
] as const;
export type CloudOrgScheduleGithubEvent = (typeof ORG_SCHEDULE_GITHUB_EVENTS)[number];

const orgScheduleGithubTriggerSchema = z.object({
  repositoryId: z.string().min(1),
  event: z.string().min(1),
  filters: z.array(orgScheduleGithubFilterSchema).default([]),
  allowForkPullRequests: z.boolean().default(false),
});
export type CloudOrgScheduleGithubTrigger = z.infer<typeof orgScheduleGithubTriggerSchema>;

/** Read-only webhook metadata: never exposes a raw webhook secret. */
const orgScheduleWebhookTriggerSchema = z.object({
  url: HTTPS_URL.optional().catch(undefined),
  path: z.string().optional(),
  secretUpdatedAt: millis.nullish(),
});
export type CloudOrgScheduleWebhookTrigger = z.infer<typeof orgScheduleWebhookTriggerSchema>;

const orgScheduleEstimateSchema = z.object({
  currency: z.string(),
  hourlyMicros: micros,
  perRunMaxMinutes: z.number().int().nonnegative().nullish(),
  createPerRunMinutes: z.number().int().nonnegative().nullish(),
  perRunMaxMicros: micros,
  monthlyRuns: z.number().int().nonnegative(),
  monthlyMaxMicros: micros,
  keepsMachineRunning: z.boolean().default(false),
  runningSlots: z.number().int().nonnegative().default(1),
  maxRunsPerDay: z.number().int().nonnegative(),
});
export type CloudOrgScheduleEstimate = z.infer<typeof orgScheduleEstimateSchema>;

const orgScheduleCreatorSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().nullish(),
});
export type CloudOrgScheduleCreator = z.infer<typeof orgScheduleCreatorSchema>;

const orgScheduleRunSchema = z.object({
  id: z.string().min(1),
  scheduledFor: millis,
  trigger: z.string().default(""),
  workspaceId: z.string().nullish(),
  workBranch: z.string().nullish(),
  archiveAt: millis.nullish(),
  archivedAt: millis.nullish(),
  state: z.string().min(1),
  category: z.string().nullish(),
  sessionId: z.string().nullish(),
  tabId: z.string().nullish(),
  startedAt: millis.nullish(),
  finishedAt: millis.nullish(),
  // Of a run a ticket started. Kept as they came and read by `ticketRun` (@terminalx/portable/ticketRuns),
  // which takes what it knows, so a value of another shape never costs the rest of the answer.
  issue: z.unknown().optional(),
  phase: z.unknown().optional(),
  waitReason: z.unknown().optional(),
  needs: z.unknown().optional(),
  note: z.unknown().optional(),
  pr: z.unknown().optional(),
  awake: z.unknown().optional(),
  awakeSeconds: z.unknown().optional(),
  costMicros: z.unknown().optional(),
});
export type CloudOrgScheduleRun = z.infer<typeof orgScheduleRunSchema>;

const orgScheduleSchema = z.object({
  id: z.string().min(1),
  updatedAt: millis.nullish(),
  consoleUrl: HTTPS_URL.nullish().catch(undefined),
  workspaceId: z.string().min(1),
  name: z.string(),
  createdBy: z.string().default(""),
  creator: orgScheduleCreatorSchema.nullish(),
  agent: z.string().min(1),
  model: z.string().nullish(),
  effort: z.string().nullish(),
  mode: z.string().nullish(),
  promptBytes: z.number().int().nonnegative().default(0),
  schedule: orgScheduleTimingSchema.nullish(),
  githubTrigger: orgScheduleGithubTriggerSchema.nullish(),
  webhookTrigger: orgScheduleWebhookTriggerSchema.nullish(),
  workspaceMode: z.enum(["existing", "fresh"]).catch("existing"),
  archiveAfterDays: z.number().int().positive().nullish(),
  archiveOnPrMerge: z.boolean().default(false),
  missedRunPolicy: z.string().default("skip"),
  completionPolicy: z.string().default("suspend"),
  maxRunMinutes: z.number().int().positive().default(ORG_SCHEDULE_LIMITS.defaultRunMinutes),
  /** `"active"` or `"paused"`. */
  state: z.string().min(1),
  pausedReason: z.string().nullish(),
  nextRunAt: millis.nullish(),
  lastRunAt: millis.nullish(),
  estimate: orgScheduleEstimateSchema.nullish(),
  lastRun: orgScheduleRunSchema.nullish(),
  // Of an automation that tickets start, as they came (see the run above).
  autopilot: z.unknown().optional(),
  ticketLimits: z.unknown().optional(),
  tickets: z.unknown().optional(),
  spend: z.unknown().optional(),
  pausedDetail: z.unknown().optional(),
});
export type CloudOrgSchedule = z.infer<typeof orgScheduleSchema> & {
  /** Parts of it could not be read: it is listed, can be paused and deleted, and is edited elsewhere. */
  partlyRead?: true;
};

/**
 * One row of the list. A newer server may describe an automation in a way
 * this app cannot read; it is then listed without what could not be read,
 * since hiding it would hide something that may be spending money, and
 * refusing the answer would hide all the others with it.
 */
const orgScheduleRowSchema = z.unknown().transform((row, context): CloudOrgSchedule => {
  const whole = orgScheduleSchema.safeParse(row);
  if (whole.success) return whole.data;
  const { id, workspaceId, name, agent, state, pausedReason } = (row ?? {}) as Record<string, unknown>;
  const outline = orgScheduleSchema.safeParse({ id, workspaceId, name, agent, state, ...(typeof pausedReason === "string" ? { pausedReason } : {}) });
  if (outline.success) return { ...outline.data, partlyRead: true };
  context.addIssue({ code: "custom", message: "Cloud schedule without an identity" });
  return z.NEVER;
});

const orgSchedulesListSchema = z.object({
  schedules: z.array(orgScheduleRowSchema),
});

const orgScheduleAnswerSchema = z.object({
  schedule: orgScheduleSchema,
});

const orgScheduleDetailSchema = z.object({
  schedule: orgScheduleSchema,
  runs: z.array(orgScheduleRunSchema).default([]),
});

const orgScheduleEditReadSchema = z
  .object({
    schedule: orgScheduleSchema,
    configuration: z.object({ prompt: z.string() }).passthrough().optional(),
    prompt: z.string().optional(),
  })
  .refine((value) => typeof value.configuration?.prompt === "string" || typeof value.prompt === "string", {
    message: "Cloud schedule edit response is missing configuration.prompt",
  });
export interface CloudOrgScheduleEditRead {
  schedule: CloudOrgSchedule;
  prompt: string;
}

const orgScheduleRunAnswerSchema = z.object({
  run: orgScheduleRunSchema,
});

const orgScheduleRunNowSchema = z.object({
  run: orgScheduleRunSchema,
  duplicate: z.boolean().default(false),
});
export type CloudOrgScheduleRunNowResult = z.infer<typeof orgScheduleRunNowSchema>;

/** Input to create an organization cloud schedule / automation (`POST /cloud-schedules`). */
export interface CloudOrgScheduleCreateInput {
  workspaceId: string;
  name: string;
  agent: string;
  model?: string | null;
  effort?: string | null;
  /** Must be one of `ORG_SCHEDULE_MODES` — aliases like `"bypass"` are rejected. */
  mode: CloudOrgScheduleMode;
  prompt: string;
  schedule?: CloudOrgScheduleTiming | null;
  githubTrigger?: CloudOrgScheduleGithubTrigger | null;
  webhookTrigger?: Record<string, never> | null;
  workspaceMode?: "existing" | "fresh";
  archiveAfterDays?: number | null;
  archiveOnPrMerge?: boolean;
  missedRunPolicy?: "skip" | "run-once";
  completionPolicy?: "suspend" | "keep";
  maxRunMinutes?: number;
  /** Explicit acknowledgement that scheduled runs may start billed compute. */
  confirmProviderSpend: true;
}

/** Input to update an organization cloud schedule (`PATCH /cloud-schedules/:id`). */
export interface CloudOrgScheduleUpdateInput {
  workspaceId?: string;
  name?: string;
  agent?: string;
  model?: string | null;
  effort?: string | null;
  mode?: CloudOrgScheduleMode;
  prompt?: string;
  schedule?: CloudOrgScheduleTiming | null;
  githubTrigger?: CloudOrgScheduleGithubTrigger | null;
  webhookTrigger?: Record<string, never> | null;
  workspaceMode?: "existing" | "fresh";
  archiveAfterDays?: number | null;
  archiveOnPrMerge?: boolean;
  missedRunPolicy?: "skip" | "run-once";
  completionPolicy?: "suspend" | "keep";
  maxRunMinutes?: number;
  /** Optimistic concurrency guard matching `schedule.updatedAt`. */
  expectedUpdatedAt?: number;
  confirmProviderSpend?: true;
}

export interface CloudApiOptions {
  /** `https://login.terminalx.ai`. */
  origin: string;
  /** A current access token, refreshed by the caller; null when signed out. */
  accessToken: () => Promise<string | null>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const id = (value: string) => encodeURIComponent(value);

function grokBuildPathId(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !/^[\x21-\x7e]+$/.test(trimmed)
  ) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  return encodeURIComponent(trimmed);
}

export class CloudApi {
  private readonly fetcher: typeof fetch;

  /** The server's clock minus this phone's, from the last answer's `Date` header; 0 until one was read. */
  private clockOffsetMs = 0;

  /** Whether the server knows `wake: false`; null until its capabilities were read. */
  private doNotWakeKnown: boolean | null = null;

  /** Whether the server takes this phone's token for deleting an organization, from the last capabilities read. */
  private phoneDeletion = false;

  /** Whether the server takes this phone's token for creating an organization, from the last capabilities read. */
  private phoneCreation = false;

  /** Whether the server exposes mobile workspace archive/unarchive routes, from the last capabilities read. */
  private phoneArchive = false;

  /** Whether the server exposes mobile post-launch workspace settings routes, from the last capabilities read. */
  private phoneWorkspaceSettings = false;

  /** Whether the server exposes mobile workspace snapshots listing, from the last capabilities read. */
  private phoneWorkspaceSnapshots = false;

  /** Whether the server exposes mobile organization schedules / automations routes, from the last capabilities read. */
  private phoneOrgSchedules = false;

  /** Whether the server exposes mobile organization member management routes (PRO-643). */
  private phoneOrgMembers = false;

  /** Whether the server exposes mobile organization ownership transfer routes (PRO-643). */
  private phoneOrgOwnershipTransfer = false;

  /** Whether the server exposes Grok Build Cloud Agents (`cloud.agents.grok-build.v1`). */
  private phoneGrokBuildCloudAgents = false;

  constructor(private readonly options: CloudApiOptions) {
    this.fetcher = options.fetch ?? fetch;
    // An answer in a shape this app does not know is one thing to every caller: `cloud_workspace_invalid_response`.
    for (const name of ["organizations", "workspaces", "open", "resume", "enqueue", "commands", "commandStatuses", "cancelCommand", "checkpoints", "checkpoint", "members", "shares", "putShare", "revokeShare", "deleteOrganization"] as const) {
      const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const original = self[name]!.bind(this);
      self[name] = (...args) =>
        original(...args).catch((error: unknown) => {
          throw error instanceof z.ZodError ? new CloudApiError("cloud_workspace_invalid_response", 200) : error;
        });
    }
  }

  /**
   * The time by the server's clock. Expiry times the server hands out (an
   * attach ticket, a relay invite) are compared with this, never with the
   * phone's own clock, which may be minutes off.
   */
  serverNow = (): number => Date.now() + this.clockOffsetMs;

  /** The organizations this account belongs to, with its role in each. */
  async organizations(): Promise<CloudOrganization[]> {
    const body = await this.request("POST", "/v1/desktop/auth/capabilities", {});
    const parsed = z.object({ organizations: z.array(organizationSchema), capabilities: z.object({ flags: z.record(z.string(), z.unknown()) }).passthrough().nullish() }).passthrough().parse(body);
    this.doNotWakeKnown = parsed.capabilities?.flags[DO_NOT_WAKE_CAPABILITY] === true;
    this.phoneDeletion = parsed.capabilities?.flags[ORGANIZATION_DELETE_CAPABILITY] === true;
    this.phoneCreation = parsed.capabilities?.flags[ORGANIZATION_CREATE_CAPABILITY] === true;
    this.phoneArchive = parsed.capabilities?.flags[WORKSPACE_ARCHIVE_CAPABILITY] === true;
    this.phoneWorkspaceSettings = parsed.capabilities?.flags[WORKSPACE_SETTINGS_CAPABILITY] === true;
    this.phoneWorkspaceSnapshots = parsed.capabilities?.flags[WORKSPACE_SNAPSHOTS_CAPABILITY] === true;
    this.phoneOrgSchedules =
      parsed.capabilities?.flags[ORG_SCHEDULES_CAPABILITY] === true ||
      parsed.capabilities?.flags[ORG_SCHEDULES_MOBILE_CAPABILITY] === true;
    this.phoneOrgMembers =
      parsed.capabilities?.flags[ORG_MEMBERS_MANAGE_CAPABILITY] === true ||
      parsed.capabilities?.flags[ORG_MEMBERS_MOBILE_CAPABILITY] === true;
    this.phoneOrgOwnershipTransfer =
      parsed.capabilities?.flags[ORG_OWNERSHIP_TRANSFER_CAPABILITY] === true ||
      parsed.capabilities?.flags[ORG_OWNERSHIP_TRANSFER_ALT_CAPABILITY] === true;
    this.phoneGrokBuildCloudAgents =
      parsed.capabilities?.flags[GROK_BUILD_CAPABILITY] === true;
    return parsed.organizations;
  }

  /** Whether the account service exposes Grok Build Cloud Agents (`cloud.agents.grok-build.v1`). */
  hasGrokBuildCloudAgents(): boolean {
    return this.phoneGrokBuildCloudAgents;
  }

  /**
   * Whether a command may be posted with `wake: false`. False for a server
   * that does not say so, and while that could not be read: the caller then
   * decides from the list, as before.
   */
  async doNotWake(): Promise<boolean> {
    if (this.doNotWakeKnown === null) await this.organizations().catch(() => undefined);
    return this.doNotWakeKnown === true;
  }

  /**
   * Send the listed name for the server to recheck with the current role.
   * Only a matching final response commits removal from the catalog.
   */
  async deleteOrganization(orgId: string, confirmationName: string): Promise<void | "pending"> {
    let body: unknown;
    try {
      body = await this.request("POST", `/v1/desktop/orgs/${id(orgId)}/delete`, { confirmationName, deleteCloudResources: true });
    } catch (error) {
      // As the desktop decodes it: a known refusal, or signed out before sending; anything else may have deleted it.
      // The auth middleware refuses a bad bearer with 401 `unauthorized` before the handler runs (#1349).
      if (error instanceof CloudApiError && error.status === 401 && error.code === "unauthorized") throw new CloudApiError("invalid_access_token", 401);
      if (error instanceof CloudApiError && (error.code === "account_signed_out" || (ORGANIZATION_DELETION_REFUSALS as readonly string[]).includes(error.code))) throw error;
      throw new CloudApiError("organization_delete_outcome_unknown", error instanceof CloudApiError ? error.status : null);
    }
    const answer = z.object({ organizationId: z.string(), deleted: z.boolean(), pending: z.boolean().optional() }).passthrough().safeParse(body);
    if (answer.success && answer.data.organizationId === orgId && !answer.data.deleted && answer.data.pending) return "pending";
    if (!answer.success || answer.data.organizationId !== orgId || answer.data.deleted !== true || answer.data.pending) throw new CloudApiError("organization_delete_outcome_unknown", 200);
  }

  /**
   * The signed-in person's own account deletion (PRO-584, terminalx-saas
   * `docs/account-deletion.md`): what stands in the way, what goes, whether
   * the sign-in is recent enough to confirm, and the latest attempt.
   */
  async accountDeletion(): Promise<AccountDeletionRead> {
    return read(accountDeletionReadSchema, await this.request("GET", ACCOUNT_DELETION));
  }

  /**
   * Confirm: the server stops the running cloud workspaces, then schedules the
   * deletion and signs out every device. `confirmationEmail` is what the
   * person typed, trimmed; the server checks it against the account's address.
   * Answers the attempt, `stopping` or
   * already `scheduled`; a refusal is a `CloudApiError` with its stable code.
   */
  async requestAccountDeletion(confirmationEmail: string): Promise<AccountDeletionAttempt> {
    return read(accountDeletionAttemptSchema, await this.request("POST", ACCOUNT_DELETION, { confirmationEmail }));
  }

  /** The "deletion cancelled" notice was shown; the server stops sending it. */
  async acknowledgeAccountDeletionNotice(): Promise<void> {
    await this.request("POST", `${ACCOUNT_DELETION}/notice`, {});
  }

  /** Whether this server deletes organizations for a phone, as of the last organizations read. */
  deletesOrganizations(): boolean {
    return this.phoneDeletion;
  }

  /** Whether this server creates organizations for a phone, as of the last organizations read. */
  createsOrganizations(): boolean {
    return this.phoneCreation;
  }

  /** Whether this server supports workspace archive/unarchive from mobile, as of the last organizations read. */
  archivesWorkspaces(): boolean {
    return this.phoneArchive;
  }

  /** Whether this server supports post-launch workspace settings patch from mobile, as of the last organizations read. */
  updatesWorkspaceSettings(): boolean {
    return this.phoneWorkspaceSettings;
  }

  /** Whether this server supports listing workspace snapshots from mobile, as of the last organizations read. */
  listsWorkspaceSnapshots(): boolean {
    return this.phoneWorkspaceSnapshots;
  }

  /** Whether this server supports managing organization cloud schedules / automations from mobile, as of the last organizations read. */
  managesOrgSchedules(): boolean {
    return this.phoneOrgSchedules;
  }

  /** Whether this server supports inviting, changing roles, and removing organization members from mobile (PRO-643). */
  managesOrgMembers(): boolean {
    return this.phoneOrgMembers;
  }

  /** Whether this server supports transferring organization ownership from mobile (PRO-643). */
  transfersOrgOwnership(): boolean {
    return this.phoneOrgOwnershipTransfer;
  }

  /**
   * Create an organization, of which this person becomes the owner (PRO-526).
   * The server asks for a name only. One `idempotencyKey` names one attempt
   * at one name: sent again after a lost answer it returns the organization
   * the first request made, never a second one; with another name the server
   * refuses it (`organization_idempotency_key_reused`).
   */
  async createOrganization(name: string, idempotencyKey: string): Promise<CloudOrganization> {
    const trimmed = name.trim();
    // Refused here as the server would refuse it, so nothing is sent that cannot be taken.
    if (trimmed.length < ORGANIZATION_NAME.min || trimmed.length > ORGANIZATION_NAME.max) throw new CloudApiError("organization_name_invalid", 400);
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new CloudApiError("organization_idempotency_key_invalid", 400);
    const created = read(createdOrganizationSchema, await this.request("POST", "/v1/desktop/orgs", { name: trimmed }, { "Idempotency-Key": idempotencyKey }));
    // A team organization: the server makes a personal one only at sign-up.
    return { orgId: created.id, name: created.name, role: created.role, isPersonal: false };
  }

  /** An organization's workspaces as this person may see them. Reading the list never starts compute. */
  async workspaces(orgId: string): Promise<{ workspaces: CloudWorkspaceItem[]; tombstones: CloudTombstone[] }> {
    const list = listSchema.parse(await this.request("GET", `${base(orgId)}/cloud-workspaces`));
    // A row for another organization is not this one's.
    if (list.workspaces.some((item) => item.workspace.orgId !== orgId)) throw new CloudApiError("cloud_workspace_invalid_response", 200);
    return { workspaces: list.workspaces, tombstones: list.tombstones ?? [] };
  }

  /**
   * Ask for an attachment to a running workspace. The server refuses a
   * stopped one (`cloud_workspace_not_found`) and resumes nothing; the
   * provider is never asked to reconcile from here.
   */
  async open(orgId: string, workspaceId: string, clientInstallationId: string, options: { refreshPairing?: boolean } = {}): Promise<CloudAttachment> {
    const body = { clientInstallationId, ...(options.refreshPairing ? { refreshPairing: true } : {}) };
    return attachmentSchema.parse(await this.request("POST", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/open?attachTicket=1`, body));
  }

  /**
   * Start a stopped workspace, as the person asked. The server allows it to
   * the workspace's managers (its creator, organization owners and admins)
   * and refuses anyone else (`cloud_workspace_manager_required`). It answers
   * with the workspace and the queued operation; the list says when it runs.
   */
  async resume(orgId: string, workspaceId: string): Promise<CloudWorkspaceSnapshot> {
    const parsed = snapshotSchema.safeParse(await this.request("POST", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/resume`, {}));
    // An answer this app cannot read is said as such, not as a failure with no reason (#1290).
    if (!parsed.success) throw new CloudApiError("cloud_workspace_invalid_response", 200);
    const snapshot = parsed.data;
    // An answer about another workspace is not the answer to this request.
    if (snapshot.workspace.id !== workspaceId || snapshot.workspace.orgId !== orgId) throw new CloudApiError("cloud_workspace_invalid_response", 200);
    return snapshot;
  }

  /**
   * Queue an encrypted command. The same envelope may be posted again: the
   * server answers with the first outcome. With `wake: false` (only for a
   * server where `doNotWake()`) nothing is started: a workspace that is not
   * running is refused with `WORKSPACE_STOPPED` and the command is not stored.
   */
  async enqueue(orgId: string, workspaceId: string, envelope: CommandEnvelope, options: { wake?: boolean } = {}): Promise<{ command: CloudCommand; existing: boolean; wake: WakeResult | null }> {
    const body = options.wake === false ? { ...envelope, wake: false } : envelope;
    const answer = z.object({ command: commandSchema, existing: z.boolean().optional(), wake: z.string().nullish() }).parse(await this.request("POST", `${mailbox(orgId, workspaceId)}`, body));
    return { command: answer.command, existing: answer.existing ?? false, wake: answer.wake ?? null };
  }

  async commands(orgId: string, workspaceId: string, tabId?: string): Promise<CloudCommand[]> {
    const query = tabId ? `?tabId=${id(tabId)}` : "";
    return z.object({ commands: z.array(commandSchema) }).parse(await this.request("GET", `${mailbox(orgId, workspaceId)}${query}`)).commands;
  }

  /** At most 100 ids per call (§11.1). */
  async commandStatuses(orgId: string, workspaceId: string, clientCommandIds: string[]): Promise<CloudCommand[]> {
    const out: CloudCommand[] = [];
    for (let index = 0; index < clientCommandIds.length; index += 100) {
      const answer = await this.request("POST", `${mailbox(orgId, workspaceId)}/status`, { v: 1, clientCommandIds: clientCommandIds.slice(index, index + 100) });
      out.push(...z.object({ commands: z.array(commandSchema) }).parse(answer).commands);
    }
    return out;
  }

  async cancelCommand(orgId: string, workspaceId: string, clientCommandId: string): Promise<CloudCommand> {
    return z.object({ command: commandSchema }).parse(await this.request("POST", `${mailbox(orgId, workspaceId)}/${id(clientCommandId)}/cancel`, {})).command;
  }

  async checkpoints(orgId: string, workspaceId: string): Promise<CheckpointMeta[]> {
    return z.object({ checkpoints: z.array(checkpointMetaSchema) }).parse(await this.request("GET", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/transcript-checkpoints`)).checkpoints;
  }

  /** The newest checkpoint of a tab after `(epoch, version)`, still encrypted; null when there is none newer. */
  async checkpoint(orgId: string, workspaceId: string, tabId: string, after?: { epoch: number; version: number } | null): Promise<CheckpointEnvelope | null> {
    const query = after ? `?afterEpoch=${after.epoch}&afterVersion=${after.version}` : "";
    try {
      const answer = z.object({ checkpoint: checkpointSchema.nullable() }).parse(await this.request("GET", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/transcript-checkpoints/${id(tabId)}${query}`));
      return answer.checkpoint;
    } catch (error) {
      if (error instanceof CloudApiError && error.code === "cloud_workspace_transcript_checkpoint_not_found") return null;
      throw error;
    }
  }

  /** The organization's members: the names behind user ids, and the people a workspace can be shared with. */
  async members(orgId: string): Promise<CloudMember[]> {
    return z.object({ members: z.array(memberSchema) }).passthrough().parse(await this.request("GET", `/v1/desktop/orgs/${id(orgId)}/members`)).members;
  }

  // ── Organization Member & Ownership Administration (PRO-643) ──

  /** Lists an organization's members with role and membership status metadata. */
  async listOrgMembers(orgId: string): Promise<CloudOrgMember[]> {
    const cleanOrgId = orgId.trim();
    if (!cleanOrgId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    return read(
      z.object({ members: z.array(orgMemberSchema) }).passthrough(),
      await this.request("GET", `/v1/desktop/orgs/${id(cleanOrgId)}/members`),
    ).members;
  }

  /**
   * Invites a new member to an organization by email with an assignable role (`admin` or `member`).
   * Gate UI on `managesOrgMembers()` so older servers degrade cleanly.
   */
  async inviteOrgMember(
    orgId: string,
    input: { email: string; role: CloudOrgAssignableRole },
  ): Promise<CloudOrgMemberInvite> {
    const cleanOrgId = orgId.trim();
    const email = input.email.trim().toLowerCase();
    if (!cleanOrgId || !isValidOrgInviteEmail(email) || !isAssignableOrgRole(input.role)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const raw = await this.request("POST", `/v1/desktop/orgs/${id(cleanOrgId)}/members/invitations`, {
      email,
      role: input.role,
    });
    const unwrapped = raw && typeof raw === "object" && "invitation" in raw
      ? (raw as { invitation: unknown }).invitation
      : raw;
    return read(orgMemberInviteSchema, unwrapped);
  }

  /**
   * Updates an organization member's role (`admin` or `member`).
   * Ownership changes must use `transferOrgOwnership()`.
   */
  async updateOrgMemberRole(
    orgId: string,
    userId: string,
    role: CloudOrgAssignableRole,
  ): Promise<CloudOrgMember> {
    const cleanOrgId = orgId.trim();
    const cleanUserId = userId.trim();
    if (!cleanOrgId || !cleanUserId || !isAssignableOrgRole(role)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const raw = await this.request(
      "PATCH",
      `/v1/desktop/orgs/${id(cleanOrgId)}/members/${id(cleanUserId)}`,
      { role },
    );
    const unwrapped = raw && typeof raw === "object" && "member" in raw
      ? (raw as { member: unknown }).member
      : raw;
    const member = read(orgMemberSchema, unwrapped);
    if (member.userId !== cleanUserId) throw invalidResponse();
    return member;
  }

  /** Removes a member from an organization. Gate UI on `managesOrgMembers()`. */
  async removeOrgMember(orgId: string, userId: string): Promise<void> {
    const cleanOrgId = orgId.trim();
    const cleanUserId = userId.trim();
    if (!cleanOrgId || !cleanUserId) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    await this.request("DELETE", `/v1/desktop/orgs/${id(cleanOrgId)}/members/${id(cleanUserId)}`);
  }

  /**
   * Transfers organization ownership to an existing member (`targetUserId`).
   * Requires the exact organization name as confirmation. Gate UI on `transfersOrgOwnership()`.
   */
  async transferOrgOwnership(
    orgId: string,
    input: { targetUserId: string; confirmationName: string },
  ): Promise<CloudOrgOwnershipTransfer> {
    const cleanOrgId = orgId.trim();
    const targetUserId = input.targetUserId.trim();
    const confirmationName = input.confirmationName.trim();
    if (!cleanOrgId || !targetUserId || !confirmationName) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const answer = read(
      orgOwnershipTransferSchema,
      await this.request("POST", `/v1/desktop/orgs/${id(cleanOrgId)}/transfer-ownership`, {
        targetUserId,
        confirmationName,
      }),
    );
    if (
      answer.organizationId !== cleanOrgId ||
      answer.newOwnerUserId !== targetUserId ||
      answer.transferred !== true
    ) {
      throw invalidResponse();
    }
    return answer;
  }

  shares(orgId: string, workspaceId: string): Promise<CloudShares> {
    return this.request("GET", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/shares`).then((body) => sharesSchema.parse(body));
  }

  async putShare(orgId: string, workspaceId: string, userId: string, share: { role: "viewer" | "driver"; canApprove: boolean }): Promise<CloudShare> {
    const answer = await this.request("PUT", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/shares/${id(userId)}`, { v: 1, role: share.role, canApprove: share.canApprove });
    const parsed = z.object({ share: shareSchema }).passthrough().parse(answer).share;
    // An answer about someone else is not the answer to this request.
    if (parsed.userId !== userId) throw new CloudApiError("cloud_workspace_invalid_response", 200);
    return parsed;
  }

  async revokeShare(orgId: string, workspaceId: string, userId: string): Promise<void> {
    await this.request("DELETE", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/shares/${id(userId)}`);
  }

  // ── Compute providers ──

  /** The compute providers this organization may use, in the server's order, with each one's connection as this person may see it. */
  async providers(orgId: string): Promise<CloudProvider[]> {
    return read(z.object({ providers: z.array(providerSchema) }), await this.request("GET", `${base(orgId)}/cloud-providers`)).providers;
  }

  /**
   * Connect a provider with the organization's own key: the value of the one
   * field its `credentialFields` asks for, sent as it is. Every provider the
   * server registers asks for one; a provider that asks for several is not
   * connected from here until the server says how they are sent. The key
   * goes to the server in this one request and nowhere else: this client
   * keeps no copy, and the answer describes the connection by fingerprint only.
   */
  async connectProvider(orgId: string, providerId: string, credential: string, accepted: { providerBilling: true; organizationUse: true }): Promise<CloudProviderConnection> {
    // Refused here as the server would, before anything is sent.
    if (typeof credential !== "string" || !credential) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const body = {
      credential,
      disclosure: { version: PROVIDER_DISCLOSURE_VERSION, providerBillingAccepted: accepted.providerBilling, organizationUseAccepted: accepted.organizationUse },
    };
    return connectionFor(providerId, await this.request("POST", `${base(orgId)}/cloud-providers/${id(providerId)}/connect`, body, {}, [credential]));
  }

  /** Reads a single provider's detailed connection state, including active managed resources for guided disconnect (PRO-643). */
  async providerConnection(orgId: string, providerId: string): Promise<CloudProviderConnection> {
    return connectionFor(providerId, await this.request("GET", `${base(orgId)}/cloud-providers/${id(providerId)}`));
  }

  /**
   * Connect a single- or multi-field compute provider against its descriptor's
   * `credentialFields` schema (PRO-643). Single-field `"credential"` providers
   * use `{ credential }`, while multi-field providers send `{ credentials }`.
   * All secret values are registered with the error echo filter and never retained.
   */
  async connectProviderFields(
    orgId: string,
    providerId: string,
    fields: readonly CloudProviderCredentialField[],
    values: Readonly<Record<string, string | undefined>>,
    accepted: { providerBilling: true; organizationUse: true },
  ): Promise<CloudProviderConnection> {
    const payload = buildProviderConnectPayload(fields, values);
    if (!payload) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const disclosure = {
      version: PROVIDER_DISCLOSURE_VERSION,
      providerBillingAccepted: accepted.providerBilling,
      organizationUseAccepted: accepted.organizationUse,
    };
    const body = payload.mode === "single"
      ? { credential: payload.credential, disclosure }
      : { credentials: payload.credentials, disclosure };
    return connectionFor(
      providerId,
      await this.request("POST", `${base(orgId)}/cloud-providers/${id(providerId)}/connect`, body, {}, payload.secrets),
    );
  }

  /**
   * Disconnect a provider. When the provider still holds machines, callers can
   * pass a guided `disposition` (`"retain"`, `"archive"`, or `"destroy"`, PRO-643).
   * Calling without options preserves the `{}` request body for older flows.
   */
  async disconnectProvider(
    orgId: string,
    providerId: string,
    options?: { disposition?: CloudDisconnectDisposition },
  ): Promise<CloudProviderConnection> {
    if (options?.disposition !== undefined && !isValidDisconnectDisposition(options.disposition)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = options?.disposition ? { disposition: options.disposition } : {};
    return connectionFor(providerId, await this.request("POST", `${base(orgId)}/cloud-providers/${id(providerId)}/disconnect`, body));
  }

  // ── Launching a workspace ──

  /** What a connected provider offers right now: images, locations, machine sizes and its defaults. */
  async providerSetup(orgId: string, providerId: string): Promise<CloudProviderSetup> {
    const setup = read(providerSetupSchema, await this.request("GET", `${base(orgId)}/cloud-workspaces/setup?provider=${id(providerId)}`));
    if (setup.provider !== providerId) throw invalidResponse();
    return setup;
  }

  /** Price one choice. The quote is what `createWorkspace` launches, and it expires (`expiresAt`, by `serverNow()`). */
  async quote(orgId: string, input: CloudQuoteInput): Promise<CloudQuote> {
    const body = { provider: input.provider, sourceId: input.sourceId, locationId: input.locationId, machineClassId: input.machineClassId, idleSuspendMinutes: input.idleSuspendMinutes, retentionDays: input.retentionDays, networkPolicy: input.networkPolicy };
    const quote = read(quoteSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces/quote`, body));
    if (quote.provider !== input.provider) throw invalidResponse();
    return quote;
  }

  /** Check a setup before paying for a machine: that each repository can be cloned and each login still works. Nothing is created. */
  async preflight(orgId: string, setup: CloudFirstRunSetup): Promise<CloudPreflight> {
    return read(preflightSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces/preflight`, { setup: firstRun(setup) }));
  }

  /**
   * Launch a workspace from a quote. `confirmProviderSpend` is the person's
   * own yes to the quoted price. `idempotencyKey` names this one launch:
   * make it once when the person confirms and send the same key on every
   * retry. After a timeout the server may already have started the machine;
   * the same key with the same input then answers with that first launch
   * instead of starting a second, and with a different input it is refused
   * (`idempotency-key-reused`).
   *
   * `launch` is the first task (PRO-547): the runtime starts that agent in
   * the new workspace and sends it the prompt once. Its mode is always one a
   * phone may name; anything else is refused here, before anything is sent.
   */
  async createWorkspace(orgId: string, input: { name: string; quoteId: string; confirmProviderSpend: true; setup?: CloudFirstRunSetup; launch?: CloudLaunch }, idempotencyKey: string): Promise<CloudLifecycle> {
    // Refused here as the server would, before anything is sent.
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const body = { name: input.name, quoteId: input.quoteId, confirmProviderSpend: input.confirmProviderSpend, ...(input.setup ? { setup: firstRun(input.setup) } : {}), ...(input.launch ? { launch: launchBody(input.launch) } : {}) };
    const answer = read(lifecycleSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces`, body, { "Idempotency-Key": idempotencyKey }));
    if (answer.workspace.orgId !== orgId || answer.operation.workspaceId !== answer.workspace.id) throw invalidResponse();
    return answer;
  }

  /** Stop a running workspace, as its managers may. */
  suspend(orgId: string, workspaceId: string): Promise<CloudLifecycle> {
    return this.lifecycle(orgId, workspaceId, "suspend");
  }

  /**
   * Archive a workspace (PRO-632, contract §10.1), as its managers may.
   * Gate UI on `archivesWorkspaces()` so older servers degrade gracefully.
   */
  async archiveWorkspace(orgId: string, workspaceId: string, options: { force?: boolean; retentionDays?: number } = {}): Promise<CloudLifecycle> {
    if (options.retentionDays !== undefined && (!Number.isInteger(options.retentionDays) || options.retentionDays < 1 || options.retentionDays > MAX_ARCHIVE_RETENTION_DAYS)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = {
      ...(options.force ? { force: true } : {}),
      ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
    };
    const answer = read(lifecycleSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/archive`, body));
    if (answer.workspace.id !== workspaceId || answer.workspace.orgId !== orgId || answer.operation.workspaceId !== workspaceId) throw invalidResponse();
    return answer;
  }

  /**
   * Take an archived workspace out of the archive (PRO-632, contract §10.1).
   * It stays suspended until explicitly resumed. Gate UI on `archivesWorkspaces()`.
   */
  async unarchiveWorkspace(orgId: string, workspaceId: string): Promise<CloudLifecycle> {
    const answer = read(lifecycleSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/unarchive`, {}));
    if (answer.workspace.id !== workspaceId || answer.workspace.orgId !== orgId || answer.operation.workspaceId !== workspaceId) throw invalidResponse();
    return answer;
  }

  /**
   * Read the workspace's auto-stop idle suspend window and allowed choices (PRO-410 / PRO-632).
   * Gate UI on `updatesWorkspaceSettings()`.
   */
  async idleSuspend(orgId: string, workspaceId: string): Promise<CloudWorkspaceIdleSuspend> {
    const answer = read(workspaceIdleSuspendSchema, await this.request("GET", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/idle-suspend`));
    if (answer.workspaceId !== workspaceId) throw invalidResponse();
    return answer;
  }

  /**
   * Patch post-launch workspace settings: auto-stop idle timeout and/or machine size (PRO-632).
   * Gate UI on `updatesWorkspaceSettings()` so older servers degrade gracefully.
   */
  async patchWorkspaceSettings(orgId: string, workspaceId: string, patch: CloudWorkspaceSettingsPatch): Promise<CloudWorkspaceSettingsResult> {
    const hasIdle = patch.idleSuspendMinutes !== undefined;
    const hasMachine = patch.machineClassId !== undefined;
    if (!hasIdle && !hasMachine) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    if (hasIdle && (!Number.isInteger(patch.idleSuspendMinutes) || patch.idleSuspendMinutes! < 0)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const machineClassId = hasMachine ? patch.machineClassId!.trim() : undefined;
    if (hasMachine && (!machineClassId || machineClassId.length > 128)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const quoteId = patch.quoteId !== undefined ? patch.quoteId.trim() : undefined;
    if (patch.quoteId !== undefined && (!quoteId || quoteId.length > 128)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = {
      ...(hasIdle ? { idleSuspendMinutes: patch.idleSuspendMinutes } : {}),
      ...(machineClassId !== undefined ? { machineClassId } : {}),
      ...(quoteId !== undefined ? { quoteId } : {}),
      ...(patch.confirmProviderSpend ? { confirmProviderSpend: true } : {}),
    };
    const answer = read(workspaceSettingsResultSchema, await this.request("PATCH", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/settings`, body));
    if (answer.workspace.id !== workspaceId || answer.workspace.orgId !== orgId) throw invalidResponse();
    if (answer.operation && answer.operation.workspaceId !== workspaceId) throw invalidResponse();
    if (hasIdle && answer.workspace.idleSuspendMinutes !== undefined && answer.workspace.idleSuspendMinutes !== null && answer.workspace.idleSuspendMinutes !== patch.idleSuspendMinutes) {
      throw invalidResponse();
    }
    return answer;
  }

  /**
   * List snapshots available for a workspace (PRO-632).
   * Gate UI on `listsWorkspaceSnapshots()` so older servers degrade gracefully.
   */
  async snapshots(orgId: string, workspaceId: string): Promise<CloudWorkspaceSnapshotItem[]> {
    const answer = read(workspaceSnapshotsSchema, await this.request("GET", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/snapshots`));
    if (answer.snapshots.some((snapshot) => snapshot.workspaceId !== undefined && snapshot.workspaceId !== workspaceId)) {
      throw invalidResponse();
    }
    return answer.snapshots;
  }

  /** Delete a workspace and release its machine, as its managers may. The answer's operation reports the cleanup. */
  deleteWorkspace(orgId: string, workspaceId: string): Promise<CloudLifecycle> {
    return this.lifecycle(orgId, workspaceId, "delete");
  }

  private async lifecycle(orgId: string, workspaceId: string, action: "suspend" | "delete"): Promise<CloudLifecycle> {
    const answer = read(lifecycleSchema, await this.request("POST", `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/${action}`, {}));
    // An answer about another workspace is not the answer to this request.
    if (answer.workspace.id !== workspaceId || answer.workspace.orgId !== orgId || answer.operation.workspaceId !== workspaceId) throw invalidResponse();
    return answer;
  }

  // ── Operations ──

  /** How far an operation is: its state, stage and progress, with the workspace as it now stands. */
  async operation(orgId: string, operationId: string): Promise<CloudLifecycle> {
    return operationFor(orgId, operationId, await this.request("GET", `${base(orgId)}/cloud-workspace-operations/${id(operationId)}`));
  }

  /** Ask a running operation to stop (only while it is `cancelable`). The answer says whether it has yet. */
  async cancelOperation(orgId: string, operationId: string): Promise<CloudLifecycle> {
    return operationFor(orgId, operationId, await this.request("POST", `${base(orgId)}/cloud-workspace-operations/${id(operationId)}/cancel`, {}));
  }

  // ── Agent logins ──

  /** The logins the organization stores for its workspaces, for its owners and admins. */
  async credentials(orgId: string): Promise<CloudCredential[]> {
    return read(z.object({ credentials: z.array(credentialSchema) }), await this.request("GET", `${base(orgId)}/cloud-workspace-credentials`)).credentials;
  }

  /**
   * Store or replace the organization's login for one agent or service. The
   * secret goes to the server in this one request and nowhere else: this
   * client keeps no copy, and the answer names the login by fingerprint only.
   */
  async saveCredential(orgId: string, provider: CloudCredentialProvider, input: { authKind: CloudCredentialAuthKind; secret: string; displayIdentity?: string | null; sharedUse?: "organization" | "managers" }, consent: CredentialConsent): Promise<CloudCredential> {
    const body = {
      authKind: input.authKind,
      secret: input.secret,
      displayIdentity: input.displayIdentity ?? null,
      ...(input.sharedUse ? { sharedUse: input.sharedUse } : {}),
      confirmOrganizationSharing: consent.organizationSharing,
      confirmMachineInstallation: consent.machineInstallation,
    };
    return credentialFor(provider, await this.request("PUT", `${base(orgId)}/cloud-workspace-credentials/${id(provider)}`, body, {}, [input.secret]));
  }

  /** Remove a stored login. Refused while a workspace was set up with it (`login-in-use`). */
  async deleteCredential(orgId: string, provider: CloudCredentialProvider): Promise<void> {
    await this.request("DELETE", `${base(orgId)}/cloud-workspace-credentials/${id(provider)}`);
  }

  /** Stop workspaces from being handed a login, without removing it. Saving it again makes it usable. */
  async revokeCredential(orgId: string, provider: CloudCredentialProvider): Promise<CloudCredential> {
    return credentialFor(provider, await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/${id(provider)}/revoke`, {}));
  }

  /** Begin "Sign in with ChatGPT" for Codex: the code to show and where the person enters it. */
  async startCodexLogin(orgId: string): Promise<CodexDeviceLogin> {
    return read(deviceLoginSchema, await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/codex/device-start`, {}));
  }

  /**
   * Ask whether the person finished signing in; no sooner than every
   * `intervalSeconds`. `complete` carries the login the server stored: the
   * tokens themselves never come to the phone.
   */
  async pollCodexLogin(orgId: string, login: DeviceLoginReference, consent: CredentialConsent): Promise<CodexDeviceLoginPoll> {
    const body = { attemptId: login.attemptId, deviceAuthId: login.deviceAuthId, userCode: login.userCode, confirmOrganizationSharing: consent.organizationSharing, confirmMachineInstallation: consent.machineInstallation };
    const answer = read(deviceLoginPollSchema, await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/codex/device-poll`, body));
    if (answer.status === "complete" && answer.credential.provider !== "codex") throw invalidResponse();
    return answer;
  }

  /** Give up a device login. The answer is where the attempt ended, which is `connected` when the sign-in won the race. */
  async cancelCodexLogin(orgId: string, login: DeviceLoginReference): Promise<CodexDeviceLoginState> {
    const body = { attemptId: login.attemptId, deviceAuthId: login.deviceAuthId, userCode: login.userCode };
    return read(deviceLoginCancelSchema, await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/codex/device-cancel`, body)).status;
  }

  /** Begin "Sign in with Claude": returns the Anthropic/Claude OAuth URL to open in a browser. */
  async startClaudeLogin(orgId: string): Promise<ClaudeOAuthLogin> {
    return read(claudeLoginStartSchema, await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/claude/login-start`, {}));
  }

  /**
   * Finish "Sign in with Claude" with the authentication code (or callback URL) pasted
   * back after signing in on Claude's page. The code is redacted from any error strings
   * and the resulting OAuth tokens stay on the server.
   */
  async completeClaudeLogin(orgId: string, attemptId: string, code: string, consent: CredentialConsent): Promise<ClaudeOAuthLoginComplete> {
    const body = {
      attemptId,
      code,
      confirmOrganizationSharing: consent.organizationSharing,
      confirmMachineInstallation: consent.machineInstallation,
    };
    const answer = read(
      claudeLoginCompleteSchema,
      await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/claude/login-complete`, body, {}, [code]),
    );
    if (answer.status === "complete" && answer.credential.provider !== "claude") throw invalidResponse();
    return answer;
  }

  /** Cancel an in-progress Claude subscription sign-in attempt. */
  async cancelClaudeLogin(orgId: string, attemptId: string): Promise<ClaudeOAuthLoginState> {
    return read(
      claudeLoginCancelSchema,
      await this.request("POST", `${base(orgId)}/cloud-workspace-credentials/claude/login-cancel`, { attemptId }),
    ).status;
  }

  // ── The GitHub App ──

  /** The organization's GitHub App: whether one can be connected, its installations, and the repositories chosen for its workspaces. Any member may read it. */
  async githubApp(orgId: string): Promise<CloudGithubApp> {
    return read(githubAppSchema, await this.request("GET", `${base(orgId)}/github-app`));
  }

  /**
   * Begin connecting the GitHub App, as an owner or admin may. The attempt
   * lasts until `expiresAt` (by `serverNow()`) and belongs to this person:
   * the browser finishes it, and only `githubConnectAttempt` says how it ended.
   */
  async startGithubConnect(orgId: string): Promise<GithubConnectStart> {
    return read(githubConnectStartSchema, await this.request("POST", `${base(orgId)}/github-app/connect-attempts`, {}));
  }

  /** How a connect attempt stands. The link that brings the browser back proves nothing: this answer does. */
  async githubConnectAttempt(orgId: string, attemptId: string): Promise<GithubConnectAttempt> {
    return attemptFor(attemptId, await this.request("GET", `${base(orgId)}/github-app/connect-attempts/${id(attemptId)}`));
  }

  /** Give up a connect attempt. The answer is where it ended, which is `connected` when the browser won the race. */
  async cancelGithubConnect(orgId: string, attemptId: string): Promise<GithubConnectAttempt> {
    return attemptFor(attemptId, await this.request("POST", `${base(orgId)}/github-app/connect-attempts/${id(attemptId)}/cancel`, {}));
  }

  /**
   * What an installation grants, for an owner or admin to choose from.
   * `installationId` is the TerminalX id (`installations[].id`). `query` keeps
   * the repositories whose `owner/name` contains it; `refresh` asks GitHub
   * again now instead of using a list read in the last minute.
   */
  async githubRepositories(orgId: string, installationId: string, options: { query?: string; refresh?: boolean } = {}): Promise<GithubLiveRepositories> {
    const query = options.query?.trim() ?? "";
    // Refused here as the server would, before anything is sent.
    if (query.length > MAX_GITHUB_QUERY) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const asked = [query ? `query=${id(query)}` : "", options.refresh ? "refresh=1" : ""].filter(Boolean).join("&");
    const live = read(githubLiveRepositoriesSchema, await this.request("GET", `${base(orgId)}/github-app/installations/${id(installationId)}/repositories${asked ? `?${asked}` : ""}`));
    // An answer about another installation is not the answer to this request.
    if (live.installation.id !== installationId) throw invalidResponse();
    return live;
  }

  /**
   * Save the organization's set, whole: it replaces what was saved, and an
   * empty list clears it. The server asks GitHub again before saving and
   * saves nothing when one repository is not granted. The answer is the
   * status every member then reads.
   */
  async saveGithubRepositories(orgId: string, repositories: readonly GithubRepositoryChoice[]): Promise<CloudGithubApp> {
    const body = { repositories: repositories.map((choice) => ({ installationId: choice.installationId, githubRepositoryId: choice.githubRepositoryId })) };
    const seen = new Set(body.repositories.map((choice) => `${choice.installationId}\u0000${choice.githubRepositoryId}`));
    // Refused here as the server would, before anything is sent: at most 100, each once.
    if (body.repositories.length > MAX_GITHUB_REPOSITORIES || seen.size !== body.repositories.length) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    return read(githubAppSchema, await this.request("PUT", `${base(orgId)}/github-app/repositories`, body));
  }

  // ── Organization Cloud Schedules / Automations (PRO-640) ──

  /**
   * List organization cloud schedules / automations, optionally filtered to one workspace.
   * Works even when the user's local Mac is offline; never wakes any workspace.
   */
  async listOrgSchedules(orgId: string, options: { workspaceId?: string } = {}): Promise<CloudOrgSchedule[]> {
    const workspaceId = options.workspaceId?.trim();
    if (options.workspaceId !== undefined && !workspaceId) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const query = workspaceId ? `?workspaceId=${id(workspaceId)}` : "";
    const answer = read(orgSchedulesListSchema, await this.request("GET", `${base(orgId)}/cloud-schedules${query}`));
    if (workspaceId && answer.schedules.some((item) => item.workspaceId !== workspaceId)) {
      throw invalidResponse();
    }
    return answer.schedules;
  }

  /**
   * Create an organization cloud schedule / automation.
   * Enforces non-bypass permission modes, prompt/name bounds, trigger presence, and explicit spend confirmation.
   */
  async createOrgSchedule(orgId: string, input: CloudOrgScheduleCreateInput): Promise<CloudOrgSchedule> {
    if (input.confirmProviderSpend !== true) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = orgScheduleCreateBody(input);
    const answer = read(orgScheduleAnswerSchema, await this.request("POST", `${base(orgId)}/cloud-schedules`, body));
    if (answer.schedule.workspaceId !== input.workspaceId.trim()) throw invalidResponse();
    return answer.schedule;
  }

  /**
   * Update an organization cloud schedule / automation (`PATCH /cloud-schedules/:scheduleId`).
   * Supports optimistic concurrency via `expectedUpdatedAt`.
   */
  async updateOrgSchedule(orgId: string, scheduleId: string, patch: CloudOrgScheduleUpdateInput): Promise<CloudOrgSchedule> {
    const cleanId = scheduleId.trim();
    if (!cleanId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const body = orgScheduleUpdateBody(patch);
    const answer = read(orgScheduleAnswerSchema, await this.request("PATCH", `${base(orgId)}/cloud-schedules/${id(cleanId)}`, body));
    if (answer.schedule.id !== cleanId) throw invalidResponse();
    return answer.schedule;
  }

  /** Delete an organization cloud schedule, its prompt, and its run history. */
  async deleteOrgSchedule(orgId: string, scheduleId: string): Promise<void> {
    const cleanId = scheduleId.trim();
    if (!cleanId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    await this.request("DELETE", `${base(orgId)}/cloud-schedules/${id(cleanId)}`);
  }

  /**
   * Enable (`resume`) or disable (`pause`) an organization cloud schedule.
   * Resuming sends `confirmProviderSpend: true` because active schedules can start billed compute.
   */
  async setOrgScheduleEnabled(
    orgId: string,
    scheduleId: string,
    enabled: boolean,
    options: { confirmProviderSpend?: true } = {},
  ): Promise<CloudOrgSchedule> {
    const cleanId = scheduleId.trim();
    if (!cleanId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const action = enabled ? "resume" : "pause";
    const body = enabled ? { confirmProviderSpend: options.confirmProviderSpend ?? true } : {};
    const answer = read(orgScheduleAnswerSchema, await this.request("POST", `${base(orgId)}/cloud-schedules/${id(cleanId)}/${action}`, body));
    if (answer.schedule.id !== cleanId) throw invalidResponse();
    return answer.schedule;
  }

  /**
   * Trigger an immediate manual run of an organization cloud schedule.
   * Requires an idempotency key so retries never launch duplicate billed compute runs.
   */
  async runOrgScheduleNow(
    orgId: string,
    scheduleId: string,
    idempotencyKey: string,
    options: { confirmProviderSpend?: true } = {},
  ): Promise<CloudOrgScheduleRunNowResult> {
    const cleanId = scheduleId.trim();
    if (!cleanId || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = { confirmProviderSpend: options.confirmProviderSpend ?? true };
    return read(
      orgScheduleRunNowSchema,
      await this.request("POST", `${base(orgId)}/cloud-schedules/${id(cleanId)}/run-now`, body, { "Idempotency-Key": idempotencyKey }),
    );
  }

  /** Read an organization cloud schedule with its decrypted prompt for editing (`GET /cloud-schedules/:id/edit`). */
  async readOrgScheduleForEdit(orgId: string, scheduleId: string): Promise<CloudOrgScheduleEditRead> {
    const cleanId = scheduleId.trim();
    if (!cleanId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const answer = read(orgScheduleEditReadSchema, await this.request("GET", `${base(orgId)}/cloud-schedules/${id(cleanId)}/edit`));
    if (answer.schedule.id !== cleanId) throw invalidResponse();
    return {
      schedule: answer.schedule,
      prompt: answer.configuration?.prompt ?? answer.prompt ?? "",
    };
  }

  /** List recent runs for an organization cloud schedule (newest first). */
  async listOrgScheduleRuns(orgId: string, scheduleId: string): Promise<CloudOrgScheduleRun[]> {
    const cleanId = scheduleId.trim();
    if (!cleanId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const answer = read(orgScheduleDetailSchema, await this.request("GET", `${base(orgId)}/cloud-schedules/${id(cleanId)}`));
    if (answer.schedule.id !== cleanId) throw invalidResponse();
    return answer.runs;
  }

  /** Stop one ticket's run: its machine is put to sleep and the ticket is free to be taken again. */
  async stopOrgScheduleRun(orgId: string, scheduleId: string, runId: string): Promise<CloudOrgScheduleRun> {
    const cleanId = scheduleId.trim();
    const cleanRun = runId.trim();
    if (!cleanId || !cleanRun) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    const answer = read(orgScheduleRunAnswerSchema, await this.request("POST", `${base(orgId)}/cloud-schedules/${id(cleanId)}/runs/${id(cleanRun)}/stop`, {}));
    if (answer.run.id !== cleanRun) throw invalidResponse();
    return answer.run;
  }

  // ---- Grok Build Cloud Agents (`cloud.agents.grok-build.v1`)

  async grokBuildProvider(orgId: string): Promise<GrokBuildProviderSummary> {
    return read(grokBuildProviderSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build`));
  }

  async grokBuildConnect(
    orgId: string,
    credential: string,
    disclosure: { version: string; providerBillingAccepted: boolean; organizationUseAccepted: boolean },
  ): Promise<GrokBuildProviderSummary> {
    const trimmed = credential.trim();
    if (!trimmed) throw new CloudApiError("cloud_provider_credential_invalid", 422);
    if (
      disclosure.version !== GROK_BUILD_DISCLOSURE_VERSION ||
      disclosure.providerBillingAccepted !== true ||
      disclosure.organizationUseAccepted !== true
    ) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body = {
      credential: trimmed,
      disclosure: {
        version: disclosure.version,
        providerBillingAccepted: true,
        organizationUseAccepted: true,
      },
    };
    return read(
      grokBuildProviderSchema,
      await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/connect`, body, {}, [trimmed]),
    );
  }

  async grokBuildRevalidate(orgId: string): Promise<GrokBuildProviderSummary> {
    return read(grokBuildProviderSchema, await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/revalidate`, {}));
  }

  async grokBuildDisconnect(orgId: string): Promise<GrokBuildProviderSummary> {
    return read(grokBuildProviderSchema, await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/disconnect`, {}));
  }

  async grokBuildModels(orgId: string): Promise<GrokBuildModel[]> {
    const answer = read(grokBuildModelsSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/models`));
    return answer.models;
  }

  async grokBuildEnvironments(orgId: string, repository?: string): Promise<GrokBuildEnvironment[]> {
    const q = repository?.trim() ? `?repository=${encodeURIComponent(repository.trim())}` : "";
    const answer = read(grokBuildEnvironmentsSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/environments${q}`));
    return answer.environments;
  }

  async grokBuildLaunchAgent(
    orgId: string,
    idempotencyKey: string,
    input: GrokBuildLaunchRequest,
  ): Promise<{ agent: GrokBuildAgent; run: GrokBuildRun; created: boolean }> {
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    const body: Record<string, unknown> = {
      repository: input.repository,
      platform: input.platform,
      prompt: input.prompt,
    };
    if (input.branch?.trim()) body.branch = input.branch.trim();
    if (input.model?.trim()) body.model = input.model.trim();
    if (input.autoCreatePr !== undefined) body.autoCreatePr = input.autoCreatePr;
    return read(
      grokBuildLaunchResponseSchema,
      await this.request(
        "POST",
        `${base(orgId)}/cloud-agent-providers/grok-build/agents`,
        body,
        { "Idempotency-Key": idempotencyKey },
      ),
    );
  }

  async grokBuildAgents(orgId: string, options?: { limit?: number; cursor?: string }): Promise<{ agents: GrokBuildAgent[]; nextCursor?: string }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.cursor) params.set("cursor", options.cursor);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return read(grokBuildAgentsListSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/agents${suffix}`));
  }

  async grokBuildAgent(orgId: string, agentId: string): Promise<{ agent: GrokBuildAgent; latestRun: GrokBuildRun | null }> {
    return read(grokBuildAgentDetailSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}`));
  }

  async grokBuildSendFollowUp(
    orgId: string,
    agentId: string,
    input: { prompt: string; model?: string | null },
  ): Promise<{ agent: GrokBuildAgent; run: GrokBuildRun }> {
    const body: Record<string, unknown> = { prompt: input.prompt };
    if (input.model?.trim()) body.model = input.model.trim();
    return read(
      grokBuildFollowUpResponseSchema,
      await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/runs`, body),
    );
  }

  async grokBuildRuns(orgId: string, agentId: string, cursor?: string): Promise<{ runs: GrokBuildRun[]; nextCursor?: string }> {
    const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return read(grokBuildRunsListSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/runs${suffix}`));
  }

  async grokBuildCancelAgent(orgId: string, agentId: string): Promise<{ agent: GrokBuildAgent; run: GrokBuildRun | null }> {
    return read(grokBuildCancelResponseSchema, await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/cancel`, {}));
  }

  async grokBuildArchiveAgent(orgId: string, agentId: string): Promise<{ agent: GrokBuildAgent }> {
    return read(grokBuildArchiveResponseSchema, await this.request("POST", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/archive`, {}));
  }

  async grokBuildArtifacts(orgId: string, agentId: string): Promise<GrokBuildArtifact[]> {
    const answer = read(grokBuildArtifactsSchema, await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/artifacts`));
    return answer.artifacts;
  }

  async grokBuildArtifactDownload(orgId: string, agentId: string, path: string): Promise<GrokBuildArtifactDownload> {
    return read(
      grokBuildArtifactDownloadSchema,
      await this.request("GET", `${base(orgId)}/cloud-agent-providers/grok-build/agents/${grokBuildPathId(agentId)}/artifacts/download?path=${encodeURIComponent(path)}`),
    );
  }

  private async request(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, headers: Record<string, string> = {}, secrets: readonly string[] = []): Promise<unknown> {
    const token = await this.options.accessToken();
    if (!token) throw new NotSentSignedOutError();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.timeoutMs ?? 30_000);
    let response: Response;
    try {
      response = await this.fetcher(`${this.options.origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...CONTRACT_HEADERS, ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new CloudApiError("cloud_workspace_unavailable", null, timedOut ? "timeout" : "network");
    } finally {
      clearTimeout(timer);
    }
    const stamp = Date.parse(response.headers?.get?.("date") ?? "");
    // The header has whole seconds; a difference that small is noise, not skew.
    if (Number.isFinite(stamp)) this.clockOffsetMs = Math.abs(stamp - Date.now()) < 2_000 ? 0 : stamp - Date.now();
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const code = parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string" ? (parsed as { error: string }).error : null;
      // Only a plain token crosses to the UI as a code.
      // Nor does a key or token this request sent: one echoed back as the "code" is not kept as one.
      if (code === null || !/^[a-z0-9_.-]{1,96}$/i.test(code) || secrets.some((secret) => echoes(secret, code))) throw new CloudApiError("cloud_workspace_unavailable", response.status, "unreadable");
      throw new CloudApiError(code, response.status, null, code === "organization_delete_blocked" ? organizationDeletionBlockers(parsed) : []);
    }
    if (parsed === null && response.status !== 204) throw new CloudApiError("cloud_workspace_invalid_response", response.status);
    return parsed;
  }
}

const base = (orgId: string) => `/v1/mobile/orgs/${id(orgId)}`;
const ACCOUNT_DELETION = "/v1/mobile/account/deletion";
const mailbox = (orgId: string, workspaceId: string) => `${base(orgId)}/cloud-workspaces/${id(workspaceId)}/agent-commands`;

/**
 * Whether `code` repeats a secret the request carried, whole or in a part
 * long enough to be a key. Only the secret is compared: a workspace or an
 * organization may be named with a word the server's codes use.
 */
function echoes(secret: unknown, code: string): boolean {
  if (typeof secret === "string") {
    if (secret === code || (code.length >= 8 && secret.includes(code)) || (secret.length >= 8 && code.includes(secret))) return true;
    // An agent's login file travels as JSON in one string: its values are the tokens.
    if (!secret.startsWith("{")) return false;
    try {
      return echoes(JSON.parse(secret) as unknown, code);
    } catch {
      return false;
    }
  }
  if (secret && typeof secret === "object") return Object.values(secret).some((value) => echoes(value, code));
  return false;
}

const invalidResponse = () => new CloudApiError("cloud_workspace_invalid_response", 200);

/** Parse an answer; one this app cannot read is `cloud_workspace_invalid_response`, and nothing of it is kept. */
function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidResponse();
  return parsed.data;
}

// An answer about another provider, operation or login is not the answer to this request.
function connectionFor(providerId: string, body: unknown): CloudProviderConnection {
  const connection = read(providerConnectionSchema, body);
  if (connection.provider !== providerId) throw invalidResponse();
  return connection;
}

function operationFor(orgId: string, operationId: string, body: unknown): CloudLifecycle {
  const answer = read(lifecycleSchema, body);
  if (answer.operation.id !== operationId || answer.workspace.orgId !== orgId || answer.operation.workspaceId !== answer.workspace.id) throw invalidResponse();
  return answer;
}

function attemptFor(attemptId: string, body: unknown): GithubConnectAttempt {
  const attempt = read(githubConnectAttemptSchema, body);
  if (attempt.attemptId !== attemptId) throw invalidResponse();
  return attempt;
}

function credentialFor(provider: CloudCredentialProvider, body: unknown): CloudCredential {
  const credential = read(credentialSchema, body);
  if (credential.provider !== provider) throw invalidResponse();
  return credential;
}

/** A setup as the server's parser takes it: exactly these keys, and no `repositories` when there are none. */
function firstRun(setup: CloudFirstRunSetup) {
  const repositories = (setup.repositories ?? []).map((repository) => ({ sourceProvider: "github" as const, cloneUrl: repository.cloneUrl, ...(repository.ref ? { ref: repository.ref } : {}) }));
  return { version: 1 as const, credentialIds: [...setup.credentialIds], ...(repositories.length ? { repositories } : {}) };
}

function isAssignableOrgRole(role: unknown): role is CloudOrgAssignableRole {
  return typeof role === "string" && (ORG_ASSIGNABLE_ROLES as readonly string[]).includes(role);
}

function isValidOrgInviteEmail(email: string): boolean {
  return (
    email.length >= 3 &&
    email.length <= 254 &&
    !/[\s\x00-\x1f\x7f]/.test(email) &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  );
}

function isValidOrgScheduleMode(mode: unknown): mode is CloudOrgScheduleMode {
  return typeof mode === "string" && (ORG_SCHEDULE_MODES as readonly string[]).includes(mode);
}

function validateOrgSchedulePrompt(prompt: string): void {
  if (!prompt.trim() || prompt.includes("\u0000") || new TextEncoder().encode(prompt).length > ORG_SCHEDULE_LIMITS.promptBytes) {
    throw new CloudApiError("cloud_workspace_prompt_too_long", 422);
  }
}

function validateOrgScheduleName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || [...trimmed].length > ORG_SCHEDULE_LIMITS.nameChars || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  return trimmed;
}

function validateOrgScheduleRunMinutes(minutes: number): void {
  if (!Number.isInteger(minutes) || minutes < ORG_SCHEDULE_LIMITS.minRunMinutes || minutes > ORG_SCHEDULE_LIMITS.maxRunMinutes) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
}

function orgScheduleCreateBody(input: CloudOrgScheduleCreateInput): Record<string, unknown> {
  const workspaceId = input.workspaceId.trim();
  const name = validateOrgScheduleName(input.name);
  if (!workspaceId || !/^[a-z0-9-]{1,32}$/.test(input.agent) || !isValidOrgScheduleMode(input.mode)) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  validateOrgSchedulePrompt(input.prompt);
  const maxRunMinutes = input.maxRunMinutes ?? ORG_SCHEDULE_LIMITS.defaultRunMinutes;
  validateOrgScheduleRunMinutes(maxRunMinutes);
  const triggerCount = [input.schedule, input.githubTrigger, input.webhookTrigger].filter((v) => v !== undefined && v !== null).length;
  if (triggerCount !== 1) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  if (
    input.archiveAfterDays !== undefined &&
    input.archiveAfterDays !== null &&
    (!Number.isInteger(input.archiveAfterDays) || input.archiveAfterDays < 1 || input.archiveAfterDays > MAX_ARCHIVE_RETENTION_DAYS)
  ) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  return {
    workspaceId,
    name,
    agent: input.agent,
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    mode: input.mode,
    prompt: input.prompt,
    ...(input.schedule ? { schedule: input.schedule } : {}),
    ...(input.githubTrigger ? { githubTrigger: input.githubTrigger } : {}),
    ...(input.webhookTrigger ? { webhookTrigger: {} } : {}),
    ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
    ...(input.archiveAfterDays !== undefined && input.archiveAfterDays !== null ? { archiveAfterDays: input.archiveAfterDays } : {}),
    ...(input.archiveOnPrMerge !== undefined ? { archiveOnPrMerge: input.archiveOnPrMerge } : {}),
    missedRunPolicy: input.missedRunPolicy ?? "skip",
    completionPolicy: input.completionPolicy ?? "suspend",
    maxRunMinutes,
    confirmProviderSpend: true,
  };
}

function orgScheduleUpdateBody(patch: CloudOrgScheduleUpdateInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (patch.workspaceId !== undefined) {
    const workspaceId = patch.workspaceId.trim();
    if (!workspaceId) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    body.workspaceId = workspaceId;
  }
  if (patch.name !== undefined) body.name = validateOrgScheduleName(patch.name);
  if (patch.agent !== undefined) {
    if (!/^[a-z0-9-]{1,32}$/.test(patch.agent)) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    body.agent = patch.agent;
  }
  if (patch.model !== undefined) body.model = patch.model;
  if (patch.effort !== undefined) body.effort = patch.effort;
  if (patch.mode !== undefined) {
    if (!isValidOrgScheduleMode(patch.mode)) throw new CloudApiError("cloud_workspace_request_invalid", 422);
    body.mode = patch.mode;
  }
  if (patch.prompt !== undefined) {
    validateOrgSchedulePrompt(patch.prompt);
    body.prompt = patch.prompt;
  }
  if (patch.schedule) body.schedule = patch.schedule;
  if (patch.githubTrigger) body.githubTrigger = patch.githubTrigger;
  if (patch.webhookTrigger) body.webhookTrigger = {};
  if (patch.workspaceMode !== undefined) body.workspaceMode = patch.workspaceMode;
  if (patch.archiveAfterDays !== undefined) {
    if (
      patch.archiveAfterDays !== null &&
      (!Number.isInteger(patch.archiveAfterDays) || patch.archiveAfterDays < 1 || patch.archiveAfterDays > MAX_ARCHIVE_RETENTION_DAYS)
    ) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    body.archiveAfterDays = patch.archiveAfterDays;
  }
  if (patch.archiveOnPrMerge !== undefined) body.archiveOnPrMerge = patch.archiveOnPrMerge;
  if (patch.missedRunPolicy !== undefined) body.missedRunPolicy = patch.missedRunPolicy;
  if (patch.completionPolicy !== undefined) body.completionPolicy = patch.completionPolicy;
  if (patch.maxRunMinutes !== undefined) {
    validateOrgScheduleRunMinutes(patch.maxRunMinutes);
    body.maxRunMinutes = patch.maxRunMinutes;
  }
  if (Object.keys(body).length === 0) {
    throw new CloudApiError("cloud_workspace_request_invalid", 422);
  }
  if (patch.expectedUpdatedAt !== undefined) {
    if (!Number.isSafeInteger(patch.expectedUpdatedAt) || patch.expectedUpdatedAt <= 0) {
      throw new CloudApiError("cloud_workspace_request_invalid", 422);
    }
    body.expectedUpdatedAt = patch.expectedUpdatedAt;
  }
  if (patch.confirmProviderSpend !== undefined) {
    body.confirmProviderSpend = patch.confirmProviderSpend;
  }
  return body;
}

const grokBuildPlatformSchema = z.enum(["ubuntu", "windows", "macos"]);
const grokBuildRunStatusSchema = z.enum(["creating", "running", "waiting", "finished", "error", "cancelled", "expired", "unknown"]).catch("unknown");
const grokBuildAgentStatusSchema = z.enum(["launching", "creating", "running", "waiting", "finished", "error", "cancelled", "expired", "archived", "unknown"]).catch("unknown");

const grokBuildProviderSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  kind: z.string(),
  availability: z.enum(["not-connected", "available", "attention-required"]),
  canManage: z.boolean(),
  connection: z
    .object({
      state: z.enum(["connected", "attention-required"]),
      connectedAt: z.number(),
      lastValidatedAt: z.number().nullable(),
      credentialFingerprint: z.string(),
      keyName: z.string().nullable(),
      keyOwner: z.enum(["user", "service-account"]).nullable(),
    })
    .nullish(),
  credentialFields: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      label: z.string(),
      helpUrl: HTTPS_URL.nullish().catch(undefined),
    }),
  ),
  platforms: z.array(
    z.object({
      id: grokBuildPlatformSchema,
      label: z.string(),
      beta: z.boolean(),
      branchSelection: z.boolean(),
    }),
  ),
  capabilities: z.object({
    followUp: z.boolean(),
    cancel: z.boolean(),
    archive: z.boolean(),
    stream: z.boolean(),
    artifacts: z.boolean(),
    autoCreatePr: z.boolean(),
    webDesktop: z.boolean(),
  }),
  webUrl: HTTPS_URL,
});

const grokBuildModelsSchema = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      description: z.string().nullish(),
      aliases: z.array(z.string()).default([]),
    }),
  ),
});

const grokBuildEnvironmentsSchema = z.object({
  environments: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      owner: z.enum(["personal", "team"]),
      repositories: z.array(z.string()).default([]),
      managed: z.object({ repository: z.string(), platform: grokBuildPlatformSchema }).nullable(),
      createdAt: z.number(),
      updatedAt: z.number(),
    }),
  ),
});

const grokBuildAgentSchema = z.object({
  id: z.string(),
  providerAgentId: z.string(),
  name: z.string().nullable(),
  status: grokBuildAgentStatusSchema,
  repository: z.string(),
  branch: z.string().nullable(),
  platform: grokBuildPlatformSchema,
  model: z.string().nullable(),
  autoCreatePr: z.boolean(),
  latestRunId: z.string().nullable(),
  pushedBranch: z.string().nullable(),
  prUrl: HTTPS_URL.nullable(),
  webUrl: HTTPS_URL,
  launchedBy: z.string().nullable(),
  launchedByMe: z.boolean(),
  canManage: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  syncedAt: z.number().nullable(),
});

const grokBuildRunSchema = z.object({
  id: z.string(),
  status: grokBuildRunStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  durationMs: z.number().nullable(),
  result: z.string().nullable(),
  branches: z
    .array(
      z.object({
        repository: z.string(),
        branch: z.string().nullable(),
        prUrl: HTTPS_URL.nullable(),
      }),
    )
    .default([]),
});

const grokBuildLaunchResponseSchema = z.object({
  agent: grokBuildAgentSchema,
  run: grokBuildRunSchema,
  created: z.boolean(),
});

const grokBuildAgentsListSchema = z.object({
  agents: z.array(grokBuildAgentSchema),
  nextCursor: z.string().optional(),
});

const grokBuildAgentDetailSchema = z.object({
  agent: grokBuildAgentSchema,
  latestRun: grokBuildRunSchema.nullable(),
});

const grokBuildFollowUpResponseSchema = z.object({
  agent: grokBuildAgentSchema,
  run: grokBuildRunSchema,
});

const grokBuildRunsListSchema = z.object({
  runs: z.array(grokBuildRunSchema),
  nextCursor: z.string().optional(),
});

const grokBuildCancelResponseSchema = z.object({
  agent: grokBuildAgentSchema,
  run: grokBuildRunSchema.nullable(),
});

const grokBuildArchiveResponseSchema = z.object({
  agent: grokBuildAgentSchema,
});

const grokBuildArtifactsSchema = z.object({
  artifacts: z.array(
    z.object({
      path: z.string(),
      sizeBytes: z.number(),
      updatedAt: z.number(),
    }),
  ),
});

const grokBuildArtifactDownloadSchema = z.object({
  url: HTTPS_URL,
  expiresAt: z.number(),
});
