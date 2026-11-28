//! Paired-device admission belongs to the process that writes the session.
//! This is authenticated desktop IPC, never a device-facing command surface.
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use super::{Attachment, Lifetime};

#[path = "../pairing/model.rs"]
pub mod model;
use model::{AccountMirror, DeviceEntry, DeviceFile, DeviceProvenance, DeviceScope};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor {
    pub epoch: String,
    pub lease: String,
    pub generation: u64,
    pub user_id: Option<String>,
}

struct Owner { actor: Actor, attachment: Arc<Attachment>, revoked: bool }

pub struct Grant {
    actor: Actor,
    pub(crate) privacy: crate::data_privacy::Ticket,
    attachment: Arc<Attachment>,
    pub device: DeviceEntry,
    active: Mutex<bool>,
    observations: super::mobile_output::Observations,
}

pub struct ReadGuard<'a> {
    _privacy: crate::data_privacy::RemoteWrite,
    _active: MutexGuard<'a, bool>,
    _attachment: MutexGuard<'a, Option<std::time::Instant>>,
}

impl Grant {
    pub fn enter(&self) -> Result<ReadGuard<'_>> {
        let privacy = self.privacy.enter()?;
        let attachment = self.attachment.enter()?;
        let active = self.active.lock().unwrap();
        if !*active { bail!("The paired-device grant was revoked."); }
        Ok(ReadGuard { _privacy:privacy, _active:active, _attachment:attachment })
    }
    pub fn valid(&self) -> bool { self.enter().is_ok() }
    fn revoke(&self) {
        *self.active.lock().unwrap() = false;
        self.observations.clear();
    }
    pub fn driver(&self) -> Result<()> {
        if self.device.scope != DeviceScope::Driver { bail!("This paired device is read-only."); }
        Ok(())
    }
}

#[derive(Clone)]
pub struct WritePermit {
    pub grant: Arc<Grant>,
    revision: Arc<Mutex<u64>>,
    epoch: u64,
    mode: String,
}

pub struct WriteGuard<'a> {
    _grant: ReadGuard<'a>,
    _revision: MutexGuard<'a, u64>,
}

impl WritePermit {
    pub fn enter(&self) -> Result<WriteGuard<'_>> {
        self.grant.driver()?;
        let grant = self.grant.enter()?;
        let revision = self.revision.lock().unwrap();
        if *revision != self.epoch { bail!("The tab changed before paired-device input was delivered."); }
        Ok(WriteGuard { _grant:grant,_revision:revision })
    }
    pub fn valid(&self) -> bool { self.enter().is_ok() }
    pub fn check_mode(&self, session: &str, tab: &str) -> Result<()> {
        let entry = crate::store::index::get(session)?;
        if entry.tab(tab).is_none_or(|tab| tab.permission_mode != self.mode) {
            bail!("The permission mode changed before mobile input was delivered.");
        }
        Ok(())
    }
}

const MAX_LEGACY_RETIRED: usize = 4096;

#[derive(Default)]
struct State {
    owners: HashMap<String, Owner>,
    connections: HashMap<String, Arc<Grant>>,
    revoked: HashSet<(String,String)>,
    revisions: HashMap<String,Arc<Mutex<u64>>>,
    drivers: HashMap<String, Arc<Driver>>,
    forwarded: HashMap<String, ForwardedPhone>,
    legacy_retired: HashSet<String>,
    legacy_retired_order: VecDeque<String>,
}

struct ForwardedPhone {
    legacy: bool,
    device: Option<String>,
    output: tokio::sync::watch::Sender<u64>,
}

#[cfg(unix)]
pub(crate) struct ForwardedOutput {
    registry: Arc<Registry>,
    id: String,
    pub(crate) authority: tokio::sync::watch::Receiver<u64>,
}

#[cfg(unix)]
impl Drop for ForwardedOutput {
    fn drop(&mut self) {
        self.registry.0.lock().unwrap().forwarded.remove(&self.id);
    }
}

/// The fifth field is each pane's input gate: see [`Registry::desktop_input`].
#[derive(Default)]
pub struct Registry(Mutex<State>, Mutex<Queue>, std::sync::atomic::AtomicBool, Mutex<HashSet<(String,String)>>, Mutex<HashMap<String,Arc<Mutex<()>>>>);

impl State {
    fn owner(&self, actor: &Actor) -> Result<()> {
        if self.owners.get(&actor.lease).is_none_or(|owner| owner.actor != *actor || owner.revoked) {
            bail!("The paired-device account or desktop attachment changed.");
        }
        Ok(())
    }
}

struct Driver {
    connection: String,
    grant: Arc<Grant>,
    active: Mutex<bool>,
    session: String,
    tab: String,
    pane: String,
    pid: u32,
}
impl Driver {
    fn valid(&self) -> bool {
        let Ok(_grant) = self.grant.enter() else { return false };
        *self.active.lock().unwrap()
    }
}

pub(crate) const QUEUE_CHANGED: &str = "mobile_queue_changed";

struct Pending {
    /// Assigned once when the runtime admits this follow-up to the queue.
    queue_id: Option<uuid::Uuid>,
    session: String,
    tab: String,
    agent: String,
    display: String,
    images: Vec<crate::session::ImageInput>,
    permit: WritePermit,
    /// The phone's id for this message (#675): sending it again finds this
    /// copy instead of adding a second one.
    message: Option<String>,
}

/// One phone message to one tab, by the id the phone gave it (#675).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MessageKey { session: String, tab: String, id: String }

/// What a phone sending a message again finds of the copy it sent first
/// (#675). The phone learns of a send only from the reply, which a dropped
/// connection loses, and a queued copy outlives that reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Repeat {
    /// The agent has it. Nothing is sent.
    Delivered,
    /// Still waiting for the agent's turn. A copy queued under a connection
    /// is skipped once that connection closes, so it now waits under this
    /// one, in the same place in line.
    Requeued,
    /// Being typed to the agent right now: whether it arrives is not known yet.
    Delivering,
}

/// What a phone send came to.
enum Sent { Outcome(crate::session::SendOutcome), Repeat(Repeat) }

/// Where the first copy of a phone message is.
enum Earlier { Delivered, Delivering, Queued(usize) }

/// A phone message the agent has is remembered for a day, at most this many.
const DELIVERED_KEEP: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
const DELIVERED_COUNT: usize = 1_000;

#[derive(Default)]
struct Queue {
    items: VecDeque<Arc<Pending>>,
    in_flight: usize,
    in_flight_bytes: usize,
    // A delivery attempt is still waiting until the writer accepts or drops it.
    preview_in_flight: Option<Arc<Pending>>,
    /// Phone messages `drain` is delivering right now (#675).
    delivering: HashSet<MessageKey>,
    /// Phone messages the agent has, oldest first (#675).
    delivered: VecDeque<(MessageKey, std::time::Instant)>,
}
impl Queue {
    fn accepts(&self, bytes: usize) -> bool {
        self.items.len() + self.in_flight < 64
            && self.items.iter().map(|item| item.bytes()).sum::<usize>() + self.in_flight_bytes + bytes <= 16 * 1024 * 1024
    }

    fn earlier(&mut self, key: &MessageKey, now: std::time::Instant) -> Option<Earlier> {
        self.delivered.retain(|(_, at)| now.duration_since(*at) < DELIVERED_KEEP);
        if self.delivered.iter().any(|(delivered, _)| delivered == key) { return Some(Earlier::Delivered); }
        if self.delivering.contains(key) { return Some(Earlier::Delivering); }
        self.items.iter().position(|item| item.is(key)).map(Earlier::Queued)
    }

    fn record_delivered(&mut self, key: MessageKey, now: std::time::Instant) {
        self.delivered.push_back((key, now));
        while self.delivered.len() > DELIVERED_COUNT { self.delivered.pop_front(); }
    }
}
struct InFlight<'a> { queue: &'a Mutex<Queue>, bytes: usize, key: Option<MessageKey> }
impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        let mut queue = self.queue.lock().unwrap();
        queue.preview_in_flight = None;
        queue.in_flight -= 1;
        queue.in_flight_bytes -= self.bytes;
        if let Some(key) = &self.key { queue.delivering.remove(key); }
    }
}
#[derive(Clone, Serialize)]
struct QueuePreview {
    id: uuid::Uuid,
    text: String,
}

impl Pending {
    fn preview(&self) -> Option<QueuePreview> {
        let id = self.queue_id?;
        let text = if !self.display.is_empty() { self.display.clone() }
            else if self.images.is_empty() { "Attachment".into() }
            else { self.images.iter().map(|image| image.name.as_deref().unwrap_or("Image")).collect::<Vec<_>>().join(", ") };
        Some(QueuePreview { id, text })
    }

    fn bytes(&self) -> usize { self.agent.len() + self.display.len() + self.images.iter().map(|image| image.data.len()).sum::<usize>() }
    fn key(&self) -> Option<MessageKey> {
        self.message.as_ref().map(|id| MessageKey { session: self.session.clone(), tab: self.tab.clone(), id: id.clone() })
    }
    fn is(&self, key: &MessageKey) -> bool {
        self.message.as_deref() == Some(key.id.as_str()) && self.session == key.session && self.tab == key.tab
    }
    fn send(&self, manager: &crate::session::SessionManager) -> Result<crate::session::SendOutcome> {
        manager.send_mobile((&self.session, &self.tab), self.agent.clone(), self.display.clone(), self.images.clone(), self.permit.clone(), self.queue_id)
    }
}

impl Registry {
    // Lock hierarchy: pane gate (claims only), sharing/admission (when needed),
    // attachment, grant, driver/revision, registry metadata. Never wait for
    // authority under registry, and never write to a terminal under it.
    // An attachment serializes mutations for its lease; revalidate metadata after
    // acquiring it so a delayed old-generation request cannot affect a new owner.
    fn owner_attachment(&self, actor: &Actor) -> Result<Arc<Attachment>> {
        let attachment = {
            let state = self.0.lock().unwrap();
            state.owner(actor)?;
            state.owners[&actor.lease].attachment.clone()
        };
        #[cfg(test)]
        lock_tests::after_snapshot();
        Ok(attachment)
    }

    fn check_owner(&self, actor: &Actor) -> Result<()> {
        let attachment = self.owner_attachment(actor)?;
        let _attached = attachment.enter()?;
        self.0.lock().unwrap().owner(actor)
    }

    fn prune(&self) {
        let (owners, connections, drivers) = {
            let state = self.0.lock().unwrap();
            (state.owners.iter().map(|(key,owner)|(key.clone(),owner.attachment.clone())).collect::<Vec<_>>(),
             state.connections.iter().map(|(key,grant)|(key.clone(),grant.clone())).collect::<Vec<_>>(),
             state.drivers.iter().map(|(key,driver)|(key.clone(),driver.clone())).collect::<Vec<_>>())
        };
        let owners: Vec<_> = owners.into_iter().filter(|(_,attachment)| !attachment.valid()).collect();
        let connections: Vec<_> = connections.into_iter().filter(|(_,grant)| !grant.attachment.valid()).collect();
        let drivers: Vec<_> = drivers.into_iter().filter(|(_,driver)| !driver.valid()).collect();
        let mut state = self.0.lock().unwrap();
        // Invalid authority never revives. Pointer identity protects replacements
        // installed after this snapshot; no child lock is taken in this section.
        for (key,attachment) in owners {
            if state.owners.get(&key).is_some_and(|owner| Arc::ptr_eq(&owner.attachment,&attachment)) { state.owners.remove(&key); }
        }
        for (key,grant) in connections {
            if state.connections.get(&key).is_some_and(|current| Arc::ptr_eq(current,&grant)) { state.connections.remove(&key); }
        }
        for (key,driver) in drivers {
            if state.drivers.get(&key).is_some_and(|current| Arc::ptr_eq(current,&driver)) { state.drivers.remove(&key); }
        }
        let leases: HashSet<_> = state.owners.keys().cloned().collect();
        state.revoked.retain(|(lease,_)| leases.contains(lease));
    }

    fn drivers(&self) -> Vec<Arc<Driver>> {
        self.0.lock().unwrap().drivers.values().cloned().collect()
    }
    fn claim_driver(&self, connection: &str, permit: &WritePermit, session: &str, tab: &str, pane: &str, pid: u32) -> Result<Arc<Driver>> {
        self.prune();
        let gate = self.gate(pane);
        let _gate = gate.lock().unwrap();
        let _admitted = permit.enter()?;
        let mut state = self.0.lock().unwrap();
        state.owner(&permit.grant.actor)?;
        let key = format!("{session}/{tab}");
        if let Some(driver) = state.drivers.get(&key) {
            if driver.connection != connection || driver.pane != pane || driver.pid != pid {
                bail!("Another mobile client or terminal instance owns this driver lease.");
            }
            return Ok(driver.clone());
        }
        if state.drivers.len() >= 128 { bail!("Too many mobile driver leases."); }
        let driver = Arc::new(Driver { connection:connection.into(),grant:permit.grant.clone(),active:Mutex::new(true),
            session:session.into(),tab:tab.into(),pane:pane.into(),pid });
        state.drivers.insert(key,driver.clone());
        Ok(driver)
    }

    fn release_driver(&self, actor: &Actor, connection: &str, session: &str, tab: &str) -> Result<()> {
        let attachment = self.owner_attachment(actor)?;
        let _attached = attachment.enter()?;
        let key = format!("{session}/{tab}");
        let driver = {
            let state = self.0.lock().unwrap();
            state.owner(actor)?;
            state.drivers.get(&key).cloned()
        };
        if let Some(driver) = driver {
            if driver.connection != connection || driver.grant.actor != *actor { bail!("The driver lease belongs to another connection."); }
            *driver.active.lock().unwrap() = false;
            let mut state = self.0.lock().unwrap();
            if state.drivers.get(&key).is_some_and(|current| Arc::ptr_eq(current,&driver)) { state.drivers.remove(&key); }
        }
        Ok(())
    }

    /// One pane's gate, which a driver claim and desktop input to that pane
    /// both hold. Gates nobody holds are dropped as others are handed out.
    fn gate(&self, pane: &str) -> Arc<Mutex<()>> {
        let mut gates = self.4.lock().unwrap();
        gates.retain(|_, gate| Arc::strong_count(gate) > 1);
        gates.entry(pane.into()).or_default().clone()
    }

    pub(crate) fn desktop_input<T>(&self, pane: &str, write: impl FnOnce() -> Result<T>) -> Result<T> {
        self.prune();
        // Claim/release and desktop input serialize at the owner, not at an
        // asynchronously projected boolean in the window. They meet at the
        // pane's gate, not the registry: the write can wait on a program that
        // has stopped reading, and every hook, control request and the
        // owner's own loop need the registry meanwhile (#661).
        let gate = self.gate(pane);
        let _gate = gate.lock().unwrap();
        self.refuse_if_driven(pane)?;
        write()
    }

    /// Refuse desktop input to a pane a mobile device drives, before queueing
    /// it. Only a first answer: [`Self::desktop_input`] asks again at the write.
    pub(crate) fn check_desktop_input(&self, pane: &str) -> Result<()> {
        self.prune();
        self.refuse_if_driven(pane)
    }

    fn refuse_if_driven(&self, pane: &str) -> Result<()> {
        if self.0.lock().unwrap().drivers.values().any(|driver| driver.pane == pane) {
            bail!("A mobile device is driving this terminal.");
        }
        Ok(())
    }

    fn publish_drivers(&self, manager: &crate::session::SessionManager) {
        let current: HashSet<_> = self.drivers().iter().filter(|driver|driver.valid())
            .map(|driver|(driver.session.clone(),driver.tab.clone())).collect();
        let changes = {
            let mut previous = self.3.lock().unwrap();
            let changes: Vec<_> = current.difference(&previous).map(|key|(key.clone(),true))
                .chain(previous.difference(&current).map(|key|(key.clone(),false))).collect();
            *previous = current;
            changes
        };
        for ((session,tab),active) in changes { manager.mobile_driver_changed(&session,&tab,active); }
    }

    pub(crate) fn driven_tabs(&self) -> Vec<String> {
        let mut tabs: Vec<_> = self.drivers().iter().filter(|driver| driver.valid()).map(|driver| driver.tab.clone()).collect();
        tabs.sort(); tabs.dedup(); tabs
    }

    pub fn has_pending(&self) -> bool {
        let queue = self.1.lock().unwrap();
        !queue.items.is_empty() || queue.in_flight != 0
    }

    fn waiting(&self, session: &str, tab: &str) -> Vec<QueuePreview> {
        let queue = self.1.lock().unwrap();
        let mut items: Vec<_> = queue.items.iter().chain(&queue.preview_in_flight)
            .filter(|item| item.session == session && item.tab == tab).filter_map(|item| item.preview()).collect();
        // drain rotates the queue while checking permits and retrying busy tabs.
        items.sort_by_key(|item| item.id);
        items.dedup_by_key(|item| item.id);
        items
    }

    fn send(&self, manager: &crate::session::SessionManager, pending: Pending) -> Result<Sent> {
        if pending.bytes() > MAX_PROMPT_BYTES { bail!("The mobile prompt is too large."); }
        let pending = match self.repeat(pending)? {
            Ok(repeat) => {
                if repeat == Repeat::Requeued { manager.sink().emit(QUEUE_CHANGED, &()); }
                return Ok(Sent::Repeat(repeat));
            }
            Err(pending) => pending,
        };
        match pending.send(manager) {
            Ok(outcome) => {
                if let Some(key) = pending.key() { self.1.lock().unwrap().record_delivered(key, std::time::Instant::now()); }
                Ok(Sent::Outcome(outcome))
            }
            Err(error) if error.is::<Busy>() => {
                self.enqueue(pending)?;
                manager.sink().emit(QUEUE_CHANGED, &());
                Ok(Sent::Outcome(crate::session::SendOutcome { queued:true, events:Vec::new(), in_input:false }))
            }
            Err(error) => Err(error),
        }
    }

    /// What became of the first copy of a phone message sent again (#675),
    /// or the message back when there is none and it is sent as new. A copy
    /// still queued takes this send's permit: the first one's connection is
    /// the one that dropped.
    fn repeat(&self, mut pending: Pending) -> Result<std::result::Result<Repeat, Pending>> {
        let Some(key) = pending.key() else { return Ok(Err(pending)) };
        let mut queue = self.1.lock().unwrap();
        match queue.earlier(&key, std::time::Instant::now()) {
            None => Ok(Err(pending)),
            Some(Earlier::Delivered) => Ok(Ok(Repeat::Delivered)),
            Some(Earlier::Delivering) => Ok(Ok(Repeat::Delivering)),
            Some(Earlier::Queued(index)) => {
                if !pending.permit.valid() { bail!("The mobile grant changed before queueing."); }
                pending.queue_id = queue.items[index].queue_id;
                queue.items[index] = Arc::new(pending);
                Ok(Ok(Repeat::Requeued))
            }
        }
    }

    fn enqueue(&self, mut pending: Pending) -> Result<()> {
        let mut queue = self.1.lock().unwrap();
        if !queue.accepts(pending.bytes()) {
            bail!("The mobile follow-up queue is full.");
        }
        // A stop or revocation between the attempted write and this
        // insertion still cannot make the permit current again.
        if !pending.permit.valid() { bail!("The mobile grant changed before queueing."); }
        pending.queue_id = Some(uuid::Uuid::now_v7());
        queue.items.push_back(Arc::new(pending));
        Ok(())
    }

    pub(crate) fn drain(&self, manager: &crate::session::SessionManager) {
        use std::sync::atomic::Ordering;
        if self.2.swap(true, Ordering::SeqCst) { return; }
        struct Reset<'a>(&'a std::sync::atomic::AtomicBool);
        impl Drop for Reset<'_> { fn drop(&mut self) { self.0.store(false, Ordering::SeqCst); } }
        let _reset = Reset(&self.2);
        self.publish_drivers(manager);
        let count = self.1.lock().unwrap().items.len();
        for _ in 0..count {
            let (pending, flight) = {
                let mut queue = self.1.lock().unwrap();
                let Some(pending) = queue.items.pop_front() else { break };
                let bytes = pending.bytes();
                queue.preview_in_flight = Some(pending.clone());
                queue.in_flight += 1;
                queue.in_flight_bytes += bytes;
                // Marked as it leaves the queue, under the same lock: a repeat
                // must never find it in neither place and send a second copy.
                let key = pending.key();
                if let Some(key) = &key { queue.delivering.insert(key.clone()); }
                (pending,InFlight { queue:&self.1,bytes,key })
            };
            if pending.permit.valid() && pending.permit.check_mode(&pending.session, &pending.tab).is_ok() {
                match pending.send(manager) {
                    Ok(_) => if let Some(key) = pending.key() { self.1.lock().unwrap().record_delivered(key, std::time::Instant::now()); },
                    // Only this pre-effect refusal is retryable. Its queue preview stays in place.
                    Err(error) if error.is::<Busy>() => {
                        self.1.lock().unwrap().items.push_back(pending);
                        continue;
                    }
                    Err(error) => log::warn!("mobile follow-up delivery refused: {error:#}"),
                }
            }
            drop(flight);
            manager.sink().emit(QUEUE_CHANGED, &());
        }
    }

    #[cfg(test)]
    pub fn register(&self, lifetime: &Lifetime, actor: Actor, connection: &str, device_id: &str) -> Result<()> {
        self.register_connection(lifetime, actor, connection, device_id, None)
    }

    fn register_connection(&self, lifetime: &Lifetime, actor: Actor, connection: &str, device_id: &str,
        forwarded: Option<&str>) -> Result<()> {
        if connection.is_empty() || connection.len() > 128 || device_id.is_empty() || device_id.len() > 128 {
            bail!("Invalid paired-device connection.");
        }
        let attachment = lifetime.attachment(&actor.epoch,&actor.lease)?;
        let file: DeviceFile = crate::store::read_json(&crate::store::root()?.join("devices.json"))?.unwrap_or_default();
        let device = file.devices.into_iter().find(|device| device.id == device_id && device.revoked_at.is_none()).context("The device is no longer paired.")?;
        if device.scope == DeviceScope::Session { bail!("Session credentials require scoped session admission."); }
        let mirror: Option<AccountMirror> = crate::store::read_json(&crate::store::root()?.join("account.json"))?;
        match mirror {
            Some(mirror) => {
                if actor.user_id.as_deref() != Some(&mirror.user_id)
                    || device.bound_user_id.as_deref().is_some_and(|user| user != mirror.user_id)
                    || (device.provenance == DeviceProvenance::Automatic && device.binding_generation != mirror.binding_generation) {
                    bail!("The device does not belong to the current host account.");
                }
            }
            None if actor.user_id.is_none() && device.provenance == DeviceProvenance::Explicit && device.bound_user_id.is_none() => {}
            None => bail!("The paired-device host identity is unavailable."),
        }
        self.prune();
        let _attached = attachment.enter()?;
        let old = {
            let state = self.0.lock().unwrap();
            if let Some(owner) = state.owners.get(&actor.lease) {
                if actor.generation < owner.actor.generation || (actor.generation == owner.actor.generation && (actor != owner.actor || owner.revoked)) {
                    bail!("The paired-device account generation is stale.");
                }
                if actor.generation > owner.actor.generation {
                    state.connections.values().filter(|grant| grant.actor.lease == actor.lease).cloned().collect::<Vec<_>>()
                } else { Vec::new() }
            } else { Vec::new() }
        };
        for grant in old { grant.revoke(); }
        let previous = self.0.lock().unwrap().connections.get(connection).cloned();
        if let Some(previous) = previous {
            if previous.actor == actor && previous.device == device && *previous.active.lock().unwrap() { return Ok(()); }
            bail!("The paired-device connection cannot be rebound.");
        }
        let mut state = self.0.lock().unwrap();
        if state.revoked.contains(&(actor.lease.clone(),device_id.into())) { bail!("This device was revoked from the attachment."); }
        // A durable revocation snapshots this same registry after updating
        // devices.json. Either it sees this grant or admission sees the removal.
        anyhow::ensure!(crate::phone::registry::DeviceRegistry.list()?.iter().any(|current| {
            current.id == device_id && current.token == device.token
        }), "The device is no longer paired.");
        // A different attachment can register concurrently, so check again at
        // insertion. Same-lease mutations are serialized by _attached.
        if state.connections.contains_key(connection) { bail!("The paired-device connection cannot be rebound."); }
        if state.connections.len() >= 128 { bail!("Too many paired-device connections."); }
        if let Some(id) = forwarded {
            let route = state.forwarded.get_mut(id).filter(|route| !route.legacy && route.device.is_none())
                .context("The forwarded phone connection ended or was already bound.")?;
            route.device = Some(device_id.into());
        }
        state.owners.insert(actor.lease.clone(),Owner { actor:actor.clone(),attachment:attachment.clone(),revoked:false });
        state.connections.insert(connection.into(),Arc::new(Grant { actor,privacy:Default::default(),attachment:attachment.clone(),device,active:Mutex::new(true),observations:Default::default() }));
        Ok(())
    }

    fn fence_owner(&self, lifetime: &Lifetime, actor: &Actor) -> Result<()> {
        let attachment = lifetime.attachment(&actor.epoch, &actor.lease)?;
        self.prune();
        let _attached = attachment.enter()?;
        let grants = {
            let state = self.0.lock().unwrap();
            if let Some(owner) = state.owners.get(&actor.lease) {
                if owner.actor.generation > actor.generation || (owner.actor.generation == actor.generation && owner.actor != *actor) {
                    bail!("The paired-device account generation is stale.");
                }
                if owner.actor == *actor { return Ok(()); }
            }
            state.connections.values().filter(|grant| grant.actor.lease == actor.lease).cloned().collect::<Vec<_>>()
        };
        for grant in grants { grant.revoke(); }
        self.0.lock().unwrap().owners.insert(actor.lease.clone(), Owner { actor:actor.clone(), attachment:attachment.clone(), revoked:false });
        Ok(())
    }

    pub fn grant(&self, actor: &Actor, connection: &str) -> Result<Arc<Grant>> {
        let grant = {
            let state = self.0.lock().unwrap();
            state.owner(actor)?;
            state.connections.get(connection).filter(|grant| grant.actor == *actor).cloned()
                .context("The paired-device connection expired or was revoked.")?
        };
        #[cfg(test)]
        lock_tests::after_snapshot();
        let admitted = grant.enter()?;
        let state = self.0.lock().unwrap();
        state.owner(actor)?;
        if state.connections.get(connection).is_none_or(|current| !Arc::ptr_eq(current,&grant)) {
            bail!("The paired-device connection expired or was revoked.");
        }
        drop(state);
        drop(admitted);
        Ok(grant)
    }

    pub fn permit(&self, actor: &Actor, connection: &str, session: &str, tab: &str) -> Result<WritePermit> {
        let grant = self.grant(actor,connection)?;
        grant.driver()?;
        let entry = crate::store::index::get(session)?;
        let mode = entry.tab(tab).context("The tab does not belong to this session.")?.permission_mode.clone();
        let revision = {
            let mut state = self.0.lock().unwrap();
            let key = format!("{session}/{tab}");
            if state.revisions.len() >= 256 && !state.revisions.contains_key(&key) {
                state.revisions.retain(|_, rev| Arc::strong_count(rev) > 1);
            }
            state.revisions.entry(key).or_default().clone()
        };
        let epoch = *revision.lock().unwrap();
        Ok(WritePermit { grant,revision,epoch,mode })
    }

    /// Invoke before acquiring a tab's runtime lock. A writer holds its epoch
    /// through actual input; stop/mode changes cannot acknowledge past that write.
    pub fn invalidate_tab(&self, session: &str, tab: &str) {
        let key = format!("{session}/{tab}");
        let revision = {
            let mut state = self.0.lock().unwrap();
            match state.revisions.get(&key) {
                Some(rev) if Arc::strong_count(rev) == 1 => {
                    state.revisions.remove(&key);
                    None
                }
                Some(rev) => Some(rev.clone()),
                None => None,
            }
        };
        if let Some(revision) = revision { *revision.lock().unwrap() += 1; }
    }

    pub fn close(&self, actor: &Actor, connection: &str) -> Result<()> {
        let attachment = self.owner_attachment(actor)?;
        let _attached = attachment.enter()?;
        let grant = {
            let state = self.0.lock().unwrap();
            state.owner(actor)?;
            state.connections.get(connection).cloned()
        };
        if let Some(grant) = grant {
            if grant.actor != *actor { bail!("The connection belongs to another attachment."); }
            grant.revoke();
            let mut state = self.0.lock().unwrap();
            if state.connections.get(connection).is_some_and(|current| Arc::ptr_eq(current,&grant)) { state.connections.remove(connection); }
        }
        Ok(())
    }

    pub fn revoke_device(&self, actor: &Actor, device: &str) -> Result<()> {
        let attachment = self.owner_attachment(actor)?;
        let _attached = attachment.enter()?;
        let (grants,full) = {
            let mut state = self.0.lock().unwrap();
            state.owner(actor)?;
            let full = state.revoked.len() >= 4096;
            let grants = state.connections.values().filter(|grant| grant.actor.lease == actor.lease && (full || grant.device.id == device)).cloned().collect::<Vec<_>>();
            if full { state.owners.get_mut(&actor.lease).unwrap().revoked = true; }
            else { state.revoked.insert((actor.lease.clone(),device.into())); }
            (grants,full)
        };
        for grant in grants { grant.revoke(); }
        if full { bail!("The attachment's revocation capacity was reached; its device grants were closed."); }
        Ok(())
    }

    /// Retire a device whose persisted credential was already revoked.
    /// Both the runtime and window leases can hold grants during takeover.
    pub(crate) fn retire_device(&self, device: &str) {
        let grants = {
            let mut state = self.0.lock().unwrap();
            // Older windows have no per-device proxy binding. Drain their
            // opaque output on the first retirement, including on an ACK retry
            // after a credential was already persisted as revoked.
            let retire_legacy = state.legacy_retired.insert(device.into());
            if retire_legacy {
                state.legacy_retired_order.push_back(device.into());
                while state.legacy_retired.len() > MAX_LEGACY_RETIRED {
                    if let Some(oldest) = state.legacy_retired_order.pop_front() {
                        state.legacy_retired.remove(&oldest);
                    } else {
                        break;
                    }
                }
            }
            for route in state.forwarded.values().filter(|route|
                route.device.as_deref() == Some(device) || (route.legacy && retire_legacy)) {
                route.output.send_modify(|generation| *generation = generation.wrapping_add(1));
            }
            state.connections.values()
                .filter(|grant| grant.device.id == device).cloned().collect::<Vec<_>>()
        };
        for grant in grants { grant.revoke(); }
    }

    #[cfg(unix)]
    pub(crate) fn forwarded_output(self: &Arc<Self>, id: String, legacy: bool) -> ForwardedOutput {
        let (output, authority) = tokio::sync::watch::channel(0);
        self.0.lock().unwrap().forwarded.insert(id.clone(), ForwardedPhone { legacy, device: None, output });
        ForwardedOutput { registry: self.clone(), id, authority }
    }

    pub fn clear(&self, actor: &Actor) -> Result<()> {
        let attachment = self.owner_attachment(actor)?;
        let _attached = attachment.enter()?;
        let grants = {
            let mut state = self.0.lock().unwrap();
            state.owner(actor)?;
            state.owners.get_mut(&actor.lease).unwrap().revoked = true;
            state.connections.values().filter(|grant| grant.actor.lease == actor.lease).cloned().collect::<Vec<_>>()
        };
        for grant in grants { grant.revoke(); }
        Ok(())
    }

}

pub fn actor(params: &Value) -> Result<Actor> {
    serde_json::from_value(params["actor"].clone()).context("Invalid paired-device owner identity.")
}

#[cfg(test)]
// Only Unix-only tests use it.
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) struct ApprovalPhone {
    lifetime: Arc<Lifetime>,
    actor: Actor,
}

#[cfg(test)]
// Only Unix-only tests use it.
#[cfg_attr(not(unix), allow(dead_code))]
impl ApprovalPhone {
    pub(crate) fn register(manager: &crate::session::SessionManager) -> Self {
        use serde_json::json;
        let root = crate::store::root().unwrap();
        crate::store::write_json(&root.join("devices.json"), &json!({"devices":[{
            "id":"approval-phone","label":"Phone","platform":"test","token":"fixture-hash",
            "scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":crate::store::index::now()
        }]})).unwrap();
        let lifetime = Lifetime::new(std::time::Duration::from_secs(60));
        let actor = Actor {
            epoch: lifetime.epoch().into(), lease: lifetime.hold().unwrap(), generation: 0, user_id: None,
        };
        execute(manager, &lifetime, "register", json!({
            "actor": actor, "connection": "approval-connection", "deviceId": "approval-phone",
        })).unwrap();
        Self { lifetime, actor }
    }

    pub(crate) fn answer(&self, manager: &crate::session::SessionManager, session: &str, tab: &str,
        request: &str, option: &str) {
        execute(manager, &self.lifetime, "permission", serde_json::json!({
            "actor": self.actor, "connection": "approval-connection", "sessionId": session, "tabId": tab,
            "requestId": request, "optionId": option,
        })).unwrap();
    }

    pub(crate) fn answer_question(&self, manager: &crate::session::SessionManager, session: &str, tab: &str, request: &str) {
        execute(manager, &self.lifetime, "questions", serde_json::json!({
            "actor": self.actor, "connection": "approval-connection", "sessionId": session, "tabId": tab,
            "requestId": request, "answers": {"Which branch?": "main"},
        })).unwrap();
    }

    /// The phone's `bots` operation (PRO-479), with `params` beside its operation.
    pub(crate) fn bots(&self, manager: &crate::session::SessionManager, mut params: Value) -> Result<Value> {
        params["actor"] = serde_json::to_value(&self.actor)?;
        params["connection"] = serde_json::json!("approval-connection");
        execute(manager, &self.lifetime, "bots", params)
    }

    pub(crate) fn send(&self, manager: &crate::session::SessionManager, session: &str, tab: &str, text: &str) {
        execute(manager, &self.lifetime, "send", serde_json::json!({
            "actor": self.actor, "connection": "approval-connection", "sessionId": session, "tabId": tab,
            "text": text, "prompt": text,
        })).unwrap();
    }

    pub(crate) fn permit(&self, manager: &crate::session::SessionManager, session: &str, tab: &str) -> WritePermit {
        manager.mobile.permit(&self.actor, "approval-connection", session, tab).unwrap()
    }

    pub(crate) fn revoke(&self, manager: &crate::session::SessionManager) {
        crate::phone::registry::DeviceRegistry.revoke("approval-phone").unwrap();
        manager.mobile.retire_device("approval-phone");
    }
}


/// The phone features this runtime's owner operations serve, each at the
/// level it is served (#730). The desktop names a feature to a phone only
/// when the runtime it is attached to names it: the phone methods behind it
/// come down to operations of [`execute`], and a runtime that does not know
/// an operation refuses it. A level only grows, and a runtime that names one
/// serves every lower level too. Change this with `execute`.
///
/// - `sendIds`: `send` takes a `clientMessageId` and answers a repeat once (#675).
/// - `sessionControls`: `tab`, `models`, `prepareContinuation`, `stop`,
///   `interrupt`, `resendUnsent`, `setModel`, `setEffort`, `setMode` and `continue`.
/// - `sessionCreate`: `create`. `macSettings`: `settings` and `setSettings`.
/// - `terminal`: `openTerminal`, and observations whose output says the pane's size.
/// - `closeTab`: `closeTab`, closing a tab as the desktop's tab strip does.
/// - `questions`: `questions`, answering an agent's question as the desktop's card does (#979).
/// - `sessionAccounts`: `create` takes an `account` and starts the session on it (#980).
/// - `layeredConfiguration`: 1 resolves repository and managed settings; 2 also
///   resolves setup and archive scripts and the archive timeout from them.
/// - `bots`: `bots`, the reads and the owner's acts a phone makes on the bots
///   (`bots::phone`, PRO-479). The desktop names it only while Bots is on.
/// - `messageQueue`: the held desktop follow-ups and waiting paired-device sends for a tab.
/// - `pin`: `pin` and `cloudPin`, pinning a session or a cloud project as the
///   sidebar does (#1403).
pub fn features() -> Value {
    serde_json::json!({ "sendIds": 1, "sessionControls": 1, "sessionCreate": 1, "macSettings": 1, "terminal": 1, "closeTab": 1, "layeredConfiguration": 2, "questions": 1, "sessionAccounts": 1, "bots": 1, "pin": 1, "messageQueue": 1 })
}

/// What a runtime too old to name its features serves, by its version
/// (#730). TerminalX 0.2.22 brought every feature [`features`] names at level
/// 1; the releases before it serve none of them. A runtime that will not say
/// its version is taken to serve none.
pub fn released_features(version: Option<&semver::Version>) -> Value {
    match version {
        Some(version) if *version >= semver::Version::new(0, 2, 22) =>
            serde_json::json!({ "sendIds": 1, "sessionControls": 1, "sessionCreate": 1, "macSettings": 1, "terminal": 1 }),
        _ => serde_json::json!({}),
    }
}

/// How every runtime, this one and those before it, refuses an operation it
/// does not know. A desktop attached to an older runtime meets it (#730).
pub const UNSUPPORTED: &str = "Unsupported paired-device owner operation.";

/// Fixed native owner operations. A guest-facing router never forwards arbitrary
/// commands here; every connection is admitted from its persisted device record.
pub fn execute(manager: &crate::session::SessionManager, lifetime: &Lifetime, method: &str, params: Value) -> Result<Value> {
    let actor = actor(&params)?;
    let string = |key: &str| -> Result<&str> { params[key].as_str().with_context(|| format!("{key} must be a string")) };
    match method {
        "drain" => {
            // A native adapter may request a delivery pass. No device input is
            // supplied here, and every queued permit is rechecked by its writer.
            manager.mobile.check_owner(&actor)?;
            manager.mobile.drain(manager);
            return Ok(serde_json::json!({"pending":manager.mobile.has_pending()}));
        }
        "register" => {
            manager.mobile.register_connection(lifetime, actor, string("connection")?, string("deviceId")?, params["forwardedId"].as_str())?;
            return Ok(Value::Null);
        }
        "clear" => { manager.mobile.fence_owner(lifetime, &actor)?; manager.mobile.clear(&actor)?; return Ok(Value::Null); }
        "revoke" => {
            let device = string("deviceId")?;
            manager.mobile.fence_owner(lifetime, &actor)?;
            manager.mobile.revoke_device(&actor, device)?;
            if params["persisted"] == true {
                anyhow::ensure!(!crate::phone::registry::DeviceRegistry.list()?.iter().any(|entry| entry.id == device),
                    "The paired-device credential is still active.");
                manager.mobile.retire_device(device);
            }
            return Ok(Value::Null);
        }
        "close" => { manager.mobile.close(&actor, string("connection")?)?; return Ok(Value::Null); }
        _ => {}
    }
    let grant = manager.mobile.grant(&actor, string("connection")?)?;
    // This independent lease survives controls releasing their device locks
    // before taking admission/runtime locks. Queued writers inherit its ticket.
    let _privacy = grant.privacy.scope()?;
    #[cfg(test)]
    after_control_admission();
    if method == "rowStatuses" {
        drop(grant.enter()?);
        let sessions: Vec<_> = crate::store::index::load()?.into_iter().filter(|s| !s.archived).collect();
        // Archived sessions never carry a branch, so the live ones are every session the choice needs.
        let rows = serde_json::to_value(manager.row_statuses_among(&sessions, &sessions))?;
        drop(grant.enter()?);
        return Ok(rows);
    }
    if method == "release" {
        manager.mobile.release_driver(&actor,string("connection")?,string("sessionId")?,string("tabId")?)?;
        manager.mobile.publish_drivers(manager);
        return Ok(serde_json::json!({"released":true}));
    }
    if method == "input" {
        let session = string("sessionId")?;
        let tab = string("tabId")?;
        let text = string("text")?;
        if text.is_empty() || text.len() > 64 * 1024 { bail!("Terminal input must contain 1 to 65536 bytes."); }
        let permit = manager.mobile.permit(&actor,string("connection")?,session,tab)?;
        let pane = manager.pane_of(session,tab).context("The terminal is unavailable.")?.pane_id;
        let pid = manager.terminals().pid(&pane).context("The terminal is not running.")?;
        let driver = manager.mobile.claim_driver(string("connection")?,&permit,session,tab,&pane,pid)?;
        let result = (|| {
            let _sharing = manager.sharing.lock().unwrap();
            let _admitted = permit.enter()?;
            let active = driver.active.lock().unwrap();
            if !*active { bail!("The mobile driver lease was released."); }
            permit.check_mode(session,tab)?;
            if manager.pane_of(session,tab).is_none_or(|current| current.pane_id != pane) { bail!("The terminal instance changed."); }
            manager.with_raw_terminal_input(&pane, || manager.terminals().write_for_process(&pane,pid,text.as_bytes()))
        })();
        if result.is_err() { *driver.active.lock().unwrap() = false; }
        manager.mobile.publish_drivers(manager);
        result?;
        return Ok(serde_json::json!({"accepted":true,"bytesWritten":text.len()}));
    }
    if method == "openTerminal" {
        // What the desktop's terminal toggle does: a native Codex tab moves
        // to Codex's own terminal (refused mid-turn), then the tab's agent is
        // started if it is not running. The permit is checked, then let go:
        // both steps take admission, which goes before a permit (#702).
        // Neither writes input, and both are idempotent.
        let session = string("sessionId")?;
        let tab = string("tabId")?;
        let permit = manager.mobile.permit(&actor, string("connection")?, session, tab)?;
        drop(permit.enter()?);
        anyhow::ensure!(manager.codex_stdio_to_terminal(session, tab)?, "Wait for Codex to finish this turn, or interrupt it, before opening its terminal.");
        manager.ensure_started(session, tab)?;
        return Ok(serde_json::json!({"opened":true}));
    }
    if method == "send" {
        let session = string("sessionId")?;
        let tab = string("tabId")?;
        let permit = manager.mobile.permit(&actor, string("connection")?, session, tab)?;
        let message = match params.get("clientMessageId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() && id.len() <= 128 => Some(id.clone()),
            Some(_) => bail!("Invalid mobile message id."),
        };
        let images = serde_json::from_value(params.get("images").cloned().unwrap_or_else(|| serde_json::json!([])))?;
        return phone_send(manager, &actor, &grant, (session, tab), permit, string("text")?.to_string(), string("prompt")?, images, message);
    }
    if let Some(result) = controls(manager, &actor, &grant, method, &params) {
        return result;
    }
    if matches!(method, "permission" | "questions") {
        let (session, tab) = (string("sessionId")?, string("tabId")?);
        let permit = manager.mobile.permit(&actor, string("connection")?, session, tab)?;
        let _admitted = permit.enter()?;
        if method == "questions" {
            let answers = serde_json::from_value(params["answers"].clone()).context("answers must map each question to its answer")?;
            manager.answer_questions_with_mobile(session, tab, string("requestId")?, answers, Some(&permit))?;
        } else {
            manager.respond_permission_from_phone(session, tab, string("requestId")?, string("optionId")?, &permit)?;
        }
        return Ok(serde_json::json!({"status":"answered"}));
    }
    let _admitted = grant.enter()?;
    match method {
        "check" => Ok(Value::Null),
        // What the desktop starts from its new-session view, and the settings
        // a phone may change on this Mac. The grant stays held while they act,
        // so a phone revoked meanwhile neither starts a session nor changes one.
        "create" => { grant.driver()?; create_session(manager, &params) }
        "configuration" => {
            let project = params["projectId"].as_str().map(crate::store::projects::by_public_id).transpose()?;
            let resolved = crate::store::configuration::view(project.as_ref().map(|project| project.path.as_str()))?;
            Ok(serde_json::to_value(resolved)?)
        }
        "settings" => Ok(phone_settings(&crate::store::settings::load())),
        // The bots (PRO-479): reads, and the owner's acts through the window's own
        // operations. Only a phone that may drive sessions acts.
        "bots" => {
            let operation = string("operation")?;
            if !crate::bots::phone::OPERATIONS.contains(&operation) { bail!(UNSUPPORTED); }
            if crate::bots::phone::acts(operation) { grant.driver()?; }
            crate::bots::phone::call(manager, operation, &params)
        }
        // Pinning as the sidebar does (#1403): the windows, and every other
        // phone, follow at once. Only a phone that may drive sessions pins.
        "pin" => {
            grant.driver()?;
            let pinned = params["pinned"].as_bool().context("pinned must be true or false")?;
            let session = string("sessionId")?;
            if !crate::store::index::load()?.iter().any(|entry| entry.id == session) {
                bail!("{}", crate::platform_profile::localize("This session is no longer on this Mac."));
            }
            let patch = crate::session_ops::SessionPatch { pinned: Some(pinned), ..Default::default() };
            let updated = crate::session_ops::update_session_meta(session, &patch).map_err(anyhow::Error::msg)?;
            manager.sink().emit("session_updated", &updated);
            Ok(serde_json::json!({"sessionId": updated.id, "pinned": updated.pinned}))
        }
        "cloudPin" => {
            grant.driver()?;
            let pinned = params["pinned"].as_bool().context("pinned must be true or false")?;
            let pins = crate::store::cloud_pins::set(string("orgId")?, string("identity")?, pinned)?;
            manager.sink().emit(crate::store::cloud_pins::CHANGED, &pins);
            Ok(serde_json::json!({"orgs": pins.orgs}))
        }
        "setSettings" => {
            grant.driver()?;
            let native_codex = params["nativeCodex"].as_bool().context("nativeCodex must be true or false")?;
            let mut settings = crate::store::settings::load();
            settings.experimental.native_codex = native_codex;
            crate::store::settings::save(&settings)?;
            manager.sink().emit("experimental_settings_changed", &settings.experimental.clone().supported_only());
            Ok(phone_settings(&settings))
        }
        "observe" => {
            if string("attachMode")? != "observe" || params["client"]["type"] != "mobile" || !params["capabilities"].is_object() {
                bail!("Terminal observation capabilities are invalid.");
            }
            grant.observations.subscribe(manager,string("sessionId")?,string("tabId")?)
        }
        "unobserve" => Ok(serde_json::json!({"removed":grant.observations.unsubscribe(string("subscriptionId")?)})),
        "output" => grant.observations.poll(),
        "reconcile" | "terminalRead" => {
            let session = string("sessionId")?;
            let tab = string("tabId")?;
            let entry = crate::store::index::get(session)?;
            if entry.tab(tab).is_none() { bail!("The tab does not belong to this session."); }
            match method {
                "reconcile" => {
                    manager.load_events(session, tab)?;
                    Ok(Value::Null)
                }
                _ => {
                    let pane = manager.pane_of(session, tab).map(|pane|pane.pane_id)
                        .unwrap_or_else(||entry.tab(tab).expect("validated tab").pane_id());
                    let bytes = manager.terminals().read_output(&pane).context("Terminal output is unavailable.")?;
                    Ok(serde_json::json!({"text":String::from_utf8_lossy(&bytes)}))
                }
            }
        }
        _ => bail!(UNSUPPORTED),
    }
}


/// The most a phone's prompt may carry, attachments included.
const MAX_PROMPT_BYTES: usize = 8 * 1024 * 1024;

/// A phone's prompt as the agent gets it: who it is from, then what was typed.
fn attributed(actor: &Actor, grant: &Grant, prompt: &str) -> Result<String> {
    let mirror: Option<AccountMirror> = crate::store::read_json(&crate::store::root()?.join("account.json"))?;
    let (user, name) = match mirror {
        Some(mirror) if actor.user_id.as_deref() == Some(&mirror.user_id) =>
            (mirror.user_id, if mirror.display_name.trim().is_empty() { mirror.email } else { mirror.display_name }),
        None if actor.user_id.is_none() => (grant.device.id.clone(), if grant.device.label.trim().is_empty() { "Paired mobile device".into() } else { grant.device.label.clone() }),
        _ => bail!("The mobile host identity changed."),
    };
    let envelope = serde_json::json!({"userId":user,"displayName":name,"authority":"host"});
    Ok(format!("[TerminalX Effective User v1] {envelope}\n{prompt}"))
}

/// A phone's prompt to a tab. It goes through the queue, so a busy tab takes
/// it after its turn.
#[allow(clippy::too_many_arguments)]
fn phone_send(manager: &crate::session::SessionManager, actor: &Actor, grant: &Grant, (session, tab): (&str, &str), permit: WritePermit,
    display: String, prompt: &str, images: Vec<crate::session::ImageInput>, message: Option<String>) -> Result<Value> {
    let pending = Pending { queue_id: None, session:session.into(), tab:tab.into(), agent:attributed(actor, grant, prompt)?, display, images, permit, message };
    Ok(match manager.mobile.send(manager,pending)? {
        Sent::Outcome(outcome) => serde_json::to_value(outcome)?,
        // Shaped as an outcome: `queued` reads as it always has.
        Sent::Repeat(repeat) => serde_json::json!({"queued":repeat != Repeat::Delivered,"events":[],"repeat":repeat}),
    })
}

/// The session controls a phone offers as the desktop does (`sessionControls`
/// in the phone protocol). Each is the desktop's own operation, after a
/// phone's device checks: a live grant for all of them, and a driver for any
/// change. Nothing of the device is held across the operation: Stop waits for
/// the agent's exit, and a mode, a tab or a send takes sharing and admission,
/// which come before a device's grant in the lock order. `None` for any other
/// method.
fn controls(manager: &crate::session::SessionManager, actor: &Actor, grant: &Grant, method: &str, params: &Value) -> Option<Result<Value>> {
    const CHANGES: &[&str] = &["stop", "interrupt", "setModel", "setEffort", "setMode", "resendUnsent", "continue", "closeTab"];
    const READS: &[&str] = &["tab", "models", "prepareContinuation", "markRead", "messageQueue"];
    if !CHANGES.contains(&method) && !READS.contains(&method) { return None; }
    Some((|| {
        let string = |key: &str| -> Result<&str> { params[key].as_str().with_context(|| format!("{key} must be a string")) };
        if CHANGES.contains(&method) { grant.driver()?; }
        drop(grant.enter()?);
        if method == "models" {
            return Ok(serde_json::to_value(crate::models::list(&manager.codex_models(), params["refresh"].as_bool().unwrap_or(false)))?);
        }
        let (session, tab) = (string("sessionId")?, string("tabId")?);
        let entry = crate::store::index::get(session)?;
        let current = entry.tab(tab).context("The tab does not belong to this session.")?;
        Ok(match method {
            // `transport`: a native Codex tab (#644) has no terminal until it moves there, and the phone says so.
            "tab" => serde_json::json!({
                "harness": current.harness, "model": current.model, "effort": current.effort, "permissionMode": current.permission_mode,
                "requestedModel": current.requested_model, "requestedEffort": current.requested_effort,
                "requestedPermissionMode": current.requested_permission_mode, "status": manager.status_of(session, tab),
                "transport": current.transport,
            }),
            "messageQueue" => {
                let (seq, held) = manager.held_queue_snapshot(session, tab)?;
                serde_json::json!({"seq": seq, "held": held, "phone": manager.mobile.waiting(session, tab)})
            }
            "markRead" => { manager.mark_read(session, tab)?; Value::Null }
            "stop" => { manager.stop(session, tab)?; Value::Null }
            // Closing a tab as the desktop's tab strip does: its agent stops, its history stays.
            "closeTab" => { manager.close_tab(session, tab)?; Value::Null }
            "interrupt" => serde_json::json!({ "interrupted": manager.interrupt(session, tab)? }),
            "setModel" => { manager.set_model(session, tab, string("model")?)?; Value::Null }
            "setEffort" => { manager.set_effort(session, tab, params["effort"].as_str())?; Value::Null }
            "setMode" => { manager.set_permission_mode(session, tab, string("mode")?)?; Value::Null }
            "resendUnsent" => {
                let (text, images) = manager.unsent_prompt(session, tab)?;
                let permit = manager.mobile.permit(actor, string("connection")?, session, tab)?;
                phone_send(manager, actor, grant, (session, tab), permit, text.clone(), &text, images, None)?
            }
            "prepareContinuation" => serde_json::to_value(crate::continuation::prepare(session, tab, manager.tracked_transcript(session, tab), false)?)?,
            // "Continue in new session": a new tab in this session with the
            // chosen agent and settings, handed the prompt the phone built from
            // `prepareContinuation`. It goes as any phone message (the sender
            // named, the size held to a phone's, the permit checked again at
            // the write) and is confirmed with a receipt as the desktop's is.
            // The new tab's permit is taken once the tab has started: nothing
            // of this phone is held across its start.
            _ => {
                let prompt = string("prompt")?;
                anyhow::ensure!(prompt.len() <= MAX_PROMPT_BYTES, "The mobile prompt is too large.");
                let agent = attributed(actor, grant, prompt)?;
                let settings: crate::session_ops::NewTab = serde_json::from_value(params["tab"].clone()).context("Invalid new tab settings.")?;
                let started = manager.add_tab(session, &settings)?;
                let delivered = manager.ensure_started(session, &started.id)
                    .and_then(|()| manager.mobile.permit(actor, string("connection")?, session, &started.id))
                    .and_then(|permit| manager.send_mobile_confirmed(session, &started.id, agent, prompt.to_owned(), permit));
                match delivered {
                    Ok(outcome) => serde_json::json!({ "tab": started, "delivered": true, "inInput": outcome.in_input }),
                    // The tab is there either way: the phone opens it to check.
                    Err(error) => serde_json::json!({ "tab": started, "delivered": false, "error": format!("{error:#}") }),
                }
            }
        })
    })())
}

/// The settings of this Mac a phone shows and may change. Paths, credentials
/// and what only this Mac's screen and hardware use stay on the desktop.
fn phone_settings(settings: &crate::store::settings::Settings) -> Value {
    serde_json::json!({"nativeCodex": settings.experimental.native_codex})
}

/// A session a paired phone starts: a project's (in a new worktree or on its
/// checkout) or a quick chat, with the agent, model, effort and mode the
/// phone chose. Made as the desktop's new-session view makes one, Settings →
/// Experimental → Native Codex included; its first message goes through the
/// phone's send, which checks the phone again as it writes.
fn create_session(manager: &crate::session::SessionManager, params: &Value) -> Result<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Create {
        #[serde(default)]
        quick: bool,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        use_worktree: bool,
        agent: String,
        #[serde(default)]
        model: String,
        #[serde(default)]
        effort: Option<String>,
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        prompt: String,
        /// The agent account the phone chose (#980); none starts on the agent's default, as before accounts.
        #[serde(default)]
        account: Option<String>,
    }
    use crate::session_ops::{NewQuickChat, NewSession, NewTab};
    let p: Create = serde_json::from_value(params.clone()).context("Invalid new session request.")?;
    let agent = crate::harness::offered().into_iter().find(|harness| harness.id == p.agent)
        .with_context(|| crate::platform_profile::localize(&format!("{} is not an agent this Mac offers.", p.agent)))?;
    if !agent.available { bail!("{}", crate::platform_profile::localize(&format!("{} is not installed on this Mac.", agent.name))); }
    let mode = crate::store::index::requested_mode(p.mode);
    if let Some(mode) = mode.as_deref() {
        if !matches!(mode, "plan" | "manual" | "auto" | "acceptEdits" | "bypassPermissions") { bail!("Unknown permission mode {mode}."); }
    }
    let mut tab = NewTab { harness: agent.id, transport: Default::default(), model: p.model, effort: p.effort.filter(|effort| !effort.trim().is_empty()), permission_mode: mode };
    crate::session_ops::prefer_native_codex(&mut tab, false);
    // The title a session started from the window gets: the prompt's first line.
    let title = p.title.filter(|title| !title.trim().is_empty())
        .or_else(|| p.prompt.trim().lines().next().map(|line| line.chars().take(60).collect()));
    let account = p.account.as_deref().filter(|id| !id.trim().is_empty());
    let entry = match (p.quick, p.project_id) {
        (true, None) => crate::session_ops::create_quick_chat_blocking_on(&**manager.sink(), NewQuickChat { parent: None, section_id: None, title, cwd: None, tab: Some(tab) }, account)
            .map_err(|error| anyhow::anyhow!(error))?,
        (false, Some(id)) => {
            let project = crate::store::projects::by_public_id(&id)?;
            if p.use_worktree && project.kind != crate::store::projects::ProjectKind::Git {
                bail!("{} is not a Git repository, so it has no worktrees. Start the session on its folder.", project.name);
            }
            let named = crate::names::from_prompt(&p.prompt);
            let req = NewSession {
                parent: None,
                section_id: None,
                project_path: project.path, title, use_worktree: p.use_worktree, on_main: !p.use_worktree,
                base_ref: None, worktree_name: (p.use_worktree && !named.is_empty()).then_some(named),
                checkout_branch: None, issue: None, automation: None, cwd: None, tab: Some(tab),
                checkout_pr: None,
                orchestrate: false,
            };
            crate::session_ops::validate_session_target(&req).map_err(|error| anyhow::anyhow!(error))?;
            crate::session_ops::create_session_blocking_on(&**manager.sink(), req, account).map_err(|error| anyhow::anyhow!(error))?
        }
        _ => bail!("Choose a project or a quick chat for the new session."),
    };
    let tab = entry.tabs.first().context("The new session has no tab.")?;
    Ok(serde_json::json!({"sessionId": entry.id, "tabId": tab.id, "title": entry.title,
        "native": tab.transport == crate::store::index::AgentTransport::ExperimentalCodexStdio}))
}

#[derive(Debug)]
pub struct Busy;
impl std::fmt::Display for Busy {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { out.write_str("The agent is busy; the mobile prompt must wait.") }
}
impl std::error::Error for Busy {}

#[cfg(test)]
mod queue_tests {
    use super::*;

    #[test]
    fn popped_delivery_keeps_its_queue_budget_until_the_writer_returns() {
        let queue = Mutex::new(Queue { in_flight:64,in_flight_bytes:16*1024*1024,..Queue::default() });
        let delivery = InFlight { queue:&queue,bytes:8*1024*1024,key:None };
        assert!(!queue.lock().unwrap().accepts(1));
        drop(delivery);
        assert!(queue.lock().unwrap().accepts(8*1024*1024));
        assert!(!queue.lock().unwrap().accepts(8*1024*1024+1));
        assert_eq!(queue.lock().unwrap().in_flight,63);
    }

    #[test]
    fn a_delivered_phone_message_is_remembered_for_a_day_at_most_a_thousand() {
        let key = |id: &str| MessageKey { session:"session".into(),tab:"tab".into(),id:id.into() };
        let mut queue = Queue::default();
        let now = std::time::Instant::now();
        queue.record_delivered(key("draft-1"),now);
        assert!(matches!(queue.earlier(&key("draft-1"),now),Some(Earlier::Delivered)));
        // Another tab's message under the same id is another message.
        assert!(queue.earlier(&MessageKey { tab:"other".into(),..key("draft-1") },now).is_none());
        assert!(queue.earlier(&key("draft-1"),now + DELIVERED_KEEP).is_none());

        for index in 0..=DELIVERED_COUNT { queue.record_delivered(key(&format!("id-{index}")),now); }
        assert_eq!(queue.delivered.len(),DELIVERED_COUNT);
        assert!(queue.earlier(&key("id-0"),now).is_none());
        assert!(matches!(queue.earlier(&key(&format!("id-{DELIVERED_COUNT}")),now),Some(Earlier::Delivered)));

        // `drain` marks a message as it takes it from the queue.
        queue.delivering.insert(key("draft-2"));
        assert!(matches!(queue.earlier(&key("draft-2"),now),Some(Earlier::Delivering)));
        // Its delivery over, whichever way it went, it is no longer being delivered.
        queue.in_flight = 1;
        let shared = Mutex::new(queue);
        drop(InFlight { queue:&shared,bytes:0,key:Some(key("draft-2")) });
        assert!(shared.lock().unwrap().earlier(&key("draft-2"),now).is_none());
    }

    #[test]
    fn a_repeat_reports_what_it_found_as_a_send_outcome() {
        let outcome = |repeat: Repeat| serde_json::json!({"queued":repeat != Repeat::Delivered,"events":[],"repeat":repeat});
        assert_eq!(outcome(Repeat::Requeued),serde_json::json!({"queued":true,"events":[],"repeat":"requeued"}));
        assert_eq!(outcome(Repeat::Delivered)["repeat"],"delivered");
        assert_eq!(outcome(Repeat::Delivering)["repeat"],"delivering");
        // A desktop that predates `repeat` reads it as the outcome it always got.
        let old: crate::session::SendOutcome = serde_json::from_value(outcome(Repeat::Requeued)).unwrap();
        assert!(old.queued);
    }
}

/// A phone message sent again after its reply was lost (#675), against real
/// grants and real connection closes. Runs in a child process, as the other
/// owner fixtures do, and never delivers: no provider is launched.
#[cfg(test)]
mod repeat_tests {
    use super::*;
    use crate::{harness::host::Host, pty, session::SessionManager, sink, store};
    use serde_json::json;
    use std::time::{Duration, Instant};

    const CHILD: &str = "TERMINALX_TEST_MOBILE_REPEAT_CHILD";

    #[test]
    fn a_message_sent_again_finds_its_first_copy_instead_of_queueing_another() {
        let dir = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "local_runtime::mobile::repeat_tests::repeat_child", "--nocapture"])
            .env(CHILD, "1").env("TERMINALX_HOME", dir.path().join("store"))
            .env("CLAUDE_CONFIG_DIR", dir.path().join("claude"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .spawn().unwrap();
        let until = Instant::now() + Duration::from_secs(30);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if Instant::now() >= until {
                child.kill().unwrap(); child.wait().unwrap();
                panic!("mobile repeat fixture exceeded its deadline");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let log = std::fs::read_to_string(dir.path().join("child.log")).unwrap();
        assert!(status.success(), "{log}");
        assert!(log.contains("1 passed"), "the fixture did not run: {log}");
    }

    #[test]
    fn repeat_child() {
        if std::env::var(CHILD).is_err() { return; }
        let _home = store::temp_home();
        let root = store::root().unwrap();
        let entry: store::index::SessionEntry = serde_json::from_value(json!({
            "id":"repeat","projectPath":root,"cwd":root,"title":"fixture",
            "created":store::index::now(),"modified":store::index::now(),
            "tabs":[{"id":"tab","harness":"claude","permissionMode":"manual","created":store::index::now()}]
        })).unwrap();
        store::index::save(&[entry]).unwrap();
        store::write_json(&root.join("devices.json"), &json!({"devices":[{
            "id":"driver","label":"Fixture","platform":"test","token":"fixture-hash",
            "scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":store::index::now()
        }]})).unwrap();
        let manager = SessionManager::new(Arc::new(sink::BroadcastSink::new(256)),Arc::new(sink::NoObserver),
            Arc::new(Host::new()),Arc::new(pty::Terminals::new()),Arc::new(Default::default()),
            Arc::new(Default::default()),crate::hooks::prepare_control().unwrap());
        let lifetime = Lifetime::new(Duration::from_secs(60));
        let lease = lifetime.command("runtime.attach",json!({"protocol":1})).unwrap();
        let actor: Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
        for connection in ["earlier", "dropped", "replacement"] {
            manager.mobile.register(&lifetime,actor.clone(),connection,"driver").unwrap();
        }
        let registry = &manager.mobile;
        let pending = |connection: &str, id: Option<&str>| Pending {
            queue_id: None, session:"repeat".into(),tab:"tab".into(),agent:"Ship it".into(),display:"Ship it".into(),images:Vec::new(),
            permit:registry.permit(&actor,connection,"repeat","tab").unwrap(),message:id.map(str::to_owned),
        };
        let queued = || registry.1.lock().unwrap().items.iter()
            .map(|item| (item.message.clone().unwrap_or_default(),item.permit.valid())).collect::<Vec<_>>();
        let repeat = |pending: Pending| registry.repeat(pending).unwrap().ok();

        // A copy queued under a connection that then closed is skipped by
        // `drain`, and nothing records it: sent again, it goes as new.
        registry.enqueue(pending("earlier",Some("draft-0"))).unwrap();
        registry.close(&actor,"earlier").unwrap();
        registry.drain(&manager);
        assert!(queued().is_empty());
        assert!(registry.waiting("repeat", "tab").is_empty());
        assert_eq!(repeat(pending("replacement",Some("draft-0"))),None);

        // The agent's turn is open: the first copy waits in line, under the
        // connection that then drops before the phone hears it was queued.
        registry.enqueue(pending("dropped",Some("draft-1"))).unwrap();
        registry.enqueue(pending("dropped",Some("draft-2"))).unwrap();
        let ids = || registry.waiting("repeat", "tab").iter().map(|item| item.id).collect::<Vec<_>>();
        let waiting = ids();
        let snapshot = execute(&manager, &lifetime, "messageQueue", json!({
            "actor": actor, "connection": "replacement", "sessionId": "repeat", "tabId": "tab"
        })).unwrap();
        assert_eq!(snapshot["phone"], json!([
            {"id": waiting[0], "text": "Ship it"}, {"id": waiting[1], "text": "Ship it"}
        ]));
        assert!(registry.waiting("other", "tab").is_empty());
        assert!(registry.waiting("repeat", "other").is_empty());
        registry.close(&actor,"dropped").unwrap();
        assert_eq!(queued(),vec![("draft-1".into(),false),("draft-2".into(),false)]);
        // Sent again over the connection that replaced it: that same copy,
        // now under a live permit and in the same place in line, not a second.
        assert_eq!(repeat(pending("replacement",Some("draft-1"))),Some(Repeat::Requeued));
        assert_eq!(queued(),vec![("draft-1".into(),true),("draft-2".into(),false)]);
        assert_eq!(repeat(pending("replacement",Some("draft-1"))),Some(Repeat::Requeued));
        assert_eq!(queued().len(),2);
        assert_eq!(ids(), waiting);

        // Without an id, or with one never sent, a message is another message.
        assert_eq!(repeat(pending("replacement",None)),None);
        assert_eq!(repeat(pending("replacement",Some("draft-3"))),None);

        // Delivered, or being delivered: nothing is queued or sent.
        registry.1.lock().unwrap().record_delivered(MessageKey { session:"repeat".into(),tab:"tab".into(),id:"draft-4".into() },Instant::now());
        assert_eq!(repeat(pending("replacement",Some("draft-4"))),Some(Repeat::Delivered));
        registry.1.lock().unwrap().delivering.insert(MessageKey { session:"repeat".into(),tab:"tab".into(),id:"draft-5".into() });
        assert_eq!(repeat(pending("replacement",Some("draft-5"))),Some(Repeat::Delivering));
        assert_eq!(queued().len(),2);

        // A repeat whose own connection is gone cannot revive the copy.
        let stale = pending("replacement",Some("draft-1"));
        registry.close(&actor,"replacement").unwrap();
        assert!(registry.repeat(stale).is_err());

        registry.1.lock().unwrap().items.clear();
        lifetime.command("runtime.detach",lease).unwrap();
        assert!(manager.terminals().panes().is_empty(),"a repeat must not launch a provider");
    }
}

/// Opening a tab's terminal from the phone, as the desktop's toggle does,
/// against real grants: a read-only phone is refused, and a driver's moves a
/// native Codex tab to Codex's terminal and starts it there. A stand-in Codex
/// on the lookup path is what launches; runs in a child process.
// A stand-in Codex written as a POSIX shell script.
#[cfg(all(test, unix))]
mod open_terminal_tests {
    use super::*;
    use crate::{harness::host::Host, pty, session::SessionManager, sink, store};
    use serde_json::json;
    use std::time::{Duration, Instant};

    const CHILD: &str = "TERMINALX_TEST_MOBILE_OPEN_TERMINAL_CHILD";
    /// Serves no app server: asked to, it exits at once, so preparing its
    /// home finds the hooks untrusted straight away instead of waiting out
    /// the app server's timeout, and the tab still starts.
    const STAND_IN: &str = "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then printf '  --no-daemon  Run without the shared daemon\\n'; exit 0; fi\nif [ \"$1\" = \"app-server\" ]; then exit 1; fi\nprintf 'stand-in codex %s\\n' \"$*\"\nexec sleep 30\n";

    #[test]
    fn a_driving_phone_opens_a_native_codex_tab_in_codexs_terminal() {
        let dir = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "local_runtime::mobile::open_terminal_tests::open_terminal_child", "--nocapture"])
            .env(CHILD, "1").env("TERMINALX_HOME", dir.path().join("store")).env("CODEX_HOME", dir.path().join("codex"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .spawn().unwrap();
        let until = Instant::now() + Duration::from_secs(60);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if Instant::now() >= until {
                child.kill().unwrap(); child.wait().unwrap();
                panic!("mobile open-terminal fixture exceeded its deadline");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let log = std::fs::read_to_string(dir.path().join("child.log")).unwrap();
        assert!(status.success(), "{log}");
        assert!(log.contains("1 passed"), "the fixture did not run: {log}");
    }

    #[cfg(unix)]
    #[test]
    fn open_terminal_child() {
        use std::os::unix::fs::PermissionsExt;
        if std::env::var(CHILD).is_err() { return; }
        let _home = store::temp_home();
        let root = store::root().unwrap();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("codex"), STAND_IN).unwrap();
        std::fs::set_permissions(bin.join("codex"), std::fs::Permissions::from_mode(0o755)).unwrap();
        // macOS checks a new executable the first time it runs, and while the
        // launch tests run their large copies in parallel that check can take
        // longer than the 5 s `--help` probe allows. Run it once here, untimed.
        let warmed = std::process::Command::new(bin.join("codex")).arg("--help").output().unwrap();
        assert!(warmed.status.success(), "the stand-in answers --help");
        assert!(crate::binpath::set_priority_dir(&bin));
        let entry: store::index::SessionEntry = serde_json::from_value(json!({
            "id":"open","projectPath":root,"cwd":root,"title":"fixture",
            "created":store::index::now(),"modified":store::index::now(),
            "tabs":[{"id":"native","harness":"codex","transport":"experimentalCodexStdio","permissionMode":"auto","created":store::index::now()}]
        })).unwrap();
        store::index::save(&[entry]).unwrap();
        let device = |id: &str, scope: &str| json!({"id":id,"label":"Fixture","platform":"test","token":format!("{id}-hash"),
            "scope":scope,"provenance":"explicit","bindingGeneration":0,"createdAt":store::index::now()});
        store::write_json(&root.join("devices.json"), &json!({"devices":[device("driver","driver"),device("viewer","viewer")]})).unwrap();
        let manager = SessionManager::new(Arc::new(sink::BroadcastSink::new(256)),Arc::new(sink::NoObserver),
            Arc::new(Host::new()),Arc::new(pty::Terminals::new()),Arc::new(Default::default()),
            Arc::new(Default::default()),crate::hooks::prepare_control().unwrap());
        let lifetime = Lifetime::new(Duration::from_secs(60));
        let lease = lifetime.command("runtime.attach",json!({"protocol":1})).unwrap();
        // The window renews its attachment as the runtime asks, and the
        // phone's grants last only while it does: without this, a slow run
        // outlives the lease and the phone is refused partway through.
        let (stop_heartbeat, heartbeat_stopped) = std::sync::mpsc::channel::<()>();
        let heartbeat = {
            let (lifetime, lease) = (lifetime.clone(), lease.clone());
            let every = Duration::from_secs(lease["heartbeatSeconds"].as_u64().unwrap());
            std::thread::spawn(move || {
                while matches!(heartbeat_stopped.recv_timeout(every), Err(std::sync::mpsc::RecvTimeoutError::Timeout)) {
                    lifetime.command("runtime.heartbeat",lease.clone()).unwrap();
                }
            })
        };
        let actor: Actor = serde_json::from_value(json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null})).unwrap();
        manager.mobile.register(&lifetime,actor.clone(),"phone","driver").unwrap();
        manager.mobile.register(&lifetime,actor.clone(),"watch","viewer").unwrap();
        let open = |connection: &str| execute(&manager,&lifetime,"openTerminal",json!({"actor":actor,"connection":connection,"sessionId":"open","tabId":"native"}));
        let transport = || store::index::get("open").unwrap().tab("native").unwrap().transport;
        // What the phone reads of the tab names its transport, so a native tab is never sent to a terminal it lacks (#644).
        let told = |connection: &str| execute(&manager,&lifetime,"tab",json!({"actor":actor,"connection":connection,"sessionId":"open","tabId":"native"})).unwrap()["transport"].clone();
        assert_eq!(told("watch"), json!("experimentalCodexStdio"));

        let refused = open("watch").unwrap_err();
        assert!(format!("{refused:#}").contains("read-only"), "{refused:#}");
        assert_eq!(transport(), store::index::AgentTransport::ExperimentalCodexStdio, "a viewer moves nothing");
        assert!(manager.terminals().panes().is_empty(), "a viewer starts nothing");

        assert_eq!(open("phone").unwrap(), json!({"opened":true}));
        assert_eq!(transport(), store::index::AgentTransport::Pty);
        assert_eq!(told("phone"), json!("pty"));
        let pane = manager.pane_of("open","native").expect("Codex runs in the tab's terminal").pane_id;
        let until = Instant::now() + Duration::from_secs(20);
        let shown = loop {
            let output = String::from_utf8_lossy(&manager.terminals().read_output(&pane).unwrap_or_default()).into_owned();
            if output.contains("stand-in codex") || Instant::now() >= until { break output; }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert!(shown.contains("stand-in codex --no-daemon"), "the terminal shows Codex's own interface: {shown}");
        // Opening it again changes nothing: the same Codex keeps its pane.
        assert_eq!(open("phone").unwrap(), json!({"opened":true}));
        assert_eq!(manager.pane_of("open","native").unwrap().pane_id, pane);
        assert_eq!(manager.terminals().panes().len(), 1);

        manager.terminals().kill_all();
        drop(stop_heartbeat);
        heartbeat.join().unwrap();
        lifetime.command("runtime.detach",lease).unwrap();
    }
}

#[cfg(test)]
mod input_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// A desktop write waiting on a program that stopped reading must not hold
    /// the registry: every hook and the owner's own loop would wait with it (#661).
    #[test]
    fn a_waiting_desktop_write_holds_only_its_own_pane() {
        let registry = Arc::new(Registry::default());
        let (entered, writing) = mpsc::channel();
        let (release, held) = mpsc::channel::<()>();
        let stuck = registry.clone();
        let first = std::thread::spawn(move || stuck.desktop_input("tab:stuck", || {
            entered.send(()).unwrap();
            // A regression must fail rather than hang the test runner.
            let _ = held.recv_timeout(Duration::from_secs(10));
            Ok(())
        }));
        writing.recv_timeout(Duration::from_secs(5)).unwrap();
        let (done, finished) = mpsc::channel();
        let other = registry.clone();
        std::thread::spawn(move || {
            let tabs = other.driven_tabs();
            let written = other.desktop_input("tab:other", || Ok(())).is_ok();
            done.send((tabs, written)).unwrap();
        });
        let (tabs, written) = finished.recv_timeout(Duration::from_secs(2)).expect("the registry waited for another pane's write");
        assert!(tabs.is_empty());
        assert!(written);
        // Input to the same pane still takes its turn after the first.
        let (queued, delivered) = mpsc::channel();
        let same = registry.clone();
        std::thread::spawn(move || queued.send(same.desktop_input("tab:stuck", || Ok(())).is_ok()).unwrap());
        assert!(delivered.recv_timeout(Duration::from_millis(300)).is_err(), "two writes to one pane overlapped");
        release.send(()).unwrap();
        first.join().unwrap().unwrap();
        assert!(delivered.recv_timeout(Duration::from_secs(5)).unwrap());
        assert!(registry.4.lock().unwrap().values().all(|gate| Arc::strong_count(gate) == 1));
    }
}

#[cfg(test)]
#[path = "mobile_lock_tests.rs"]
mod lock_tests;

#[cfg(test)]
#[path = "mobile_create_tests.rs"]
mod create_tests;

#[cfg(test)]
thread_local! {
    static CONTROL_ADMITTED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}
#[cfg(all(test, unix))]
pub(crate) fn observe_control_admission(callback: Box<dyn FnOnce()>) {
    CONTROL_ADMITTED.with(|slot| *slot.borrow_mut() = Some(callback));
}
#[cfg(test)]
fn after_control_admission() {
    let callback = CONTROL_ADMITTED.with(|slot| slot.borrow_mut().take());
    if let Some(callback) = callback { callback(); }
}
