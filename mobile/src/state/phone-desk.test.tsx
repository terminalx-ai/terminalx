// @vitest-environment jsdom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { HostApi } from "../data/host-api";
import type { HostPoolSnapshot } from "../transport/host-pool";
import { stage } from "../ui/testing/kit";
import { usePhoneDesk, type PhoneDesk } from "./desk";

vi.mock("./bots", () => ({ useNow: () => 0 }));
vi.mock("react-native", () => import("@mobile/ui/testing/native"));

const page = stage();
const NOTHING = { hosts: {}, orderedHostIds: [] } as unknown as HostPoolSnapshot;
const api = (over: object = {}) => ({ features: vi.fn(async () => ({ bots: 1 })), canDrive: async () => true, botsOverview: vi.fn(async () => ({ bots: { bots: [] }, needsYou: { entries: [], counts: [] } })), ...over }) as unknown as HostApi;
const here = { id: "a", name: "Studio", api: api(), state: "connected" as const, epoch: 1, listed: true, sessions: [] };
const apis: Record<string, HostApi> = {};
const apiOf = (id: string) => apis[id] ?? null;
let desk!: PhoneDesk;
function Probe({ pool = NOTHING, unified = false, paired }: { pool?: HostPoolSnapshot; unified?: boolean; paired: { id: string; name: string; offline: boolean }[] }) {
  desk = usePhoneDesk({ on: true, inSight: true, unified, foreground: here, pool, apiOf, paired, cloud: null, cloudApi: null });
  return null;
}
const settle = () => act(async () => { await Promise.resolve(); });
const STUDIO = { id: "a", name: "Studio", offline: false };
const both = [STUDIO, { id: "b", name: "build-01", offline: false }];

it("says of another computer that it was not looked at, which is no fault, and never that nothing waits", async () => {
  await page.show(<Probe paired={both} />);
  await settle();
  expect(desk.words).toMatchObject({ title: "Nothing needs you so far", note: "build-01 was not looked at, so what waits there is not known." });
  expect([desk.unread, desk.others]).toEqual([[], true]);
});

it("asks another computer again for its bots on each new connection, also one that came between two looks at the pool", async () => {
  apis.b = api();
  const pool = (epoch: number) => ({ orderedHostIds: ["a", "b"], hosts: { b: { host: { label: "build-01" }, stage: "connected", listed: true, epoch, error: null, sessions: [] } } }) as unknown as HostPoolSnapshot;
  await page.show(<Probe unified pool={pool(1)} paired={both} />);
  await settle();
  expect(apis.b.botsOverview).toHaveBeenCalledTimes(1);
  await page.show(<Probe unified pool={pool(2)} paired={both} />);
  await settle();
  expect(apis.b.botsOverview).toHaveBeenCalledTimes(2);
});
