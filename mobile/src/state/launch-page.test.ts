import { expect, it } from "vitest";
import { opensOnDesk } from "./launch-page";

const launch = { pathname: "/", remembersComputer: true, fromNotification: false, held: false };

it("opens on what needs the person when the phone remembers a computer", () => {
  expect(opensOnDesk(launch)).toBe(true);
});

it.each([["no computer to go on with", { remembersComputer: false }], ["a link's page", { pathname: "/session/a" }], ["a notification", { fromNotification: true }], ["a held sign-in", { held: true }]])("leaves %s where it leads", (_what, over) => {
  expect(opensOnDesk({ ...launch, ...over })).toBe(false);
});
