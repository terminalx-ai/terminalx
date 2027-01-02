/**
 * Wire contracts shared with the TerminalX companion and deployed relay.
 *
 * Relay messages are deliberately closed shapes. Adding a field is a protocol
 * change: deployed clients reject unknown relay fields instead of ignoring them.
 */

export const PAIRING_OFFER_VERSION = 2 as const;
export const RELAY_PROTOCOL_VERSION = 1 as const;
export const MOBILE_E2EE_VERSION = 2 as const;
export const ACCOUNT_PAIRING_CAPABILITY = "account-bound-host-pairing.v1" as const;
export const ACCOUNT_PAIRING_HPKE_ALGORITHM =
  "HPKE-Base-X25519-HKDF-SHA256-ChaCha20Poly1305" as const;

export type PairingScope = "mobile" | "runtime" | "session";
export type PairingIdentityMode = "inherit" | "authenticate";

export interface PairingRelayV1 {
  v: typeof RELAY_PROTOCOL_VERSION;
  directorUrl: string;
  cellUrl: string;
  assignmentEpoch: number;
  relayHostId: string;
  inviteToken: string;
  inviteExpiresAt: number;
  e2eeFraming: typeof MOBILE_E2EE_VERSION;
}

export interface PairingOfferV2 {
  v: typeof PAIRING_OFFER_VERSION;
  endpoint: string;
  directEndpoints?: string[];
  deviceToken: string;
  publicKeyB64: string;
  pairedDeviceId?: string;
  scope?: PairingScope;
  identityMode?: PairingIdentityMode;
  relay?: PairingRelayV1;
}

export interface AccountPairingGrantRequest {
  userId: string;
  hostId: string;
  clientInstallationId: string;
  grantRequestId: string;
  bindingGeneration: number;
  installationGeneration: number;
  clientEphemeralPublicKey: string;
  associatedDataVersion: 1;
  associatedData: string;
  requestedScope: "mobile";
  expiresAt: string;
  state: string;
}

export interface AccountPairingEnvelopeV1 {
  bindingGeneration: number;
  version: 1;
  algorithm: typeof ACCOUNT_PAIRING_HPKE_ALGORITHM;
  encapsulatedKey: string;
  ciphertext: string;
}

export type MobileE2EETransport = "direct" | "relay";
export type PairingConnectionMode = "automatic" | "local-only";

export interface MobileE2EEContext {
  protocol: "terminalx-mobile-e2ee";
  initiator: "mobile";
  responder: "desktop";
  transport: MobileE2EETransport;
  relayHostId?: string;
}

export interface MobileE2EEHelloV2 {
  type: "e2ee_hello";
  v: typeof MOBILE_E2EE_VERSION;
  clientPublicKeyB64: string;
  clientNonceB64: string;
  capabilities: { framing: [2]; payloadKinds: ["text", "binary"] };
  context: MobileE2EEContext;
}

export interface MobileE2EEReadyV2 {
  type: "e2ee_ready";
  v: typeof MOBILE_E2EE_VERSION;
  desktopPublicKeyB64: string;
  clientNonceB64: string;
  desktopNonceB64: string;
  selection: { framing: 2; payloadKinds: ["text", "binary"] };
  context: MobileE2EEContext;
}

export interface MobileE2EEAuthV2 {
  type: "e2ee_auth";
  v: typeof MOBILE_E2EE_VERSION;
  transcriptHashB64: string;
  deviceToken: string;
}

export interface MobileE2EEAuthenticatedV2 {
  type: "e2ee_authenticated";
  v: typeof MOBILE_E2EE_VERSION;
  transcriptHashB64: string;
}

export type RelayCredentialInstallAuthorization =
  | { mode: "relay-basis"; basisConnId: string }
  | { mode: "authenticated-direct"; directAuthId: string };

export interface RelayCredentialInstalledV1 {
  v: 1;
  reqId: string;
  authorizationMode: RelayCredentialInstallAuthorization["mode"];
  currentVersion: number;
  resumeExpiresAt: number;
  graceExpiresAt?: number;
}

export type RelayCredentialInstallStatusV1 =
  | { v: 1; reqId: string; state: "not-found" }
  | { v: 1; reqId: string; state: "committed"; result: RelayCredentialInstalledV1 };

export interface RelayResumeConfirmedV1 {
  v: 1;
  reqId: string;
  currentVersion: number;
  acceptedAs: "current" | "grace";
  renewed: boolean;
  resumeExpiresAt: number;
  graceExpiresAt?: number;
}

export type RelayHostControlInbound =
  | {
      type: "host-challenge";
      challengeId: string;
      relayEphemeralPublicKeyB64: string;
      nonceB64: string;
      ciphertextB64: string;
      expiresAt: number;
    }
  | {
      type: "host-hello-ack";
      v: 1;
      generation: number;
      controlResumeSecret: string;
      leaseExpiresAt: number;
      activeConnIds: string[];
      pendingConns: Array<{ connId: string; connTicket: string }>;
    }
  | {
      type: "conn-open";
      connId: string;
      connTicket: string;
      kind: "invite" | "resume";
      relayDeviceId: string;
      attachDeadlineMs: number;
    }
  | { type: "ping"; t: number }
  | { type: "drain"; graceMs: number; recovery: "resolve-director" }
  | { type: "invite-created"; reqId: string; inviteToken: string; expiresAt: number; maxAttempts: number }
  | { type: "device-revoked"; reqId: string }
  | ({ type: "device-credential-installed" } & RelayCredentialInstalledV1)
  | ({ type: "device-credential-install-status-result" } & RelayCredentialInstallStatusV1)
  | ({ type: "device-resume-confirmed" } & RelayResumeConfirmedV1)
  | { type: "control-error"; reqId?: string; code: string };

export type RelayHostControlOutbound =
  | {
      type: "host-hello";
      v: 1;
      relayHostId: string;
      assignmentEpoch: number;
      hostPublicKeyB64: string;
      appVersion: string;
      previousGeneration?: number;
      controlResumeSecret?: string;
    }
  | { type: "host-challenge-ack"; challengeId: string; proofB64: string }
  | { type: "pong"; t: number }
  | { type: "auth-refresh"; relayJwt: string }
  | { type: "invite-create"; reqId: string; relayDeviceId: string }
  | { type: "device-revoke"; reqId: string; relayDeviceId: string }
  | {
      type: "device-credential-install";
      v: 1;
      reqId: string;
      relayDeviceId: string;
      newResumeTokenHash: string;
      expectedCurrentHash?: string;
      authorization: RelayCredentialInstallAuthorization;
    }
  | { type: "device-credential-install-status"; v: 1; reqId: string; relayDeviceId: string }
  | { type: "device-resume-confirm"; v: 1; reqId: string; basisConnId: string };

export interface RelayHostDataAuth {
  type: "host-data-auth";
  v: 1;
  connTicket: string;
  generation: number;
}

export interface RelayPhoneAuth {
  type: "relay-auth";
  v: 1;
  mode: "connect";
  credential: string;
}

export const RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000] as const;
export const RECONNECT_TRICKLE_DELAY_MS = 90_000 as const;

export type PairedDeviceScope = "viewer" | "driver";
export type PairedDeviceProvenance = "automatic" | "explicit";

export interface PairedDevice {
  id: string;
  label: string;
  platform: string;
  token: string;
  scope: PairedDeviceScope;
  provenance: PairedDeviceProvenance;
  boundUserId?: string;
  bindingGeneration: number;
  publicKey: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
  /** "7F3A·91C2·4E08·B6D1"; absent until the device has connected once (docs/PAIRING-APPROVAL.md). */
  fingerprint?: string;
  /** When the person approved this pairing on the Mac; absent for pairings made before PRO-314. */
  approvedAt?: string;
  /** Set while at least one connection from this device is live. */
  connection?: PairedDeviceConnection;
  /** Where the person was who let it in; neither field: at this computer. Absent when that is not known. */
  letInBy?: { computerId?: string; computer?: string; automatic?: boolean };
  /** How the device reached this Mac the last time it connected. */
  lastSeenTransport?: MobileE2EETransport;
}

export interface PairedDeviceConnection {
  transport: MobileE2EETransport;
  /** RFC 3339. */
  since: string;
}

/** A phone has scanned the code, or came through the account, and waits for the person to approve it on this Mac. */
export interface PairingApprovalRequest {
  requestId: string;
  deviceId: string;
  fingerprint: string;
  transport: MobileE2EETransport;
  /** It scanned nothing here: it is signed in to the account, which alone lets no phone in. */
  fromAccount: boolean;
  /** Epoch milliseconds. */
  requestedAt: number;
  /** Epoch milliseconds; declined automatically after this. */
  expiresAt: number;
}

export const PAIRING_APPROVAL_TTL_MS = 120_000 as const;

export interface PairingCodeStatus {
  pairingUrl: string;
  expiresAt: number;
  connectionMode: PairingConnectionMode;
  directAvailable: boolean;
  transport: MobileE2EETransport;
}

export interface PairingHostMetadata {
  hostId: string;
  publicKey: string;
  bindingGeneration: number;
  displayName: string;
  platform: string;
  environmentKind: string;
  capabilities: string[];
  appVersion: string;
  lastSeenAt: string | null;
}

/** This Mac's name as the user's other devices show it (#686), from Settings → Account. */
export interface MachineName {
  name: string;
  /** Named in Settings → Account; otherwise `name` follows the computer's own. */
  chosen: boolean;
  /** System Settings → General → About → Name, when it can be read. */
  computerName: string | null;
}

export interface PairingStatus {
  relay: {
    phase: "off" | "connecting" | "connected" | "offline";
    message: string | null;
    attempt: number;
  };
  host: PairingHostMetadata | null;
  devices: PairedDevice[];
  activePairing: PairingCodeStatus | null;
  pendingApproval: PairingApprovalRequest | null;
  /** Allow paired phones to control this Mac (PRO-303). */
  remoteControl: boolean;
  /** Keep this Mac awake while a phone is connected on AC power (default on). */
  keepAwake: boolean;
  /** Default for "Guests may approve permissions" when sharing a session (PRO-303). */
  guestsMayApprovePermissions: boolean;
  /** Automatically approve phones signed in to the same TerminalX account without a local prompt. */
  autoApproveAccountDevices?: boolean;
  lastError: string | null;
  /** Whether this Mac is on its account's machine list, where the account's other computers and phones find it (PRO-598). */
  accountListing: AccountListing;
}

/** This Mac on its account's machine list, as Settings → Account says it. */
export type AccountListing =
  /** Signed out, or data privacy mode is on. */
  | { state: "off" }
  | { state: "listed" }
  /** Not listed yet; `reason` says what it waits for, which needs no one. */
  | { state: "pending"; reason: string }
  /** The account service refused it, and only a person can fix that. */
  | { state: "refused"; reason: string };
