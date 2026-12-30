import { useEffect, useMemo, useState } from "react";
import type { AgentEvent } from "@terminalx/portable/events";
import { heldQueueFrom } from "@terminalx/portable/heldQueue";
import type { MessageQueue, QueuedMessage } from "../data/host-api";
import { useApp } from "../state/AppProvider";

/** The desktop's held queue and the paired phones' waiting sends, both scoped to this chat. */
export function useMessageQueue(sessionId: string, tabId: string, events: AgentEvent[], supported: boolean, epoch: number) {
  const { api, connection } = useApp();
  const [snapshot, setSnapshot] = useState<MessageQueue | null>(null);
  useEffect(() => {
    if (!supported) return;
    let active = true;
    let reading = false;
    let dirty = false;
    const refresh = async () => {
      dirty = true;
      if (reading) return;
      reading = true;
      while (active && dirty) {
        dirty = false;
        try {
          const next = await api.messageQueue(sessionId, tabId);
          if (active) setSnapshot(next);
        } catch (cause) {
          if (active) connection.reportError("Message queue refresh failed", cause);
        }
      }
      reading = false;
    };
    const detach = connection.onEvent((event) => {
      if (event.method === "session.queueChanged") void refresh();
    });
    void refresh();
    return () => { active = false; detach(); };
  }, [api, connection, supported, epoch, sessionId, tabId]);

  return useMemo(() => {
    const current = supported ? snapshot : null;
    const held = heldQueueFrom(events, current);
    const phone = current?.phone ?? [];
    const delivered = phone.length ? new Set(events.filter((event) => !event.subagent && event.payload.type === "user_message").map((event) => event.promptRequestId)) : null;
    const waiting = phone.filter((item) => !delivered?.has(item.id)).map((item) => ({ ...item, fromPhone: true }));
    // Both queues use time-ordered runtime UUIDs. Interleave them without undoing a desktop reorder.
    const rows: QueuedMessage[] = [];
    let index = 0;
    for (const item of held.items) {
      while (index < waiting.length && waiting[index].id < item.id) rows.push(waiting[index++]);
      const attachments = [...item.images.map((image) => image.name || "Image"), ...(item.files ?? []).map((file) => file.name)];
      rows.push({ id: item.id, text: [item.text, ...attachments].filter(Boolean).join("\n") });
    }
    return rows.concat(waiting.slice(index));
  }, [events, snapshot, supported]);
}
