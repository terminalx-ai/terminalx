import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Otherwise custom text sizes displace the colour in the same class list.
const twMerge = extendTailwindMerge({
  extend: { classGroups: { "font-size": [{ text: ["title", "heading", "body", "prose", "support", "code", "dense"] }] } },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
