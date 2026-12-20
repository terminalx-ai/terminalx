/**
 * Tracks host ids (both local `host.id` and `relay.relayHostId`) that currently
 * have an active foreground WebSocket notification stream.
 *
 * Kept in a lightweight standalone module with no native Expo imports so
 * `AppProvider` and foreground notification handlers can coordinate without
 * coupling to `expo-notifications` initialization.
 */
let liveNotificationHosts = new Set<string>();

export function setLiveNotificationHosts(hostIds: Iterable<string>): void {
  const next = new Set<string>();
  for (const id of hostIds) {
    if (typeof id === "string" && id.length > 0) next.add(id);
  }
  liveNotificationHosts = next;
}

export function getLiveNotificationHosts(): ReadonlySet<string> {
  return liveNotificationHosts;
}
