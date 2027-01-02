import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { cleanHostName } from "./host-name";

/**
 * What this phone remembers about machines on the account that are not
 * paired here (#987): a name typed on this phone, and whether they are
 * hidden from the list. Kept on the phone only, so both work with no
 * connection; neither changes anything on the account or the machine.
 *
 * Paired machines keep their name in their stored entry (`store/hosts.ts`);
 * when a machine from this list is paired, its name moves there.
 */
const KEY = "terminalx:mobile:account-machines:v1";

const entrySchema = z.object({
  customName: z.string().min(1).max(256).optional(),
  hidden: z.literal(true).optional(),
  autoPairDisabled: z.literal(true).optional(),
});

export type AccountMachinePrefs = Readonly<Record<string, z.infer<typeof entrySchema>>>;

// Serializes read-modify-write mutations so concurrent 4401 refusals across
// foreground and secondary pooled hosts never overwrite each other's flags.
let changes: Promise<unknown> = Promise.resolve();
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = changes.then(work, work);
  changes = next.catch(() => undefined);
  return next;
}

export async function readAccountMachinePrefs(): Promise<AccountMachinePrefs> {
  const raw = await AsyncStorage.getItem(KEY);
  if (!raw) return {};
  try {
    const parsed = z.record(z.string().min(1), entrySchema).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Name `hostId` on this phone; an empty name goes back to the machine's own. */
export function setAccountMachineName(hostId: string, typed: string): Promise<AccountMachinePrefs> {
  const customName = cleanHostName(typed) ?? undefined;
  return change(hostId, (entry) => ({ ...entry, customName }));
}

/** Hide `hostId` from this phone's list, or show it again. */
export function setAccountMachineHidden(hostId: string, hidden: boolean): Promise<AccountMachinePrefs> {
  return change(hostId, (entry) => ({ ...entry, hidden: hidden ? true : undefined }));
}

/** Suppress automatic pairing attempts for `hostId` (e.g. after desktop revoked or declined it) without hiding it from manual Connect. */
export function setAccountMachineAutoPairDisabled(hostId: string, disabled: boolean): Promise<AccountMachinePrefs> {
  return change(hostId, (entry) => ({ ...entry, autoPairDisabled: disabled ? true : undefined }));
}

/** Clear all per-host `autoPairDisabled` flags (e.g. on sign-out so a fresh sign-in starts clean). */
export function clearAccountMachineAutoPairDisabled(): Promise<AccountMachinePrefs> {
  return serialize(async () => {
    const current = await readAccountMachinePrefs();
    let changed = false;
    const next: Record<string, z.infer<typeof entrySchema>> = {};
    for (const [hostId, entry] of Object.entries(current)) {
      if (entry.autoPairDisabled) {
        changed = true;
        const { autoPairDisabled: _dropped, ...rest } = entry;
        if (Object.keys(rest).length) next[hostId] = rest;
      } else {
        next[hostId] = entry;
      }
    }
    if (!changed) return current;
    await AsyncStorage.setItem(KEY, JSON.stringify(next));
    return next;
  });
}

/** Drop what is remembered about `hostId`, returning what it was (for a machine just paired: its name moves to the pairing, and it is no longer hidden). */
export function takeAccountMachinePrefs(hostId: string): Promise<{ prefs: AccountMachinePrefs; taken: AccountMachinePrefs[string] | undefined }> {
  return serialize(async () => {
    const current = await readAccountMachinePrefs();
    const taken = current[hostId];
    if (!taken) return { prefs: current, taken };
    const { [hostId]: _dropped, ...rest } = current;
    await AsyncStorage.setItem(KEY, JSON.stringify(rest));
    return { prefs: rest, taken };
  });
}

function change(hostId: string, update: (entry: AccountMachinePrefs[string]) => AccountMachinePrefs[string]): Promise<AccountMachinePrefs> {
  return serialize(async () => {
    const current = await readAccountMachinePrefs();
    const next = entrySchema.parse(JSON.parse(JSON.stringify(update(current[hostId] ?? {}))));
    const { [hostId]: _previous, ...rest } = current;
    const prefs = Object.keys(next).length ? { ...rest, [hostId]: next } : rest;
    await AsyncStorage.setItem(KEY, JSON.stringify(prefs));
    return prefs;
  });
}
