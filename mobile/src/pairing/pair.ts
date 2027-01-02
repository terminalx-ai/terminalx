import { PairingFailure, pairingStep } from "./errors";
import { directEndpoints } from "../transport/direct-endpoints";
import { sha256 } from "@noble/hashes/sha256";
import { z } from "zod";
import {
  canonicalRelayCellUrl,
  DeviceCredentialInstalledSchema,
  HostStatusSchema,
  PairingGetEndpointsResultSchema,
  hostIdForPublicKey,
  type DeviceCredentialInstalled,
  type PairingOffer,
} from "./contracts";
import { base64Url, utf8 } from "./bytes";
import { PairingNotApprovedError, RelayClient, RelayOuterError } from "../transport/relay-client";
import { describeDevice, type DeviceDescription } from "../transport/device-describe";
import { fingerprintForOffer } from "./fingerprint";
import { loadOrCreateE2EESecretKey } from "../transport/e2ee-keypair";
import { savePairedHost, type StoredHost } from "../store/hosts";
import {
  clearPairingJournal,
  createPairingJournal,
  journalMatchesOffer,
  offerFromJournal,
  readPairingJournal,
  type PairingJournal,
} from "./journal";
import { isSameInstalledCredential } from "./install-reconciliation";

/**
 * What the pairing screen shows while a QR pairing runs: the fingerprint the
 * Mac shows too, and whether a connection has reached the Mac and waits for
 * the person to approve it there (docs/PAIRING-APPROVAL.md).
 */
export type PairingProgress = { fingerprint: string; waitingForApproval: boolean; hostName?: string };
/** Called once a connection waits for the Mac's approval. */
type Progress = (() => void) | undefined;

type PairingCandidate = {
  client: RelayClient;
  path: "direct" | "relay";
  credentialKind: "direct" | "invite" | "resume";
};

const RelayResolvedSchema = z.object({
  v: z.literal(1),
  cellUrl: z.string().refine(canonicalRelayCellUrl),
  assignmentEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  leaseExpiresAt: z.number().int().nonnegative(),
}).strict();

export async function pairFromOffer(args: {
  offer: PairingOffer;
  label: string;
  preferredHostId?: string;
  provenance: StoredHost["provenance"];
  onProgress?: (progress: PairingProgress) => void;
  /** This phone, told to the Mac once a connection is up (`device.describe`). */
  device?: DeviceDescription | null;
}): Promise<StoredHost> {
  const { offer } = args;
  const clientSecretKey = await pairingStep("persistence", loadOrCreateE2EESecretKey);
  const progress = approvalProgress(offer, clientSecretKey, args.onProgress);
  if (!offer.relay) return pairDirect(args, clientSecretKey, progress);
  const device = args.device ?? null;
  const existing = await pairingStep("persistence", readPairingJournal);
  if (existing && !journalMatchesOffer(existing, offer)) await pairingStep("persistence", clearPairingJournal);
  if (existing && journalMatchesOffer(existing, offer)) return recoverPairing(existing, clientSecretKey, progress, device);
  const journal = await pairingStep("persistence", () => createPairingJournal({
    ...args,
    offer: offer as PairingOffer & { relay: NonNullable<PairingOffer["relay"]> },
  }));
  return finishNewPairing(journal, clientSecretKey, progress, device);
}

export async function recoverPendingPairing(options: { onProgress?: (progress: PairingProgress) => void; device?: DeviceDescription | null } = {}): Promise<StoredHost | null> {
  const journal = await pairingStep("persistence", readPairingJournal);
  if (!journal) return null;
  const clientSecretKey = await pairingStep("persistence", loadOrCreateE2EESecretKey);
  return recoverPairing(journal, clientSecretKey, approvalProgress(offerFromJournal(journal), clientSecretKey, options.onProgress), options.device ?? null);
}

/** Says the fingerprint at once (it needs no connection), and again once a connection waits for the Mac's approval. */
function approvalProgress(offer: { publicKeyB64: string; deviceToken: string }, clientSecretKey: Uint8Array, onProgress: ((progress: PairingProgress) => void) | undefined): Progress {
  if (!onProgress) return undefined;
  const fingerprint = fingerprintForOffer(offer, clientSecretKey);
  let waiting = false;
  onProgress({ fingerprint, waitingForApproval: false });
  return () => {
    if (waiting) return;
    waiting = true;
    onProgress({ fingerprint, waitingForApproval: true });
  };
}

/**
 * The Mac discards a pairing it was not allowed to finish (its device entry,
 * token and Relay invite), so the journal for it can never be recovered:
 * dropped, so neither Retry nor the next launch tries it again. Used only for
 * a new pairing, where no connection authenticated and so no credential can
 * have been installed. Never on recovery: there the Mac may already have
 * committed the install, and the journal holds the only copy of its resume
 * token, so a close (which a relay or the network can cause) must not lose it.
 */
async function forgetIfNotApproved<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (cause) {
    if (cause instanceof PairingFailure && cause.category === "not-approved") await clearPairingJournal().catch(() => undefined);
    throw cause;
  }
}

async function finishNewPairing(journal: PairingJournal, clientSecretKey: Uint8Array, progress: Progress, device: DeviceDescription | null): Promise<StoredHost> {
  const offer = offerFromJournal(journal);
  const candidates: PairingCandidate[] = directEndpoints(offer).map((endpoint) => directCandidate({ ...offer, endpoint }, clientSecretKey, progress));
  if (offer.relay.inviteExpiresAt > Date.now()) candidates.push(inviteCandidate(offer, clientSecretKey, progress));
  if (candidates.length === 0) {
    await pairingStep("persistence", clearPairingJournal);
    throw new PairingFailure("parsing", "expired-offer");
  }
  const winner = await forgetIfNotApproved(() => firstVerified(candidates));
  try {
    await describeDevice(winner.client, device);
    const { installed, endpoints } = await provisionCredential(winner, journal);
    return publishCommitted(journal, installed, endpoints);
  } finally {
    winner.client.close();
  }
}

async function recoverPairing(journal: PairingJournal, clientSecretKey: Uint8Array, progress: Progress, device: DeviceDescription | null): Promise<StoredHost> {
  const offer = offerFromJournal(journal);
  const candidates: (() => Promise<PairingCandidate>)[] = [
    async () => resumeCandidate(offer, journal.secrets.pendingResumeToken, clientSecretKey),
    ...directEndpoints(offer).map((endpoint) => async () => directCandidate({ ...offer, endpoint }, clientSecretKey, progress)),
  ];
  if (offer.relay.inviteExpiresAt > Date.now()) candidates.push(async () => inviteCandidate(offer, clientSecretKey, progress));

  let lastError: unknown = new Error("Pairing recovery has no usable credential");
  for (const createCandidate of candidates) {
    let candidate: PairingCandidate | null = null;
    try {
      candidate = await createCandidate();
      await verifyCandidate(candidate);
      await describeDevice(candidate.client, device);
      const endpoints = await pairingEndpoints(candidate.client, journal.metadata.installReqId);
      if (endpoints.installStatus?.state === "committed") {
        return publishCommitted(journal, endpoints.installStatus.result, endpoints);
      }
      if (candidate.credentialKind !== "resume") {
        const provisioned = await provisionCredential(candidate, journal);
        return publishCommitted(journal, provisioned.installed, provisioned.endpoints);
      }
    } catch (cause) {
      // A refusal by the person on the Mac says more than whichever path failed after it.
      if (!isNotApproved(lastError)) lastError = cause;
    } finally {
      candidate?.client.close();
    }
  }
  throw lastError;
}

async function pairDirect(args: {
  offer: PairingOffer;
  label: string;
  preferredHostId?: string;
  provenance: StoredHost["provenance"];
  device?: DeviceDescription | null;
}, clientSecretKey: Uint8Array, progress: Progress): Promise<StoredHost> {
  const { client } = await firstVerified(directEndpoints(args.offer).map((endpoint) => directCandidate({ ...args.offer, endpoint }, clientSecretKey, progress)));
  try {
    await describeDevice(client, args.device);
    const host: StoredHost = {
      id: args.preferredHostId ?? args.offer.pairedDeviceId ?? hostIdForPublicKey(args.offer.publicKeyB64)!,
      label: args.label,
      publicKeyB64: args.offer.publicKeyB64,
      endpoint: args.offer.endpoint,
      directEndpoints: args.offer.directEndpoints,
      lastConnectedAt: Date.now(),
      provenance: args.provenance,
    };
    await pairingStep("persistence", () => savePairedHost(host, { v: 1, deviceToken: args.offer.deviceToken }));
    return host;
  } finally {
    client.close();
  }
}

function firstVerified(candidates: PairingCandidate[]): Promise<PairingCandidate> {
  if (!candidates.length) return Promise.reject(new PairingFailure("transport"));
  return new Promise((resolve, reject) => {
    const successes: PairingCandidate[] = [];
    let failures = 0;
    let settled = false;
    let selectionQueued = false;
    let lastError: unknown;
    for (const candidate of candidates) {
      void verifyCandidate(candidate).then(() => {
        if (settled) return candidate.client.close();
        successes.push(candidate);
        if (selectionQueued) return;
        selectionQueued = true;
        queueMicrotask(() => {
          if (settled) return;
          settled = true;
          const winner = successes.find(({ path }) => path === "direct") ?? successes[0]!;
          for (const other of candidates) if (other !== winner) other.client.close();
          resolve(winner);
        });
      }).catch((error: unknown) => {
        candidate.client.close();
        // The person declining on the Mac is the answer, whatever another path failed with.
        if (!isNotApproved(lastError)) lastError = error;
        failures++;
        if (!settled && failures === candidates.length && successes.length === 0) reject(lastError);
      });
    }
  });
}

async function verifyCandidate(candidate: PairingCandidate): Promise<void> {
  await pairingStep("transport", async () => {
    try { await candidate.client.connect(); }
    catch (cause) {
      if (cause instanceof PairingNotApprovedError) throw new PairingFailure("approval");
      if (cause instanceof RelayOuterError) throw new PairingFailure("transport", cause.code >= 4000 ? "relay-rejected" : "connection-failed", cause.code);
      throw cause;
    }
  });
  await pairingStep("host-verification", async () => {
    const status = await candidate.client.request("status.get");
    if (!status.ok) throw new PairingFailure("host-verification");
    HostStatusSchema.parse(status.value);
  });
}

const isNotApproved = (error: unknown) => error instanceof PairingFailure && error.category === "not-approved";
/** Every pairing connection waits for the Mac's approval; a Mac that does not gate answers at once. */
const awaitApproval = (onWaiting: Progress) => ({ awaitApproval: onWaiting ? { onWaiting } : {} });

function directCandidate(offer: PairingOffer, clientSecretKey: Uint8Array, progress: Progress): PairingCandidate {
  return {
    client: new RelayClient({
      ...awaitApproval(progress),
      transport: "direct",
      endpoint: offer.endpoint,
      deviceToken: offer.deviceToken,
      desktopPublicKeyB64: offer.publicKeyB64,
      clientSecretKey,
    }),
    path: "direct",
    credentialKind: "direct",
  };
}

function inviteCandidate(offer: PairingOffer & { relay: NonNullable<PairingOffer["relay"]> }, clientSecretKey: Uint8Array, progress: Progress): PairingCandidate {
  return {
    client: new RelayClient({
      ...awaitApproval(progress),
      relay: offer.relay,
      credential: offer.relay.inviteToken,
      credentialKind: "invite",
      deviceToken: offer.deviceToken,
      desktopPublicKeyB64: offer.publicKeyB64,
      clientSecretKey,
    }),
    path: "relay",
    credentialKind: "invite",
  };
}

async function resumeCandidate(
  offer: PairingOffer & { relay: NonNullable<PairingOffer["relay"]> },
  resumeToken: string,
  clientSecretKey: Uint8Array,
): Promise<PairingCandidate> {
  const relay = await resolveResumeRelay(offer.relay, resumeToken).catch(() => offer.relay);
  // A resume credential exists only once the Mac has approved and installed it: no approval wait, and a close is an ordinary failure.
  return {
    client: new RelayClient({
      relay,
      credential: resumeToken,
      credentialKind: "resume",
      deviceToken: offer.deviceToken,
      desktopPublicKeyB64: offer.publicKeyB64,
      clientSecretKey,
    }),
    path: "relay",
    credentialKind: "resume",
  };
}

async function resolveResumeRelay(
  relay: NonNullable<PairingOffer["relay"]>,
  resumeToken: string,
): Promise<NonNullable<PairingOffer["relay"]>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(new URL("/v1/resolve", relay.directorUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 1, relayHostId: relay.relayHostId, resumeToken }),
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Relay director returned ${response.status}`);
    const raw = await response.text();
    if (new TextEncoder().encode(raw).length > 16 * 1_024) throw new Error("Relay director response was too large");
    const resolved = RelayResolvedSchema.parse(JSON.parse(raw));
    return { ...relay, cellUrl: resolved.cellUrl, assignmentEpoch: resolved.assignmentEpoch };
  } finally {
    clearTimeout(timeout);
  }
}

async function provisionCredential(candidate: PairingCandidate, journal: PairingJournal) {
  return pairingStep("credential-installation", () => installCredential(candidate, journal));
}

async function installCredential(candidate: PairingCandidate, journal: PairingJournal) {
  const resumeHash = base64Url(sha256(utf8(journal.secrets.pendingResumeToken)));
  const provision = await candidate.client.request("pairing.provisionRelay", {
    reqId: journal.metadata.installReqId,
    newResumeTokenHash: resumeHash,
  });
  if (!provision.ok) throw new Error(`${provision.refusal.code}: ${provision.refusal.message}`);
  const installed = DeviceCredentialInstalledSchema.parse(provision.value);
  const expectedMode = candidate.path === "direct" ? "authenticated-direct" : "relay-basis";
  if (installed.reqId !== journal.metadata.installReqId || installed.authorizationMode !== expectedMode) {
    throw new Error("Relay credential install did not match this pairing attempt");
  }
  const endpoints = await pairingEndpoints(candidate.client, journal.metadata.installReqId);
  assertCommittedInstall(endpoints.installStatus, installed);
  return { installed, endpoints };
}

async function pairingEndpoints(client: RelayClient, installReqId: string) {
  return pairingStep("credential-installation", async () => {
    const response = await client.request("pairing.getEndpoints", { installReqId });
    if (!response.ok) throw new PairingFailure("credential-installation");
    return PairingGetEndpointsResultSchema.parse(response.value);
  });
}

async function publishCommitted(
  journal: PairingJournal,
  installed: DeviceCredentialInstalled,
  endpoints: Awaited<ReturnType<typeof pairingEndpoints>>,
): Promise<StoredHost> {
  if (!endpoints.relay) throw new PairingFailure("credential-installation");
  const offer = offerFromJournal(journal);
  const resumeToken = journal.secrets.pendingResumeToken;
  const resumeHash = base64Url(sha256(utf8(resumeToken)));
  const host: StoredHost = {
    id: journal.metadata.preferredHostId ?? offer.pairedDeviceId ?? hostIdForPublicKey(offer.publicKeyB64)!,
    label: journal.metadata.label,
    publicKeyB64: offer.publicKeyB64,
    endpoint: offer.endpoint,
    directEndpoints: endpoints.directEndpoints ?? offer.directEndpoints,
    relay: endpoints.relay,
    lastConnectedAt: Date.now(),
    provenance: journal.metadata.provenance,
  };
  await pairingStep("persistence", () => savePairedHost(host, {
    v: 1,
    deviceToken: offer.deviceToken,
    current: {
      token: resumeToken,
      hash: resumeHash,
      version: installed.currentVersion,
      expiresAt: installed.resumeExpiresAt,
    },
  }));
  await pairingStep("persistence", clearPairingJournal);
  return host;
}

function assertCommittedInstall(
  status: { state: "not-found" } | { state: "committed"; result: DeviceCredentialInstalled } | undefined,
  installed: DeviceCredentialInstalled,
): void {
  if (!status || status.state !== "committed" || !isSameInstalledCredential(status.result, installed)) {
    throw new Error("Relay credential install was not reconciled");
  }
}
