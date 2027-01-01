import { expect, it } from "vitest";
import { cn } from "./cn";

it("lets a role override a size independently of colour and emphasis", () => {
  expect(cn("text-xs font-medium text-faint", "text-body text-foreground")).toBe("font-medium text-body text-foreground");
  expect(cn("text-support text-muted-foreground", "text-code")).toBe("text-muted-foreground text-code");
});
