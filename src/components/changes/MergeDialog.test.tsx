import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MergeButton } from "./MergeDialog";

type Props = Parameters<typeof MergeButton>[0];

const pr = { number: 3, url: "https://example.test/acme/app/pull/3", base: "main", headSha: "a111111aaaa", disabled: false, working: false, archive: null, canDeleteBranch: false };
const entry = (number: number, headSha: string) => ({ number, headSha });
const two = [entry(3, "a111111aaaa"), entry(4, "b222222bbbb")];

beforeEach(() => localStorage.clear());
afterEach(cleanup);

/** The dialog, opened on `first`; `update` is what a refresh of the panel hands it. */
function opened(first: Partial<Props> = {}) {
  const merge = vi.fn();
  const stack = vi.fn();
  const ui = (props: Partial<Props> = {}) => <TooltipProvider><MergeButton {...pr} onMerge={merge} {...first} {...props} /></TooltipProvider>;
  const view = render(ui());
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  const dialog = () => within(screen.getByTestId("merge-dialog"));
  return {
    merge, stack, dialog,
    update: (props: Partial<Props>) => view.rerender(ui(props)),
    confirm: () => dialog().getByRole("button", { name: /^(Squash and merge|Rebase and merge|Merge)$/ }),
  };
}

it("sends the commit the dialog showed when it was opened", () => {
  const t = opened();
  fireEvent.click(t.confirm());
  expect(t.merge).toHaveBeenCalledWith("squash", { archive: false, deleteBranch: false }, { number: 3, headSha: "a111111aaaa" });
});

it("stays open while the panel only reads GitHub again, and merges nothing meanwhile", () => {
  const t = opened();
  fireEvent.click(screen.getByRole("radio", { name: /Rebase/ }));
  t.update({ disabled: true });
  fireEvent.click(t.confirm());
  expect(t.merge).not.toHaveBeenCalled();
  t.update({ disabled: false });
  // What was picked before the look is still picked, and nothing has to be agreed to again.
  expect(screen.queryByTestId("merge-changed")).toBeNull();
  fireEvent.click(t.confirm());
  expect(t.merge).toHaveBeenCalledWith("rebase", expect.anything(), { number: 3, headSha: "a111111aaaa" });
});

it("merges nothing while the pull request cannot be merged, and says why", () => {
  const t = opened();
  t.update({ disabled: true, blocked: "Checks failing" });
  expect(t.dialog().getByRole("status").textContent).toContain("Checks failing");
  fireEvent.click(t.confirm());
  expect(t.merge).not.toHaveBeenCalled();
});

it("says that new commits were pushed, and merges them only once they were looked at", () => {
  const t = opened();
  t.update({ headSha: "c333333cccc" });
  // The dialog still shows what was asked about, beside what changed.
  expect(screen.getByTestId("merge-head-pin").textContent).toContain("a111111");
  expect(screen.getByTestId("merge-changed").textContent).toContain("New commits were pushed");
  expect(screen.getByTestId("merge-changed").textContent).toContain("c333333");
  fireEvent.click(t.confirm());
  expect(t.merge).not.toHaveBeenCalled();

  fireEvent.click(t.dialog().getByRole("button", { name: "Show how it is now" }));
  expect(screen.queryByTestId("merge-changed")).toBeNull();
  expect(screen.getByTestId("merge-head-pin").textContent).toContain("c333333");
  // Looking is not merging.
  expect(t.merge).not.toHaveBeenCalled();
  fireEvent.click(t.confirm());
  expect(t.merge).toHaveBeenCalledWith("squash", expect.anything(), { number: 3, headSha: "c333333cccc" });
});

it("asks again when the branch it goes into changed", () => {
  const t = opened();
  t.update({ base: "release" });
  expect(t.dialog().getByRole("heading").textContent).toBe("Merge #3 into main?");
  expect(screen.getByTestId("merge-changed").textContent).toContain("release");
  fireEvent.click(t.confirm());
  expect(t.merge).not.toHaveBeenCalled();
});

it("never sends a method the repository no longer allows", () => {
  const t = opened();
  fireEvent.click(screen.getByRole("radio", { name: /Rebase/ }));
  t.update({ methods: { merge: true, squash: true, rebase: false, default: null } });
  expect(screen.getByTestId("merge-changed").textContent).toContain("Rebase and merge is no longer allowed");
  fireEvent.click(t.confirm());
  expect(t.merge).not.toHaveBeenCalled();
  // The way on is to choose another one, which the keyboard can still reach.
  const radios = screen.getAllByRole("radio");
  expect(radios.some((radio) => radio.tabIndex === 0)).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: /Squash/ }));
  fireEvent.click(t.confirm());
  expect(t.merge).toHaveBeenCalledWith("squash", expect.anything(), expect.anything());
});

it("keeps the method that was shown when the repository's own answer comes later", () => {
  const t = opened();
  expect(screen.getByRole("radio", { name: /Squash/ }).getAttribute("aria-checked")).toBe("true");
  t.update({ methods: { merge: true, squash: true, rebase: true, default: "MERGE" } });
  fireEvent.click(t.confirm());
  expect(t.merge).toHaveBeenCalledWith("squash", expect.anything(), expect.anything());
});

it.each([
  ["another pull request joined it", { rootBase: "main", entries: [...two, entry(5, "d444444dddd")] }, "#3, #4, #5"],
  ["one of them has new commits", { rootBase: "main", entries: [two[0]!, entry(4, "e555555eeee")] }, "#4"],
  ["their order changed", { rootBase: "main", entries: [two[1]!, two[0]!] }, "#4, #3"],
  ["it goes into another branch", { rootBase: "release", entries: two }, "release"],
  ["it is no stack any more", null, "stack"],
])("merges no stack that is not the one shown: %s", (_name, next, said) => {
  const t = opened();
  cleanup();
  const again = opened({ stack: { rootBase: "main", entries: two, onMergeStack: t.stack } });
  again.update({ stack: next && { ...next, onMergeStack: t.stack } });
  expect(screen.getByTestId("merge-changed").textContent).toContain(said);
  fireEvent.click(screen.getByTestId("merge-stack-item"));
  fireEvent.click(again.confirm());
  expect(t.stack).not.toHaveBeenCalled();
  expect(again.merge).not.toHaveBeenCalled();
});

it("sends the stack that was shown, in its order, and not while the panel is busy", () => {
  const onMergeStack = vi.fn();
  const t = opened({ stack: { rootBase: "main", entries: two, onMergeStack } });
  t.update({ disabled: true });
  fireEvent.click(screen.getByTestId("merge-stack-item"));
  expect(onMergeStack).not.toHaveBeenCalled();
  // The same stack read again is a new list with the same pull requests in it.
  t.update({ stack: { rootBase: "main", entries: two.map((item) => ({ ...item })), onMergeStack } });
  fireEvent.click(screen.getByTestId("merge-stack-item"));
  expect(onMergeStack).toHaveBeenCalledTimes(1);
  expect(onMergeStack.mock.calls[0]!.slice(0, 1)).toEqual(["squash"]);
  expect(onMergeStack.mock.calls[0]!.at(-1)).toEqual({ rootBase: "main", entries: two });
});

it("takes what was ticked along when the whole stack is merged, and says what that means there", () => {
  const onMergeStack = vi.fn();
  const t = opened({ archive: false, canDeleteBranch: true, stack: { rootBase: "main", entries: two, onMergeStack } });
  expect(screen.getByTestId("merge-stack-choices").textContent).toContain("only the branch of #3");
  fireEvent.click(t.dialog().getByRole("checkbox", { name: "Archive this session after merge" }));
  fireEvent.click(t.dialog().getByRole("checkbox", { name: "Delete the branch after merge" }));
  fireEvent.click(screen.getByTestId("merge-stack-item"));
  expect(onMergeStack).toHaveBeenCalledWith("squash", { archive: true, deleteBranch: true }, { rootBase: "main", entries: two });
});

it("merges once when the button is pressed twice, and not at all after Cancel", () => {
  const t = opened();
  const confirm = t.confirm();
  act(() => { confirm.click(); confirm.click(); });
  expect(t.merge).toHaveBeenCalledTimes(1);
  cleanup();

  const again = opened();
  const late = again.confirm();
  act(() => { again.dialog().getByRole("button", { name: "Cancel" }).click(); late.click(); });
  expect(again.merge).not.toHaveBeenCalled();
});

it("does not take a held Enter, which opened the dialog, as the answer", () => {
  const t = opened();
  expect(fireEvent.keyDown(t.confirm(), { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(t.confirm(), { key: "Enter" })).toBe(true);
});
