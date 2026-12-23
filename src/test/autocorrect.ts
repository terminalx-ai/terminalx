import { expect } from "vitest";

/** Assert that a literal search/filter input disables spell check, autocorrect, autocapitalize, and autocomplete. */
export function expectNoAutocorrect(input: Element) {
  expect(input.getAttribute("spellcheck")).toBe("false");
  expect(input.getAttribute("autocorrect")).toBe("off");
  expect(input.getAttribute("autocapitalize")).toBe("off");
  expect(input.getAttribute("autocomplete")).toBe("off");
}
