/**
 * Left-sidebar dropdown menus open to the right of the sidebar (into the main area)
 * rather than dropping down over the sidebar rows. `DropdownMenuContent` already enables
 * collision avoidance, so Radix flips/shifts the menu back on screen at narrow viewports.
 */
export const SIDEBAR_MENU_PLACEMENT = { side: "right", align: "start" } as const;
