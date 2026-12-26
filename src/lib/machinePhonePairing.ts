import { listen } from "@tauri-apps/api/event";
import { errorMessage, invoke, type CloudWorkspaceConnection } from "@/lib/api";
import {
  SSH_PHONE_PAIR_EVENT,
  sshApprovePhonePair,
  sshStartPhonePair,
  type SshPhonePairEvent,
} from "@/lib/sshFleet";
import type { SshMachineTransport } from "@/types/machines";

/**
 * Pairing a phone with a server from its page, over whichever road this
 * computer has to it: its SSH login, or the connection it paired
 * (`machine/11`). Either way the person compares the fingerprint the phone
 * shows and answers Allow in this window.
 *
 * Over the paired connection the app's native half makes the calls and asks
 * for Allow itself (`machines/phones.rs`): the client everything else shares,
 * commands and agents included, is refused them (`cloud_remote_send`). Only
 * the server's page uses this module, on the person's press.
 */
export interface PhonePairOffer {
  sessionId: string;
  link: string;
  code?: string;
  expiresAt: number;
}

/** The phone waiting for Allow, as the page showed it: what the answer is about. */
export interface WaitingPhone {
  fingerprint: string;
  deviceName: string | null;
}

export type PhonePairProgress =
  | { event: "pending"; phone: WaitingPhone }
  | { event: "approved" | "rejected" | "expired" | "error"; message: string | null };

export interface PhonePairRoad {
  /** `decide` brings up its own question, with the fingerprint; the page asks nothing. */
  asksItself: boolean;
  /** Make a code on the server. */
  start(): Promise<PhonePairOffer>;
  /** What becomes of it, until the returned function is called. */
  watch(offer: PhonePairOffer, onProgress: (progress: PhonePairProgress) => void): () => void;
  /** The person's answer about the phone that waits; `allow` is theirs where the page asks. */
  decide(offer: PhonePairOffer, allow: boolean): Promise<{ allowed: boolean; message: string | null }>;
  /** The person closed the window: a code nobody watches any more ends. */
  giveUp(offer: PhonePairOffer): void;
}

/** No phone could use a code of the server's: it listens to itself only, with no relay. */
export class NoPhoneCanReachError extends Error {}

/** Over SSH: `terminalx-serve pair --phone --json` on the server. */
export function sshPhoneRoad(machineId: string, ssh: SshMachineTransport): PhonePairRoad {
  return {
    asksItself: false,
    start: () =>
      sshStartPhonePair({
        target: ssh.target,
        sshPort: ssh.sshPort ?? null,
        identityFile: ssh.identityFile ?? null,
        configPath: ssh.configPath ?? null,
        remotePort: ssh.remotePort,
        machineId,
      }),
    watch(offer, onProgress) {
      let live = true;
      let unlisten: (() => void) | null = null;
      void listen<SshPhonePairEvent>(SSH_PHONE_PAIR_EVENT, ({ payload }) => {
        if (!live || payload?.sessionId !== offer.sessionId) return;
        if (payload.event === "pending") {
          onProgress({ event: "pending", phone: { fingerprint: payload.fingerprint ?? "", deviceName: payload.deviceName?.trim() || null } });
        } else {
          onProgress({ event: payload.event, message: payload.message ?? null });
        }
      })
        .then((stop) => {
          if (live) unlisten = stop;
          else stop();
        })
        .catch(() => undefined);
      return () => {
        live = false;
        unlisten?.();
      };
    },
    async decide(offer, allow) {
      const answered = await sshApprovePhonePair({ sessionId: offer.sessionId, approve: allow });
      return { allowed: answered.approved, message: answered.message ?? null };
    },
    // The server's own `pair` ends the code when it runs out.
    giveUp: () => undefined,
  };
}

const LOOK_EVERY_MS = 1_000;

/** Over the connection this computer paired (`machine/11`). */
export function pairedPhoneRoad(connection: CloudWorkspaceConnection): PhonePairRoad {
  const over = () => {
    const connectionId = connection.connectionId?.() ?? null;
    if (!connectionId) throw new Error("The connection to the server was lost. Try again.");
    return connectionId;
  };
  // Codes the person is asked about: that answer says how it went, not the next look.
  const answering = new Set<string>();
  return {
    asksItself: true,
    async start() {
      const made = await invoke<{ codeId?: unknown; link?: unknown; expiresAt?: unknown; unreachable?: unknown } | null>("machine_phone_code", { connectionId: over() });
      if (typeof made?.unreachable === "string") throw new NoPhoneCanReachError(made.unreachable);
      if (typeof made?.codeId !== "string" || typeof made.link !== "string" || typeof made.expiresAt !== "number") throw new Error("The server answered with something else.");
      return { sessionId: made.codeId, link: made.link, expiresAt: made.expiresAt };
    },
    watch(offer, onProgress) {
      let live = true;
      let timer: number | null = null;
      const look = async () => {
        let status: { state?: unknown; fingerprint?: unknown } | null;
        try {
          status = await invoke("machine_phone_status", { connectionId: over(), codeId: offer.sessionId });
        } catch (error) {
          // The code ends with the connection it was made over.
          if (live && !answering.has(offer.sessionId)) onProgress({ event: "error", message: errorMessage(error) });
          return;
        }
        if (!live || answering.has(offer.sessionId)) return;
        if (status?.state === "asking" && typeof status.fingerprint === "string") {
          onProgress({ event: "pending", phone: { fingerprint: status.fingerprint, deviceName: null } });
        } else if (status?.state === "waiting") {
          timer = window.setTimeout(() => void look(), LOOK_EVERY_MS);
        } else {
          onProgress({ event: "expired", message: null });
        }
      };
      timer = window.setTimeout(() => void look(), LOOK_EVERY_MS);
      return () => {
        live = false;
        if (timer !== null) window.clearTimeout(timer);
      };
    },
    async decide(offer) {
      answering.add(offer.sessionId);
      return { allowed: await invoke<boolean>("machine_phone_decide", { connectionId: over(), codeId: offer.sessionId }), message: null };
    },
    giveUp(offer) {
      const connectionId = connection.connectionId?.();
      if (connectionId) void invoke("machine_phone_end", { connectionId, codeId: offer.sessionId }).catch(() => undefined);
    },
  };
}

/** A phone that may reach a server, and where the person was who let it in. */
export interface MachinePhone {
  id: string;
  label: string;
  /** `you`: this computer; `here`: the server itself; `computer`: another one, named; `gone`: one no longer paired there; `unknown`: let in before that was kept. */
  from: "you" | "here" | "computer" | "gone" | "unknown";
  computer: string | null;
}

export async function machinePhones(connectionId: string): Promise<MachinePhone[]> {
  const listed = await invoke<{ phones?: unknown } | null>("machine_phones", { connectionId });
  if (!Array.isArray(listed?.phones)) throw new Error("The server answered with something else.");
  return (listed.phones as Partial<MachinePhone>[]).flatMap((phone) =>
    typeof phone?.id === "string"
      ? [{ id: phone.id, label: phone.label?.trim() || "Phone", from: phone.from === "you" || phone.from === "here" || phone.from === "computer" || phone.from === "gone" ? phone.from : ("unknown" as const), computer: phone.computer ?? null }]
      : [],
  );
}

/** Whether this computer may put `phone` out: its own, or one nobody else is left to. */
export const mayRemovePhone = (phone: MachinePhone) => phone.from === "you" || phone.from === "gone";

/** Put out `phoneId`, or without it every phone this computer let in, after the native question. `left` names those still in. */
export function removeMachinePhones(connectionId: string, phoneId: string | null = null): Promise<{ asked: boolean; agreed: boolean; removed: number; left: string[] }> {
  return invoke("machine_phones_remove", { connectionId, phoneId });
}
