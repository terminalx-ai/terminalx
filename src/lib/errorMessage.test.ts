import { expect, it } from "vitest";
import { errorMessage } from "./api";

it("passes on what an error says, whatever kind of error it is", () => {
  expect([errorMessage("The machine is not connected"), errorMessage(new Error("No disk space")), errorMessage({ message: "No disk space" })]).toEqual(["The machine is not connected", "No disk space", "No disk space"]);
});

it("never shows a person an object: a refusal with only a code names the code, one with nothing says that", () => {
  // As the native side hands over a refusal of the cloud or of a machine.
  expect(errorMessage({ code: "machine_unknown", status: null, retryable: false })).toBe("Something went wrong (machine_unknown).");
  for (const silent of [{}, { message: "" }, { message: { deep: 1 } }, { code: 7 }, null, undefined]) expect(errorMessage(silent)).toBe("Something went wrong, and nothing says what.");
});
