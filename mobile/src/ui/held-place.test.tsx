// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stage } from "./testing/kit";
import { useHeldPlace } from "./held-place";

const page = stage();
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const last: { touches: ReturnType<typeof useHeldPlace>["touches"] | null } = { touches: null };
let drawn = 0;
function Place({ wanted }: { wanted: boolean }) {
  drawn++;
  const { placed, touches } = useHeldPlace(wanted, 1_500);
  last.touches = touches;
  return <b>{placed ? "header" : "floating"}</b>;
}
const fingers = (count: number) => act(async () => { last.touches!.onTouchStart({ nativeEvent: { touches: Array(count).fill(0) } }); });
const where = () => page.container.textContent;

it("goes to its place as soon as it is wanted there, and back only when what it made room for has gone", async () => {
  await page.show(<Place wanted={false} />);
  await page.show(<Place wanted />);
  await pass(0);
  expect(where()).toBe("header");
  await page.show(<Place wanted={false} />);
  await pass(1_400);
  expect(where()).toBe("header");
  await pass(200);
  expect(where()).toBe("floating");
});

it("draws nothing again for a touch", async () => {
  await page.show(<Place wanted />);
  const before = drawn;
  await fingers(1);
  await fingers(0);
  await pass(5_000);
  expect(drawn).toBe(before);
});

it("does not move while a finger is down, and moves once the last one is up", async () => {
  await page.show(<Place wanted={false} />);
  await fingers(2);
  await page.show(<Place wanted />);
  await pass(5_000);
  expect(where()).toBe("floating");
  await fingers(1);
  await pass(5_000);
  expect(where()).toBe("floating");
  await act(async () => { last.touches!.onTouchEnd({ nativeEvent: { touches: [] } }); });
  await pass(0);
  expect(where()).toBe("header");
});
