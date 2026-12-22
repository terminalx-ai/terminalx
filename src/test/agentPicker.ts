import { fireEvent, screen, waitFor } from "@testing-library/react";

type Section = "Agent" | "Model" | "Effort" | "Account";

/**
 * Open the shared launch picker (P8) from the part of its pill titled
 * `section`, and return that section's pane (or open its submenu for Account).
 */
export async function openPickerSection(section: Section, prefix = "session-agent"): Promise<HTMLElement> {
  let node = screen.queryByTestId(`${prefix}-${section.toLowerCase()}`);
  if (!node) {
    fireEvent.click(screen.getByTitle(section));
    node = await screen.findByTestId(`${prefix}-${section.toLowerCase()}`);
  }
  if (node.getAttribute("aria-haspopup") === "menu") {
    fireEvent.keyDown(node, { key: "ArrowRight" });
    return waitFor(() => {
      const menu = document.querySelector<HTMLElement>(`[role="menu"][aria-labelledby="${node!.id}"]`);
      if (!menu) throw new Error(`the ${section} submenu is not open`);
      return menu;
    });
  }
  return node;
}
