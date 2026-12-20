function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts notification routing data from both local/Android notifications
 * (`content.data`) and Expo iOS remote APNs pushes (`trigger.payload`).
 */
export function readNativeNotificationData(request: {
  content: { data?: unknown };
  trigger?: unknown;
}): Record<string, unknown> | undefined {
  const contentData = request.content.data;
  const trigger = request.trigger;
  if (trigger && typeof trigger === "object" && "type" in trigger && trigger.type === "push") {
    const rawPayload = "payload" in trigger ? trigger.payload : undefined;
    if (isPlainRecord(rawPayload) && Object.keys(rawPayload).length > 0) {
      if (isPlainRecord(contentData) && Object.keys(contentData).length > 0) {
        return { ...rawPayload, ...contentData };
      }
      return rawPayload;
    }
  }
  return isPlainRecord(contentData) ? contentData : undefined;
}

export function readNotificationString(data: Record<string, unknown> | undefined, key: string): string | null {
  const value = data?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Collects non-empty `hostId` and `relayHostId` values from a notification payload. */
export function readNotificationHostIds(data: Record<string, unknown> | undefined): string[] {
  return [readNotificationString(data, "hostId"), readNotificationString(data, "relayHostId")].filter(
    (id): id is string => id !== null,
  );
}

/** Reads `tabId`, falling back to `paneKey` carried in remote APNs/FCM payloads. */
export function readNotificationTabId(data: Record<string, unknown> | undefined): string | null {
  return readNotificationString(data, "tabId") ?? readNotificationString(data, "paneKey");
}

/**
 * Returns true if either side omits host ids or at least one host id matches
 * across both lists (supporting mixed local host UUIDs and relayHostIds).
 */
export function hostIdsOverlap(
  left: readonly (string | null | undefined)[],
  right: readonly (string | null | undefined)[],
): boolean {
  const leftValid = left.filter((id): id is string => typeof id === "string" && id.length > 0);
  const rightValid = right.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (leftValid.length === 0 || rightValid.length === 0) return true;
  return leftValid.some((id) => rightValid.includes(id));
}
