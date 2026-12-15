import { fireEvent, screen, waitFor } from "@testing-library/react";

type Section = "Agent" | "Model" | "Effort" | "Account";

/**
 * Open the shared launch picker (P8) from the part of its pill titled
 * `section`, then that section's submenu, and return the submenu.
 */
export async function openPickerSection(section: Section, prefix = "session-agent"): Promise<HTMLElement> {
  fireEvent.click(screen.getByTitle(section));
  const trigger = await screen.findByTestId(`${prefix}-${section.toLowerCase()}`);
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  return waitFor(() => {
    const menu = document.querySelector<HTMLElement>(`[role="menu"][aria-labelledby="${trigger.id}"]`);
    if (!menu) throw new Error(`the ${section} submenu is not open`);
    return menu;
  });
}
