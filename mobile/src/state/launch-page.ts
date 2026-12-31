/** Whether the app, just opened, goes to what needs the person rather than staying on the list of computers. */
export function opensOnDesk({ pathname, remembersComputer, fromNotification, held }: {
  /** Where the app is now: "/" is the list of computers, where a launch with nothing to open ends up. */
  pathname: string;
  /** It goes on with the computer it was last connected to, connected again already or not. */
  remembersComputer: boolean;
  /** A notification opened it, and leads to a page of its own. */
  fromNotification: boolean;
  /** A sign-in waits for an access code, which has the screen. */
  held: boolean;
}): boolean {
  return pathname === "/" && remembersComputer && !fromNotification && !held;
}
