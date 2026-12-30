import { render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { describe, expect, it, vi } from "vitest";

import { lazyView } from "./lazyView";

const Page = ({ name }: { name: string }) => <p>{name}</p>;
const shown = (View: ReturnType<typeof lazyView<typeof Page>>) => render(<Suspense fallback={<i>loading</i>}><View name="Kestrel" /></Suspense>);

describe("lazyView", () => {
  it("draws a view that was loaded ahead at once, with no placeholder before it", async () => {
    const View = lazyView(() => Promise.resolve({ default: Page }));
    await View.preload();
    shown(View);
    // Nothing is awaited here: the first pass has it.
    expect(screen.getByText("Kestrel")).toBeTruthy();
    expect(screen.queryByText("loading")).toBeNull();
  });

  it("shows the placeholder, then the view, when nobody loaded it ahead", async () => {
    const load = vi.fn(() => Promise.resolve({ default: Page }));
    shown(lazyView(load));
    expect(screen.getByText("loading")).toBeTruthy();
    expect(await screen.findByText("Kestrel")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks again at its first use when loading ahead failed", async () => {
    const load = vi.fn(() => Promise.resolve({ default: Page })).mockRejectedValueOnce(new Error("offline"));
    const View = lazyView(load);
    await expect(View.preload()).rejects.toThrow("offline");
    shown(View);
    expect(await screen.findByText("Kestrel")).toBeTruthy();
  });
});
