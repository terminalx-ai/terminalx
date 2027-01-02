//! The paired phones, `devices.json` in the store root.
//!
//! Two processes write it since PRO-359: the window, which pairs phones from
//! Settings → Devices and serves them while it is open, and the runtime,
//! which serves them while no window does and pairs them on a headless
//! server (`terminalx-serve pair --phone`). So nothing here is cached: each
//! read loads the file, and each change reads, changes and writes it under
//! one cross-process lock (`devices.lock`), so neither process undoes the
//! other's change.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Result};
use chrono::Utc;
use subtle::ConstantTimeEq;

use crate::local_runtime::mobile::model::{
    AccountMirror, DeviceEntry, DeviceFile, DeviceNotificationFilter, DeviceProvenance,
    DeviceScope, LetInBy, PairingTransport,
};
use crate::relay_e2ee::token_hash;

const FILE: &str = "devices.json";
const LOCK: &str = "devices.lock";
const ADMISSION: &str = "devices-admission.lock";
/// How long a change waits for the other process's.
const LOCK_WAIT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct DeviceRegistry;

/// An approved phone can keep its Mac's runtime available after the window closes.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) fn has_paired_phone() -> Result<bool> {
    has_paired_phone_in(&root()?)
}

/// Same as [`has_paired_phone`], scoped to an explicit data directory.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) fn has_paired_phone_in(root: &Path) -> Result<bool> {
    Ok(list_in(root)?.iter().any(|device| {
        device.scope != DeviceScope::Session
            && (device.approved_at.is_some() || device.last_seen_at.is_some())
    }))
}

fn root() -> Result<PathBuf> {
    crate::store::root()
}

fn read_in(root: &Path) -> Result<DeviceFile> {
    Ok(crate::store::read_json(&root.join(FILE))?.unwrap_or_default())
}

/// Read, change and write the file under the cross-process lock. `change`
/// says whether it changed anything; an unchanged file is not written.
fn rewrite<T>(change: impl FnOnce(&mut DeviceFile) -> Result<(T, bool)>) -> Result<T> {
    rewrite_in(&root()?, change)
}

fn rewrite_in<T>(root: &Path, change: impl FnOnce(&mut DeviceFile) -> Result<(T, bool)>) -> Result<T> {
    crate::store::transaction::run_with_readers(&root.join(LOCK), &root.join(ADMISSION), LOCK_WAIT, || {
        let mut file = read_in(root)?;
        let (result, changed) = change(&mut file)?;
        if changed {
            crate::store::write_json(&root.join(FILE), &file)?;
        }
        Ok(result)
    })
}

impl DeviceRegistry {
    pub(crate) fn check_credential(&self, device: &DeviceEntry) -> Result<()> {
        anyhow::ensure!(self.list()?.iter().any(|entry| entry.id == device.id && entry.token == device.token),
            "The paired-device credential was revoked.");
        Ok(())
    }

    /// A revocation takes the exclusive side of this same lock before
    /// replacing the credential. Hold the read side through the socket flush.
    pub(crate) fn output_permit(&self, device: &DeviceEntry) -> Result<std::fs::File> {
        let root = root()?;
        let permit = crate::store::transaction::read_lock(&root.join(LOCK), &root.join(ADMISSION), LOCK_WAIT)?;
        self.check_credential(device)?;
        Ok(permit)
    }

    pub fn list(&self) -> Result<Vec<DeviceEntry>> {
        list_in(&root()?)
    }

    #[cfg(unix)]
    pub(crate) fn automatic_binding_devices(&self, account: &AccountMirror) -> Result<Vec<DeviceEntry>> {
        // An unacknowledged revocation can outlive the last active phone.
        Ok(read_in(&root()?)?.devices.into_iter().filter(|device| {
            device.provenance == DeviceProvenance::Automatic
                && device.bound_user_id.as_deref() == Some(account.user_id.as_str())
                && device.binding_generation == account.binding_generation
        }).collect())
    }

    pub fn add(&self, mut entry: DeviceEntry) -> Result<()> {
        // A live connection is the status's to report, never the file's.
        entry.connection = None;
        rewrite(|file| {
            file.devices.retain(|device| device.id != entry.id);
            file.devices.push(entry);
            Ok(((), true))
        })
    }

    /// Moves a list that cannot be read out of the way and says where it is: without it no phone gets
    /// in, and the person can pair again. A list that can be read stays as it is, and so does a whole
    /// one in a form this version does not know: a newer version wrote it, and reads it again.
    pub fn set_aside_unreadable(&self) -> Result<Option<PathBuf>> {
        let root = root()?;
        crate::store::transaction::run_with_readers(&root.join(LOCK), &root.join(ADMISSION), LOCK_WAIT, || {
            let path = root.join(FILE);
            let bytes = match std::fs::read(&path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error.into()),
            };
            if serde_json::from_slice::<DeviceFile>(&bytes).is_ok() {
                return Ok(None);
            }
            let Err(error) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                return Err(anyhow!("a newer version of TerminalX wrote it. Install that version again to use the paired phones"));
            };
            crate::store::quarantine_corrupt_file(&path, &error.to_string())
                .map(Some)
                .ok_or_else(|| anyhow!("the damaged {FILE} could not be moved"))
        })
    }

    pub fn remove_unclaimed(&self) -> Result<Vec<String>> {
        rewrite(|file| {
            let mut removed = Vec::new();
            file.devices.retain(|device| {
                let unclaimed = device.last_seen_at.is_none();
                if unclaimed {
                    removed.push(device.id.clone());
                }
                !unclaimed
            });
            let changed = !removed.is_empty();
            Ok((removed, changed))
        })
    }

    pub fn is_unclaimed(&self, device_id: &str) -> Result<bool> {
        Ok(self.list()?.into_iter().any(|device| device.id == device_id && device.last_seen_at.is_none()))
    }

    pub fn discard_unclaimed(&self, device_id: &str) -> Result<bool> {
        rewrite(|file| {
            let before = file.devices.len();
            file.devices.retain(|device| device.id != device_id || device.last_seen_at.is_some());
            let discarded = file.devices.len() != before;
            Ok((discarded, discarded))
        })
    }

    pub fn find_by_token(&self, token: &str, binding_generation: Option<u64>) -> Result<Option<DeviceEntry>> {
        let candidate = token_hash(token);
        Ok(self.list()?.into_iter().find(|device| {
            device.token.as_bytes().ct_eq(candidate.as_bytes()).into()
                && binding_generation.is_none_or(|generation| device.provenance == DeviceProvenance::Explicit || device.binding_generation == generation)
        }))
    }

    /// A connection from the device opened: its key, the fingerprint of that
    /// key (kept once known), and how it came.
    pub fn touch(&self, device_id: &str, public_key: &str, fingerprint: &str, transport: PairingTransport) -> Result<()> {
        self.update(device_id, |device| {
            if !device.public_key.is_empty() && device.public_key != public_key {
                return Err(anyhow!("paired device public key changed"));
            }
            device.public_key = public_key.into();
            device.fingerprint.get_or_insert_with(|| fingerprint.into());
            device.last_seen_at = Some(Utc::now().to_rfc3339());
            device.last_seen_transport = Some(transport);
            Ok(())
        })
    }

    /// Admit `device_id` without a question when the phone holding `public_key`
    /// is let in here already, on a pairing by code or through the account
    /// `user_id`: one that lost its credential comes back without being asked
    /// about again. A key that was ever revoked is asked about. When the prior
    /// pairing was approved (or made by code), carries that approval onto
    /// `device_id` so the returning phone is not treated as an unapproved
    /// legacy account pairing.
    pub fn admit_known(&self, device_id: &str, public_key: &str, fingerprint: &str, user_id: Option<&str>) -> Result<bool> {
        rewrite(|file| {
            let mut found = false;
            let mut approved_at: Option<String> = None;
            let mut let_in_by: Option<LetInBy> = None;
            for existing in file.devices.iter().filter(|device| !public_key.is_empty() && device.public_key == public_key) {
                if existing.revoked_at.is_some() {
                    return Ok((false, false));
                }
                let auto_admitted = existing.let_in_by.as_ref().is_some_and(|by| by.automatic);
                let allowed = !auto_admitted
                    && existing.scope == DeviceScope::Driver
                    && (existing.approved_at.is_some() || existing.last_seen_at.is_some())
                    && (existing.provenance == DeviceProvenance::Explicit || user_id.is_some() && existing.bound_user_id.as_deref() == user_id);
                if allowed {
                    found = true;
                    // A prior approved pairing or explicit code pairing was let in by a person,
                    // not by the account alone; carry that approval onto the recovered entry.
                    let prior_approval = existing.approved_at.clone().or_else(|| {
                        (existing.provenance == DeviceProvenance::Explicit).then(|| existing.last_seen_at.clone()).flatten()
                    });
                    if approved_at.is_none() && prior_approval.is_some() {
                        approved_at = prior_approval;
                        let_in_by = existing.let_in_by.clone();
                    }
                }
            }
            if !found {
                return Ok((false, false));
            }
            if let Some(approved_at) = approved_at {
                let target = file
                    .devices
                    .iter_mut()
                    .find(|device| device.id == device_id && device.revoked_at.is_none())
                    .ok_or_else(|| anyhow!("paired device was revoked"))?;
                if !target.public_key.is_empty() && target.public_key != public_key {
                    return Err(anyhow!("paired device public key changed"));
                }
                target.public_key = public_key.into();
                target.approved_at.get_or_insert(approved_at);
                target.fingerprint.get_or_insert_with(|| fingerprint.into());
                if target.let_in_by.is_none() {
                    target.let_in_by = let_in_by;
                }
                return Ok((true, true));
            }
            Ok((true, false))
        })
    }

    /// The person approved this pairing on the Mac, for the phone key whose
    /// fingerprint they compared: the device is pinned to that key at once,
    /// so the code's token alone, with another key, cannot claim it.
    pub fn approve(&self, device_id: &str, fingerprint: &str, public_key: &str) -> Result<()> {
        self.approve_from(device_id, fingerprint, public_key, LetInBy::default())
    }

    /// Admitted automatically via `auto_approve_account_devices` (revoked if that setting is turned off).
    pub fn approve_auto(&self, device_id: &str, fingerprint: &str, public_key: &str) -> Result<()> {
        self.approve_from(device_id, fingerprint, public_key, LetInBy { automatic: true, ..LetInBy::default() })
    }

    /// [`Self::approve`], by the person at `let_in_by`.
    pub fn approve_from(&self, device_id: &str, fingerprint: &str, public_key: &str, let_in_by: LetInBy) -> Result<()> {
        self.update(device_id, |device| {
            if !device.public_key.is_empty() && device.public_key != public_key {
                return Err(anyhow!("paired device public key changed"));
            }
            device.public_key = public_key.into();
            device.approved_at = Some(Utc::now().to_rfc3339());
            device.fingerprint = Some(fingerprint.into());
            device.let_in_by = Some(let_in_by);
            Ok(())
        })
    }

    /// What the phone calls itself (`device.describe`), already cleaned.
    pub fn describe(&self, device_id: &str, label: &str, platform: &str) -> Result<()> {
        self.update(device_id, |device| {
            device.label = label.into();
            device.platform = platform.into();
            Ok(())
        })
    }

    /// Saves the paired phone's `relayDeviceId` (`installation_id`) and
    /// Curve25519 push decryption public key received over the E2EE channel.
    pub fn set_push_encryption(
        &self,
        device_id: &str,
        relay_device_id: &str,
        push_public_key: &str,
    ) -> Result<()> {
        self.update(device_id, |device| {
            device.installation_id = Some(relay_device_id.into());
            device.push_public_key = Some(push_public_key.into());
            Ok(())
        })
    }

    /// Saves the paired phone's notification preferences (`enabled` and optional
    /// filter) so this Mac suppresses unwanted APNs/FCM cloud pushes while the
    /// phone is offline or in a multi-device setup.
    pub fn set_notification_preferences(
        &self,
        device_id: &str,
        enabled: bool,
        filter: Option<DeviceNotificationFilter>,
    ) -> Result<()> {
        self.update(device_id, |device| {
            device.notifications_enabled = Some(enabled);
            if enabled {
                device.notification_filter = filter;
            } else if let Some(filter) = filter {
                device.notification_filter = Some(filter);
            }
            Ok(())
        })
    }

    /// Evaluates active paired devices against `event` using each device's
    /// persisted `notifications_enabled` and `notification_filter`.
    pub(crate) fn evaluate_push_targets(
        &self,
        user_id: Option<&str>,
        event: &super::cloud_push::CloudPushEvent,
    ) -> PushTargetDecision {
        let Ok(devices) = self.list() else {
            return PushTargetDecision::default();
        };
        evaluate_push_targets_for_devices(&devices, user_id, event)
    }

    /// Returns whether any paired device NOT in `live_device_ids` wants `event`.
    pub(crate) fn has_offline_push_targets(
        &self,
        user_id: Option<&str>,
        live_device_ids: &[String],
        event: &super::cloud_push::CloudPushEvent,
    ) -> bool {
        let Ok(devices) = self.list() else {
            return false;
        };
        let offline: Vec<DeviceEntry> = devices
            .into_iter()
            .filter(|device| !live_device_ids.iter().any(|live| live == &device.id))
            .collect();
        evaluate_push_targets_for_devices(&offline, user_id, event).any_admitted
    }

    fn update(&self, device_id: &str, change: impl FnOnce(&mut DeviceEntry) -> Result<()>) -> Result<()> {
        rewrite(|file| {
            let device = file
                .devices
                .iter_mut()
                .find(|device| device.id == device_id && device.revoked_at.is_none())
                .ok_or_else(|| anyhow!("paired device was revoked"))?;
            change(device)?;
            Ok(((), true))
        })
    }

    pub fn revoke(&self, device_id: &str) -> Result<Option<DeviceEntry>> {
        revoke_in(&root()?, device_id)
    }

    pub fn revoke_automatic_for_user(&self, user_id: &str) -> Result<Vec<DeviceEntry>> {
        rewrite(|file| {
            let mut removed = Vec::new();
            file.devices.retain(|device| {
                let matches = device.provenance == DeviceProvenance::Automatic && device.bound_user_id.as_deref() == Some(user_id);
                if matches {
                    removed.push(device.clone());
                }
                !matches
            });
            Ok((removed, true))
        })
    }

    /// Remove devices admitted automatically via `auto_approve_account_devices`,
    /// leaving QR-paired and manually approved devices untouched.
    pub fn remove_auto_approved(&self) -> Result<Vec<DeviceEntry>> {
        rewrite(|file| {
            let mut removed = Vec::new();
            file.devices.retain(|device| {
                let matches = device.revoked_at.is_none()
                    && device.provenance == DeviceProvenance::Automatic
                    && device.let_in_by.as_ref().is_some_and(|by| by.automatic);
                if matches {
                    removed.push(device.clone());
                }
                !matches
            });
            let changed = !removed.is_empty();
            Ok((removed, changed))
        })
    }

    /// Include retired records so a retry can finish fencing in-memory grants
    /// after another poller has already removed the credential.
    pub fn automatic_for_grant(&self, user_id: &str, generation: u64, installation_id: &str, request_id: &str) -> Result<Vec<DeviceEntry>> {
        Ok(read_in(&root()?)?.devices.into_iter().filter(|device| {
            device.provenance == DeviceProvenance::Automatic
                && device.bound_user_id.as_deref() == Some(user_id)
                && device.binding_generation == generation
                && device.installation_id.as_deref() == Some(installation_id)
                && device.created_request_id.as_deref() == Some(request_id)
        }).collect())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct PushTargetDecision {
    /// Admitted devices that have registered an E2EE push public key: `(relay_device_id, push_public_key)`.
    pub(crate) recipients: Vec<(String, String)>,
    /// Explicitly rejected devices' `relay_device_id`s to exclude on the push server.
    pub(crate) excluded_device_ids: Vec<String>,
    /// True when at least one non-session paired device exists for this user on this Mac.
    pub(crate) has_known_devices: bool,
    /// True when at least one paired device admitted `event`.
    pub(crate) any_admitted: bool,
}

pub(crate) fn evaluate_push_targets_for_devices(
    devices: &[DeviceEntry],
    user_id: Option<&str>,
    event: &super::cloud_push::CloudPushEvent,
) -> PushTargetDecision {
    let mut decision = PushTargetDecision::default();
    let mut seen_recipients = std::collections::HashSet::new();
    let mut seen_excluded = std::collections::HashSet::new();
    let mut admitted_relay_ids = std::collections::HashSet::new();

    for device in devices {
        if device.scope == DeviceScope::Session {
            continue;
        }
        // Skip unclaimed pairing offers (consistent with `has_paired_phone`).
        if device.approved_at.is_none() && device.last_seen_at.is_none() {
            continue;
        }
        if let (Some(uid), Some(bound)) = (user_id, device.bound_user_id.as_deref()) {
            if bound != uid {
                continue;
            }
        }
        decision.has_known_devices = true;

        let admitted = device.notifications_enabled != Some(false)
            && device.notification_filter.as_ref().is_none_or(|filter| {
                filter.admits(
                    event.notice_kind_name,
                    event.needs_me,
                    event.global_scope,
                    event.session_id.as_deref(),
                )
            });

        let relay_device_id = device
            .installation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if admitted {
            decision.any_admitted = true;
            if let Some(rid) = relay_device_id {
                admitted_relay_ids.insert(rid.to_string());
                if let Some(push_pk) = device
                    .push_public_key
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if seen_recipients.insert(rid.to_string()) {
                        decision
                            .recipients
                            .push((rid.to_string(), push_pk.to_string()));
                    }
                }
            }
        } else if let Some(rid) = relay_device_id {
            if seen_excluded.insert(rid.to_string()) {
                decision.excluded_device_ids.push(rid.to_string());
            }
        }
    }

    // If duplicate device rows share the same relay_device_id and one admitted it,
    // never exclude that relay_device_id.
    decision
        .excluded_device_ids
        .retain(|rid| !admitted_relay_ids.contains(rid));

    decision
}

/// The paired phones in the store at `root` (`terminalx-serve devices --data-dir`).
pub fn list_in(root: &Path) -> Result<Vec<DeviceEntry>> {
    Ok(read_in(root)?.devices.into_iter().filter(|device| device.revoked_at.is_none()).collect())
}

/// Revoke a paired phone in the store at `root`: the revoked record, if it was paired.
pub fn revoke_in(root: &Path, device_id: &str) -> Result<Option<DeviceEntry>> {
    rewrite_in(root, |file| {
        let Some(entry) = file.devices.iter_mut().find(|device| device.id == device_id && device.revoked_at.is_none()) else {
            return Ok((None, false));
        };
        entry.revoked_at = Some(Utc::now().to_rfc3339());
        Ok((Some(entry.clone()), true))
    })
}

pub fn load_account_mirror() -> Result<Option<AccountMirror>> {
    crate::store::read_json(&crate::store::root()?.join("account.json"))
}

pub fn save_account_mirror(mirror: &AccountMirror) -> Result<()> {
    crate::store::write_json(&crate::store::root()?.join("account.json"), mirror)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_runtime::mobile::model::DeviceScope;

    fn device(id: &str, token: &str, provenance: DeviceProvenance) -> DeviceEntry {
        DeviceEntry {
            id: id.into(),
            label: "Phone".into(),
            platform: "ios".into(),
            token: token_hash(token),
            scope: DeviceScope::Driver,
            provenance,
            bound_user_id: (provenance == DeviceProvenance::Automatic).then(|| "user".into()),
            binding_generation: 4,
            public_key: String::new(),
            created_at: Utc::now().to_rfc3339(),
            last_seen_at: None,
            revoked_at: None,
            installation_id: None,
            created_request_id: None,
            fingerprint: None,
            approved_at: None,
            connection: None,
            last_seen_transport: None,
            push_public_key: None,
            notifications_enabled: None,
            notification_filter: None,
            let_in_by: None,
        }
    }

    #[test]
    fn binding_generation_fences_only_account_pairings() {
        let _home = crate::store::temp_home();
        let registry = DeviceRegistry;
        registry
            .add(device("automatic", "auto", DeviceProvenance::Automatic))
            .unwrap();
        registry
            .add(device("explicit", "qr", DeviceProvenance::Explicit))
            .unwrap();

        assert!(registry.find_by_token("auto", Some(4)).unwrap().is_some());
        assert!(registry.find_by_token("auto", Some(5)).unwrap().is_none());
        assert!(registry.find_by_token("qr", Some(5)).unwrap().is_some());
    }

    #[test]
    fn sign_out_removes_only_automatic_devices() {
        let _home = crate::store::temp_home();
        let registry = DeviceRegistry;
        registry
            .add(device("a", "a", DeviceProvenance::Automatic))
            .unwrap();
        registry
            .add(device("e", "e", DeviceProvenance::Explicit))
            .unwrap();

        let removed = registry.revoke_automatic_for_user("user").unwrap();
        assert_eq!(removed.len(), 1);
        assert_eq!(registry.list().unwrap()[0].id, "e");
    }

    #[test]
    fn startup_removes_only_credentials_that_never_authenticated() {
        let _home = crate::store::temp_home();
        let registry = DeviceRegistry;
        let mut connected = device("connected", "one", DeviceProvenance::Explicit);
        connected.last_seen_at = Some(Utc::now().to_rfc3339());
        registry.add(connected).unwrap();
        registry
            .add(device("pending", "two", DeviceProvenance::Explicit))
            .unwrap();

        assert_eq!(registry.remove_unclaimed().unwrap(), ["pending"]);
        assert_eq!(registry.list().unwrap()[0].id, "connected");
    }

    #[test]
    fn failed_pairing_discards_only_an_unclaimed_device() {
        let _home = crate::store::temp_home();
        let registry = DeviceRegistry;
        let mut connected = device("connected", "one", DeviceProvenance::Explicit);
        connected.last_seen_at = Some(Utc::now().to_rfc3339());
        registry.add(connected).unwrap();
        registry
            .add(device("pending", "two", DeviceProvenance::Explicit))
            .unwrap();

        assert!(registry.discard_unclaimed("pending").unwrap());
        assert!(!registry.discard_unclaimed("connected").unwrap());
        assert_eq!(registry.list().unwrap()[0].id, "connected");
    }

    #[test]
    fn a_change_by_one_process_is_never_undone_by_the_other() {
        // The window and the runtime each hold a registry; neither may write
        // back a stale copy over the other's change (PRO-359).
        let _home = crate::store::temp_home();
        let (window, runtime) = (DeviceRegistry, DeviceRegistry);
        window.add(device("phone", "one", DeviceProvenance::Explicit)).unwrap();
        window.add(device("tablet", "two", DeviceProvenance::Explicit)).unwrap();
        assert!(runtime.find_by_token("one", None).unwrap().is_some(), "a device the window added is admitted by the runtime");

        window.revoke("tablet").unwrap();
        runtime.touch("phone", "key", "fingerprint", PairingTransport::Direct).unwrap();
        let listed = window.list().unwrap();
        assert_eq!(listed.iter().map(|device| device.id.as_str()).collect::<Vec<_>>(), ["phone"], "the revoke stays");
        assert!(listed[0].last_seen_at.is_some(), "and so does the runtime's touch");
        assert!(runtime.find_by_token("two", None).unwrap().is_none(), "a revoked device is refused at once");
    }

    #[test]
    fn evaluates_per_device_push_preferences_for_multi_device_setups() {
        use crate::local_runtime::mobile::model::{
            DeviceNotificationFilter, DeviceNotificationSessionOverride,
            DeviceNotificationSessionScope,
        };
        use crate::phone::cloud_push::{CloudPushEvent, CloudPushEventKind};

        let mut iphone = device("iphone", "tok-1", DeviceProvenance::Automatic);
        iphone.last_seen_at = Some(Utc::now().to_rfc3339());
        iphone.installation_id = Some("relay-iphone".into());
        iphone.push_public_key = Some("pk-iphone".into());
        iphone.notifications_enabled = Some(true);
        iphone.notification_filter = Some(DeviceNotificationFilter {
            kinds: Some(vec!["approval".into(), "question".into()]),
            sessions: Some(DeviceNotificationSessionScope::All),
            overrides: std::collections::HashMap::from([(
                "sess-muted".into(),
                DeviceNotificationSessionOverride::Mute,
            )]),
        });

        let mut ipad = device("ipad", "tok-2", DeviceProvenance::Automatic);
        ipad.last_seen_at = Some(Utc::now().to_rfc3339());
        ipad.installation_id = Some("relay-ipad".into());
        ipad.push_public_key = Some("pk-ipad".into());
        ipad.notifications_enabled = Some(true);
        ipad.notification_filter = Some(DeviceNotificationFilter {
            kinds: Some(vec!["approval".into(), "question".into(), "finished".into()]),
            sessions: Some(DeviceNotificationSessionScope::All),
            overrides: std::collections::HashMap::new(),
        });

        let mut muted_phone = device("muted", "tok-3", DeviceProvenance::Automatic);
        muted_phone.last_seen_at = Some(Utc::now().to_rfc3339());
        muted_phone.installation_id = Some("relay-muted".into());
        muted_phone.push_public_key = Some("pk-muted".into());
        muted_phone.notifications_enabled = Some(false);

        // Unclaimed pairing offer must be ignored when evaluating push targets.
        let unclaimed_offer = device("unclaimed", "tok-4", DeviceProvenance::Explicit);

        let devices = vec![iphone, ipad, muted_phone, unclaimed_offer];

        // 1. Finished: only iPad admits it; iPhone and muted_phone are excluded.
        let finished = CloudPushEvent {
            kind: CloudPushEventKind::Finished,
            notice_kind_name: "finished",
            needs_me: false,
            global_scope: false,
            session_id: Some("sess-1".into()),
            tab_id: None,
            title: "Done".into(),
            body: "All green".into(),
            session_title: None,
        };
        let decision = evaluate_push_targets_for_devices(&devices, Some("user"), &finished);
        assert!(decision.has_known_devices);
        assert!(decision.any_admitted);
        assert_eq!(decision.recipients, vec![("relay-ipad".into(), "pk-ipad".into())]);
        assert_eq!(
            decision.excluded_device_ids,
            vec!["relay-iphone".to_string(), "relay-muted".to_string()]
        );

        // 2. Approval on sess-muted: iPhone muted this session, iPad admits it.
        let approval_muted = CloudPushEvent {
            kind: CloudPushEventKind::Approval,
            notice_kind_name: "approval",
            needs_me: true,
            global_scope: false,
            session_id: Some("sess-muted".into()),
            tab_id: None,
            title: "Approve".into(),
            body: "Run cmd".into(),
            session_title: None,
        };
        let decision2 = evaluate_push_targets_for_devices(&devices, Some("user"), &approval_muted);
        assert!(decision2.any_admitted);
        assert_eq!(decision2.recipients, vec![("relay-ipad".into(), "pk-ipad".into())]);
        assert_eq!(
            decision2.excluded_device_ids,
            vec!["relay-iphone".to_string(), "relay-muted".to_string()]
        );

        // 3. UsageLimit: nobody wants it -> any_admitted is false so desktop skips API call.
        let usage_limit = CloudPushEvent {
            kind: CloudPushEventKind::UsageLimit,
            notice_kind_name: "usage_limit",
            needs_me: false,
            global_scope: false,
            session_id: Some("sess-1".into()),
            tab_id: None,
            title: "Limit".into(),
            body: "Reached".into(),
            session_title: None,
        };
        let decision3 = evaluate_push_targets_for_devices(&devices, Some("user"), &usage_limit);
        assert!(decision3.has_known_devices);
        assert!(!decision3.any_admitted);
        assert!(decision3.recipients.is_empty());
    }
}
