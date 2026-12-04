import { useApp } from "./AppProvider";
import { hostWords, type HostWords } from "./host-wording";

// The words themselves need no app: `host-wording` holds them, for code that runs without one.
export { botsOffDetail, hostWords, type HostWords } from "./host-wording";

/** The words for the computer this phone is connected to, or would connect to. */
export function useHostWords(): HostWords {
  return hostWords(useApp().activeHost?.platform);
}
