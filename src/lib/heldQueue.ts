import type { ImageInput } from "@/lib/api";
import type { HeldFollowUpInfo } from "@terminalx/portable/workspace";
import { EMPTY_HELD_QUEUE } from "@terminalx/portable/heldQueue";
export {
  enqueueHeldIdempotent,
  heldQueueFrom,
  markHeldDeliveryUncertain,
  reconcileHeldAfterCrash,
  resolveUncertainHeld,
  resumeHeldWithToken,
  UNCERTAIN_DELIVERY_MESSAGE,
} from "@terminalx/portable/heldQueue";
import type { FileRef, HeldQueue } from "@/types/events";

export type HeldQueueChange =
  /** `files`: attachments already stored for the session (PRO-290); they go with the follow-up when it is sent. */
  | { type: "enqueue"; text: string; images: ImageInput[]; files?: FileRef[]; sendNow?: boolean }
  | { type: "edit"; id: string; text: string }
  | { type: "delete"; id: string }
  | { type: "move"; id: string; beforeId: string | null }
  | { type: "pause"; paused: boolean }
  | { type: "sendNow"; id: string };

/**
 * The follow-ups a cloud or machine tab's runtime holds (#1328), as the held
 * queue a local tab keeps, by the id of the command that sent each. Their
 * images and files stay on the runtime: only their names are shown here.
 * The runtime sends them one after each turn, unless the queue is `paused` there (`follow-ups/2`).
 */
export function heldQueueFromFollowUps(followUps: readonly HeldFollowUpInfo[], paused = false): HeldQueue {
  if (!followUps.length) return EMPTY_HELD_QUEUE;
  return {
    items: followUps.map((followUp) => ({
      id: followUp.clientCommandId,
      text: followUp.text,
      images: Array.from({ length: followUp.images ?? 0 }, () => ({ url: "", name: "Image" })),
      ...(followUp.files?.length ? { files: followUp.files.map((name) => ({ path: "", name })) } : {}),
    })),
    paused,
    sending: null,
    next: null,
    error: null,
  };
}

export function followUpRoute(setting: "now" | "hold", alternate: boolean): "now" | "hold" | "interrupt" {
  return alternate ? (setting === "hold" ? "interrupt" : "hold") : setting;
}
