import { createContext } from "react";

/** A tap asks this conversation's paired host. Never open its paths on the phone. */
export const MediaLinkContext = createContext<((path: string) => void) | null>(null);
