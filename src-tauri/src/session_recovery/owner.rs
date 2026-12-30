//! Whose turn it is, and whether that person may still have it go on.
//!
//! A turn that was cut off goes on in the name of the person who asked for
//! it. That person may have lost the right since: a phone was removed, a
//! guest was sent away, a member became a viewer. So the right is never kept,
//! only who it was. It is looked up again when the timer is set and once more
//! right before the message is sent, and a question that cannot be answered
//! is a no: the turn then waits for somebody to press Continue.

use serde::{Deserialize, Serialize};

/// Who asked for a turn. Another person's message, approval or answer in it
/// makes it nobody's.
#[derive(Clone, Default)]
pub enum TurnOwner {
    /// The owner of this computer, at it.
    #[default]
    Here,
    /// The owner, on a paired phone. It may be asleep or out of reach when the
    /// turn goes on, so its connection says nothing; its pairing does.
    Phone { device: String, mode: String },
    /// A member of a cloud workspace.
    Member { user: String },
    /// A guest of a shared session, by the right that is live in the share.
    Guest(Box<crate::local_sharing::WritePermit>),
}

/// An owner as it is written down. A guest is not: a share ends with the
/// runtime, and its guests' rights with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "from", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Kept {
    Phone { device: String, mode: String },
    Member { user: String },
}

/// A running turn of somebody who is not at this computer, on disk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OtherTurn { pub(super) seq: u64, owner: Kept }

impl OtherTurn {
    /// `None` for the turns that are not kept here: the ones asked for at this
    /// computer have a place of their own, and a guest's are not written down.
    pub(super) fn of(seq: u64, owner: &TurnOwner) -> Option<Self> {
        let owner = match owner {
            TurnOwner::Phone { device, mode } => Kept::Phone { device: device.clone(), mode: mode.clone() },
            TurnOwner::Member { user } => Kept::Member { user: user.clone() },
            TurnOwner::Here | TurnOwner::Guest(_) => return None,
        };
        Some(Self { seq, owner })
    }

    pub(super) fn into_owner(self) -> TurnOwner {
        match self.owner {
            Kept::Phone { device, mode } => TurnOwner::Phone { device, mode },
            Kept::Member { user } => TurnOwner::Member { user },
        }
    }
}

impl TurnOwner {
    /// Whether input from `other` is input from the same person in the same
    /// place, which leaves the turn theirs.
    pub fn is(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Here, Self::Here) => true,
            (Self::Phone { device, .. }, Self::Phone { device: other, .. }) => device == other,
            (Self::Member { user }, Self::Member { user: other }) => user == other,
            (Self::Guest(permit), Self::Guest(other)) => permit.share_generation == other.share_generation && permit.connection_id == other.connection_id,
            _ => false,
        }
    }
}

/// Whether a phone may still have work done here: it is paired, not removed,
/// and may write; the tab still asks for the permissions it asked for then;
/// and this computer still lets paired devices in at all.
pub fn phone_may_go_on(device: &str, mode: &str, mode_now: &str) -> anyhow::Result<bool> {
    use crate::local_runtime::mobile::model::DeviceScope;
    if mode != mode_now || crate::data_privacy::require_network().is_err() { return Ok(false); }
    Ok(crate::phone::registry::DeviceRegistry.list()?.iter().any(|entry| entry.id == device && entry.scope == DeviceScope::Driver))
}

/// Who may drive in a cloud workspace, as it says now.
pub trait MemberRights: Send + Sync {
    /// Whether the workspace has said who its members are.
    fn known(&self) -> bool;
    /// Whether `user` may write in `tab`, and nobody else is writing there.
    fn may_drive(&self, user: &str, tab: &str) -> bool;
}
