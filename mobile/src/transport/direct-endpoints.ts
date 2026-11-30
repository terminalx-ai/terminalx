import { DirectEndpointUrlSchema } from "../pairing/contracts";

/** Keep legacy pairings usable and resolve Bonjour names on every dial. */
export function directEndpoints(host: { endpoint: string; directEndpoints?: string[] }): string[] {
  // Version-2 offers carry an endpoint even when the server only has Relay.
  // Enforce S-46 (wss: or LAN/private ws: only) across both `directEndpoints` and legacy `endpoint`.
  return [...new Set([...(host.directEndpoints ?? []), host.endpoint])].filter(
    (endpoint) => endpoint !== "ws://127.0.0.1:0" && DirectEndpointUrlSchema.safeParse(endpoint).success,
  );
}
