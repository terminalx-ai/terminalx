import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorMessage } from "@/lib/api";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { setDefaultGuestsMayApprove } from "@/lib/localSharing";
import type { PairingConnectionMode, PairingStatus } from "@/types/pairing";

const REMOTE_CONTROL_ERROR_KEY = "pairing.remoteControl";

interface PairingState {
  status: PairingStatus;
  ready: boolean;
  busy: boolean;
  remoteControlPending: boolean;
  remoteControlError: string | null;
  autoApprovePending: boolean;
  relayRetrying: boolean;
  relayRetryError: string | null;
  generationError: { connectionMode: PairingConnectionMode; message: string } | null;
  /** The "Pair a phone" dialog is open (from a session, the command palette or Settings → Devices). */
  dialogOpen: boolean;
}

const emptyStatus: PairingStatus = {
  relay: { phase: "off", message: null, attempt: 0 },
  host: null,
  devices: [],
  activePairing: null,
  pendingApproval: null,
  remoteControl: false,
  keepAwake: true,
  guestsMayApprovePermissions: false,
  autoApproveAccountDevices: false,
  lastError: null,
  accountListing: { state: "off" },
};

let state: PairingState = {
  status: emptyStatus,
  ready: false,
  busy: false,
  remoteControlPending: false,
  remoteControlError: null,
  autoApprovePending: false,
  relayRetrying: false,
  relayRetryError: null,
  generationError: null,
  dialogOpen: false,
};
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function set(patch: Partial<PairingState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function applyStatus(status: PairingStatus) {
  if (status.remoteControl) dismissErrorKey(REMOTE_CONTROL_ERROR_KEY);
  setDefaultGuestsMayApprove(status.guestsMayApprovePermissions === true);
  set({
    status,
    ready: true,
    ...(status.remoteControl ? { remoteControlError: null } : {}),
    ...(status.relay.phase === "connected" ? { relayRetryError: null } : {}),
  });
}

/** The store as it is now, outside React. */
export function getPairing(): PairingState {
  return state;
}

export function usePairing(): PairingState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

let booted: Promise<void> | null = null;
export function bootPairing(): Promise<void> {
  return (booted ??= (async () => {
    try {
      await listen<PairingStatus>("pairing_status", (event) => applyStatus(event.payload));
      applyStatus(await api.pairingStatus());
    } catch (error) {
      set({ status: { ...emptyStatus, lastError: errorMessage(error) }, ready: true });
    }
  })());
}

export async function generatePairing(connectionMode: PairingConnectionMode): Promise<void> {
  set({ busy: true, generationError: null, status: { ...state.status, lastError: null } });
  try {
    applyStatus(await api.pairingGenerate(connectionMode));
  } catch (error) {
    const message = errorMessage(error);
    try {
      const status = await api.pairingStatus();
      set({ status, ready: true, generationError: { connectionMode, message } });
    } catch {
      set({ generationError: { connectionMode, message } });
    }
  } finally {
    set({ busy: false });
  }
}

/** Run one native pairing command that answers with the new status; its failure shows as the status's last error. */
async function command(run: () => Promise<PairingStatus>): Promise<void> {
  set({ busy: true, status: { ...state.status, lastError: null } });
  try {
    applyStatus(await run());
  } catch (error) {
    set({ status: { ...state.status, lastError: errorMessage(error) } });
  } finally {
    set({ busy: false });
  }
}

export function revokePairing(deviceId: string): Promise<void> {
  return command(() => api.pairingRevoke(deviceId));
}

/** The fingerprints match: let the waiting phone finish pairing. */
export function approvePairing(requestId: string): Promise<void> {
  return command(() => api.pairingApprove(requestId));
}

/** Refuse the waiting phone. The Mac discards its device and the code; a new code is needed to try again. */
export function declinePairing(requestId: string): Promise<void> {
  return command(() => api.pairingDecline(requestId));
}

/** End a paired device's live connections without revoking it. */
export function disconnectDevice(deviceId: string): Promise<void> {
  return command(() => api.pairingDisconnect(deviceId));
}

/** Turn phone remote control on or off (PRO-303). Returns true if the requested change succeeded. */
export async function setRemoteControl(enabled: boolean): Promise<boolean> {
  if (state.remoteControlPending) return false;
  set({ remoteControlPending: true, remoteControlError: null, status: { ...state.status, lastError: null } });
  try {
    const next = await api.pairingSetRemoteControl(enabled);
    dismissErrorKey(REMOTE_CONTROL_ERROR_KEY);
    applyStatus(next);
    return true;
  } catch (error) {
    const message = errorMessage(error);
    if (enabled) {
      set({
        status: { ...state.status, remoteControl: false },
        remoteControlError: message,
      });
      showError(
        "Paired phones stay paired and reconnect once remote control is on",
        message,
        {
          key: REMOTE_CONTROL_ERROR_KEY,
          title: "Couldn't turn remote control on",
          tone: "error",
          actions: [
            {
              label: "Try again",
              icon: "retry",
              primary: true,
              run: () => setRemoteControl(true),
            },
          ],
        },
      );
    } else {
      set({ status: { ...state.status, lastError: message } });
    }
    return false;
  } finally {
    set({ remoteControlPending: false });
  }
}

/** Keep this Mac awake while a phone is connected. The switch moves at once and returns if the Mac refuses. */
export async function setKeepAwake(enabled: boolean): Promise<void> {
  const previous = state.status.keepAwake;
  set({ status: { ...state.status, keepAwake: enabled, lastError: null } });
  try {
    applyStatus(await api.pairingSetKeepAwake(enabled));
  } catch (error) {
    set({ status: { ...state.status, keepAwake: previous, lastError: errorMessage(error) } });
  }
}

/** Set the default for "Guests may approve permissions" when sharing a session (PRO-303). */
export async function setGuestsMayApprove(enabled: boolean): Promise<void> {
  const previous = state.status.guestsMayApprovePermissions;
  set({ status: { ...state.status, guestsMayApprovePermissions: enabled, lastError: null } });
  try {
    applyStatus(await api.pairingSetGuestsMayApprove(enabled));
  } catch (error) {
    set({ status: { ...state.status, guestsMayApprovePermissions: previous, lastError: errorMessage(error) } });
  }
}

/** Automatically approve mobile devices signed in to the same TerminalX account without prompting. */
export async function setAutoApproveAccountDevices(enabled: boolean): Promise<void> {
  if (state.autoApprovePending) return;
  const previous = state.status.autoApproveAccountDevices === true;
  set({ autoApprovePending: true, status: { ...state.status, autoApproveAccountDevices: enabled, lastError: null } });
  try {
    applyStatus(await api.pairingSetAutoApproveAccountDevices(enabled));
  } catch (error) {
    set({ status: { ...state.status, autoApproveAccountDevices: previous, lastError: errorMessage(error) } });
  } finally {
    set({ autoApprovePending: false });
  }
}

export function openPairPhone(): void {
  set({ dialogOpen: true });
}

export function closePairPhone(): void {
  set({ dialogOpen: false });
}

export async function retryRelay(): Promise<void> {
  if (state.relayRetrying) return;
  set({ relayRetrying: true, relayRetryError: null });
  try {
    applyStatus(await api.pairingRetryRelay());
  } catch (error) {
    set({ relayRetryError: errorMessage(error) });
  } finally {
    set({ relayRetrying: false });
  }
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
