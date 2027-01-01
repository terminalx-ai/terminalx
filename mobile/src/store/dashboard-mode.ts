import AsyncStorage from "@react-native-async-storage/async-storage";

/** Whether Sessions shows the work on one machine or on all of them. */
export type DashboardMode = "host" | "all";

const KEY = "terminalx:dashboard-mode:v1";

/** What the person last chose to look at, or null when they have not chosen. */
export async function readDashboardMode(): Promise<DashboardMode | null> {
  const saved = await AsyncStorage.getItem(KEY).catch(() => null);
  return saved === "host" || saved === "all" ? saved : null;
}

/** Null forgets the choice. A phone that cannot save it only asks again at the next open. */
export async function writeDashboardMode(mode: DashboardMode | null): Promise<void> {
  await (mode ? AsyncStorage.setItem(KEY, mode) : AsyncStorage.removeItem(KEY)).catch(() => undefined);
}
