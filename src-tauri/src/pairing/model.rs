use std::collections::HashMap;
use serde::{Deserialize, Serialize};

pub const CAPABILITY: &str = "account-bound-host-pairing.v1";
/// Advertised beside [`CAPABILITY`] only while "Let other computers operate
/// this Mac" is on and data privacy mode is off: the account directory then
/// lists this Mac to the user's other computers, and their `runtime`-scope
/// grants reach it (terminalx-server `machine-relay-access.md`).
pub const MACHINE_OPERATING_CAPABILITY: &str = "machine-operating.v1";

/// What the host binding advertises, in its registration and heartbeats.
pub fn host_capabilities(allow_operating: bool, data_privacy: bool) -> Vec<String> {
    let mut capabilities = vec![CAPABILITY.to_string()];
    if allow_operating && !data_privacy {
        capabilities.push(MACHINE_OPERATING_CAPABILITY.into());
    }
    capabilities
}
pub const OFFER_TTL_MS: i64 = 5 * 60 * 1000;
/// How long a scanned code waits for the person to approve it on the Mac.
pub const APPROVAL_TTL_MS: i64 = 120_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceEntry {
    pub id: String,
    pub label: String,
    pub platform: String,
    /// SHA-256 of the credential. The credential itself lives in Keychain.
    pub token: String,
    pub scope: DeviceScope,
    #[serde(default)]
    pub provenance: DeviceProvenance,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_user_id: Option<String>,
    pub binding_generation: u64,
    #[serde(default)]
    pub public_key: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_request_id: Option<String>,
    /// "7F3A·91C2" (docs/PAIRING-APPROVAL.md); absent until the device has connected once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// When the person approved this pairing on the Mac; absent for pairings
    /// made before PRO-314, which are treated as approved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<String>,
    /// Set while at least one connection from this device is live. Never
    /// saved: only the status the Mac reports carries it.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub connection: Option<PairedDeviceConnection>,
    /// How the device reached this Mac the last time it connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_transport: Option<PairingTransport>,
    /// Curve25519 public key (base64, 32 bytes) registered by the paired phone
    /// over E2EE RPC for encrypting rich push notification previews on-device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_public_key: Option<String>,
    /// Whether push notifications from this Mac are enabled on this paired phone.
    /// `None` means the phone has not reported a preference yet (defaults to enabled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications_enabled: Option<bool>,
    /// Last notification filter synced by this paired phone over E2EE RPC, used
    /// to suppress unwanted APNs/FCM cloud pushes while the phone is offline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_filter: Option<DeviceNotificationFilter>,
    /// Where the person was who allowed this phone. Absent when that is not
    /// known: a phone let in before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub let_in_by: Option<LetInBy>,
}

/// Where a phone was let in from: a paired computer (`machine/11`), or with
/// neither field this computer itself. The name is kept as it was then, for
/// when that computer is no longer paired.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LetInBy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer: Option<String>,
    /// True when admitted automatically via `auto_approve_account_devices`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub automatic: bool,
}

/// Persisted copy of a paired phone's notification filter (`devices.json`).
/// Forward-compatible (no `deny_unknown_fields`) so newer phone fields never
/// break older desktop builds reading `devices.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DeviceNotificationFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kinds: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<DeviceNotificationSessionScope>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub overrides: HashMap<String, DeviceNotificationSessionOverride>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "scope", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DeviceNotificationSessionScope {
    All,
    Only { ids: Vec<String> },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DeviceNotificationSessionOverride {
    NeedsMe,
    Everything,
    Mute,
}

impl DeviceNotificationFilter {
    pub fn admits(
        &self,
        kind_name: &str,
        needs_me: bool,
        global_scope: bool,
        session_id: Option<&str>,
    ) -> bool {
        match session_id.and_then(|id| self.overrides.get(id)) {
            Some(DeviceNotificationSessionOverride::Mute) => return false,
            Some(DeviceNotificationSessionOverride::Everything) => return true,
            Some(DeviceNotificationSessionOverride::NeedsMe) => return needs_me,
            None => {}
        }
        let in_scope = match &self.sessions {
            _ if global_scope => true,
            None | Some(DeviceNotificationSessionScope::All) => true,
            Some(DeviceNotificationSessionScope::Only { ids }) => {
                session_id.is_some_and(|id| ids.iter().any(|only| only == id))
            }
        };
        in_scope
            && self
                .kinds
                .as_ref()
                .is_none_or(|kinds| kinds.iter().any(|kind| kind == kind_name))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedDeviceConnection {
    pub transport: PairingTransport,
    /// RFC 3339.
    pub since: String,
}

/// A phone has scanned the code, or came through the account, and waits for the person to approve it on this Mac.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingApprovalRequest {
    pub request_id: String,
    pub device_id: String,
    pub fingerprint: String,
    pub transport: PairingTransport,
    /// It scanned nothing here: it is signed in to the account, which alone lets no phone in.
    pub from_account: bool,
    /// Epoch milliseconds.
    pub requested_at: i64,
    /// Epoch milliseconds; declined automatically after this.
    pub expires_at: i64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DeviceScope {
    Viewer,
    Driver,
    Session,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DeviceProvenance {
    Automatic,
    #[default]
    Explicit,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DeviceFile {
    pub devices: Vec<DeviceEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountMirror {
    pub user_id: String,
    pub email: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_display_name: Option<String>,
    pub binding_generation: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayPairingOffer {
    pub v: u8,
    pub director_url: String,
    pub cell_url: String,
    pub assignment_epoch: u64,
    pub relay_host_id: String,
    pub invite_token: String,
    pub invite_expires_at: i64,
    pub e2ee_framing: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingOffer {
    pub v: u8,
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub direct_endpoints: Vec<String>,
    pub device_token: String,
    pub public_key_b64: String,
    pub paired_device_id: String,
    pub scope: String,
    pub identity_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayPairingOffer>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    pub pairing_url: String,
    pub expires_at: i64,
    pub connection_mode: PairingConnectionMode,
    /// Desktop UI status only; the version-2 mobile offer stays compatible.
    pub direct_available: bool,
    pub transport: PairingTransport,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PairingConnectionMode {
    #[default]
    Automatic,
    LocalOnly,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PairingTransport {
    Direct,
    Relay,
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RelayPhase {
    #[default]
    Off,
    Connecting,
    Connected,
    Offline,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub phase: RelayPhase,
    pub message: Option<String>,
    pub attempt: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMetadata {
    pub host_id: String,
    pub public_key: String,
    pub binding_generation: u64,
    pub display_name: String,
    pub platform: String,
    pub environment_kind: String,
    pub capabilities: Vec<String>,
    pub app_version: String,
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStatus {
    pub relay: RelayStatus,
    pub host: Option<HostMetadata>,
    pub devices: Vec<DeviceEntry>,
    pub active_pairing: Option<PairingCode>,
    pub pending_approval: Option<PairingApprovalRequest>,
    /// Allow paired phones to control this Mac (PRO-303).
    pub remote_control: bool,
    /// Keep this Mac awake while a phone is connected (default on).
    pub keep_awake: bool,
    /// Default for "Guests may approve permissions" when sharing a session (PRO-303).
    pub guests_may_approve_permissions: bool,
    /// Automatically approve phones signed in to the same TerminalX account without a local prompt.
    pub auto_approve_account_devices: bool,
    pub last_error: Option<String>,
    /// Whether this Mac is on its account's machine list, where the
    /// account's other computers and phones find it (PRO-598).
    pub account_listing: AccountListing,
}

/// This Mac on its account's machine list, as Settings → Account says it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AccountListing {
    /// No account to be listed on: signed out, or data privacy mode is on
    /// (Settings → Account says that itself).
    #[default]
    Off,
    /// The account service took this Mac's registration.
    Listed,
    /// Not listed yet: `reason` says what it waits for, which needs no one.
    Pending { reason: String },
    /// The account service refused it and only a person can fix that.
    Refused { reason: String },
}

/// This Mac's name as the user's other devices show it (#686): on their work
/// status ("You · on Studio") and, once bound, in the account directory that
/// phones read. Settings → Account shows and changes it, with or without Relay.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MachineName {
    pub name: String,
    /// The user named this Mac in Settings → Account. Otherwise `name` is the
    /// computer's own and follows a rename in System Settings.
    pub chosen: bool,
    /// System Settings → General → About → Name, when it can be read.
    pub computer_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountPairingGrant {
    pub user_id: String,
    pub host_id: String,
    pub client_installation_id: String,
    pub grant_request_id: String,
    pub binding_generation: u64,
    pub installation_generation: u64,
    pub client_ephemeral_public_key: String,
    pub associated_data_version: u8,
    pub associated_data: String,
    pub requested_scope: String,
    pub expires_at: String,
    pub state: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountPairingRevocation {
    pub revocation_id: String,
    pub user_id: String,
    pub host_id: String,
    pub client_installation_id: String,
    pub grant_request_id: String,
    pub binding_generation: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBindingPayload {
    pub host_id: String,
    pub host_public_key_b64: String,
    pub binding_generation: u64,
    pub display_name: String,
    pub platform: String,
    pub environment_kind: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountPairingEnvelope {
    pub binding_generation: u64,
    pub version: u8,
    pub algorithm: &'static str,
    pub encapsulated_key: String,
    pub ciphertext: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn binding_payload_has_only_metadata_fields() {
        let value = serde_json::to_value(HostBindingPayload {
            host_id: "abcdefghijklmnop".into(),
            host_public_key_b64: "A".repeat(43) + "=",
            binding_generation: 1,
            display_name: "Mac".into(),
            platform: "darwin".into(),
            environment_kind: "native".into(),
            capabilities: vec![CAPABILITY.into()],
        })
        .unwrap();
        assert_eq!(
            value
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec![
                "bindingGeneration",
                "capabilities",
                "displayName",
                "environmentKind",
                "hostId",
                "hostPublicKeyB64",
                "platform",
            ]
        );
        assert_eq!(value["capabilities"], json!([CAPABILITY]));
    }

    #[test]
    fn machine_operating_is_advertised_only_while_the_switch_is_on_and_privacy_is_off() {
        assert_eq!(host_capabilities(false, false), vec![CAPABILITY]);
        assert_eq!(host_capabilities(true, false), vec![CAPABILITY, MACHINE_OPERATING_CAPABILITY]);
        assert_eq!(host_capabilities(true, true), vec![CAPABILITY], "data privacy mode turns the machine host off");
        assert_eq!(host_capabilities(false, true), vec![CAPABILITY]);
    }

    #[test]
    fn absent_provenance_is_explicit_and_never_automatic() {
        let entry: DeviceEntry = serde_json::from_value(json!({
            "id": "one",
            "label": "Phone",
            "platform": "ios",
            "token": "hash",
            "scope": "driver",
            "bindingGeneration": 0,
            "publicKey": "",
            "createdAt": "2026-01-01T00:00:00Z",
            "lastSeenAt": null,
            "revokedAt": null
        }))
        .unwrap();
        assert_eq!(entry.provenance, DeviceProvenance::Explicit);
    }

    #[test]
    fn pairing_connection_mode_is_closed_and_defaults_to_relay_capable() {
        assert_eq!(PairingConnectionMode::default(), PairingConnectionMode::Automatic);
        assert_eq!(
            serde_json::from_str::<PairingConnectionMode>("\"local-only\"").unwrap(),
            PairingConnectionMode::LocalOnly
        );
        assert!(serde_json::from_str::<PairingConnectionMode>("\"direct\"").is_err());
    }
}
