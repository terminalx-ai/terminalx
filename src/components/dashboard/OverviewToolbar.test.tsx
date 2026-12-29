import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FilterGroup, FilterMenu, OwnerItems } from "./OverviewToolbar";
import { DropdownMenuItem } from "@/components/ui/menu";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps the typing in people search when the mouse leaves it", async () => {
  render(<FilterMenu count={0} onClear={() => undefined}>
    <OwnerItems title="Whose session" filter={{
      people: Array.from({ length: 7 }, (_, index) => ({ id: String(index), name: `Person ${index}`, active: false })),
      selected: [], choose: () => undefined, saved: false,
    }} />
  </FilterMenu>);
  fireEvent.keyDown(screen.getByRole("button", { name: "Filter" }), { key: "ArrowDown" });
  const search = await screen.findByLabelText("Filter people");
  act(() => search.focus());
  fireEvent.pointerMove(search, { pointerType: "mouse" });
  fireEvent.pointerLeave(search, { pointerType: "mouse" });
  expect(document.activeElement).toBe(search);
});

it.each([1024, 480])("reaches people search and its results with the keyboard at width %s", async (width) => {
  vi.stubGlobal("innerWidth", width);
  const choose = vi.fn();
  render(<FilterMenu count={0} onClear={() => undefined}>
    <FilterGroup label="People" value="Anyone">
      <DropdownMenuItem>Everyone</DropdownMenuItem>
      <OwnerItems title="Whose session" filter={{
        people: Array.from({ length: 7 }, (_, index) => ({ id: String(index), name: `Person ${index}`, active: false })),
        selected: [], choose, saved: false,
      }} />
    </FilterGroup>
  </FilterMenu>);
  const trigger = screen.getByRole("button", { name: "Filter" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const people = await screen.findByRole("menuitem", { name: /People/ });
  await waitFor(() => expect(document.activeElement).toBe(people));
  fireEvent.keyDown(people, { key: width >= 544 ? "ArrowRight" : "Enter" });
  const everyone = await screen.findByRole("menuitem", { name: "Everyone" });
  if (width < 544) fireEvent.keyDown(people, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(everyone));
  fireEvent.keyDown(everyone, { key: "ArrowDown" });
  const search = screen.getByLabelText("Filter people");
  await waitFor(() => expect(document.activeElement).toBe(search));
  expect(fireEvent.keyDown(search, { key: " " })).toBe(true);
  fireEvent.change(search, { target: { value: "Person 3" } });
  expect(screen.queryByRole("menuitemcheckbox", { name: "Person 2" })).toBeNull();
  fireEvent.keyDown(search, { key: "ArrowDown" });
  const anyone = screen.getByRole("menuitemcheckbox", { name: "Anyone" });
  await waitFor(() => expect(document.activeElement).toBe(anyone));
  fireEvent.keyDown(anyone, { key: "ArrowUp" });
  await waitFor(() => expect(document.activeElement).toBe(search));
  fireEvent.keyDown(search, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(document.activeElement).toBe(everyone));
  fireEvent.keyDown(everyone, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(search));
  fireEvent.keyDown(search, { key: "Tab" });
  await waitFor(() => expect(document.activeElement).toBe(anyone));
  fireEvent.keyDown(anyone, { key: "ArrowDown" });
  const person = screen.getByRole("menuitemcheckbox", { name: "Person 3" });
  await waitFor(() => expect(document.activeElement).toBe(person));
  fireEvent.keyDown(person, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith(["3"]);
  fireEvent.keyDown(person, { key: "ArrowUp" });
  await waitFor(() => expect(document.activeElement).toBe(anyone));
  fireEvent.keyDown(anyone, { key: "ArrowUp" });
  await waitFor(() => expect(document.activeElement).toBe(search));
  fireEvent.keyDown(search, { key: "Escape" });
  await waitFor(() => expect(screen.queryByLabelText("Filter people")).toBeNull());
});
