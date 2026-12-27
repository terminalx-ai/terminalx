import { fireEvent, screen } from "@testing-library/react";

/** Open one named fold of a Settings page, as a person does; an open one is left alone. */
export function openFold(name: string | RegExp) {
  const button = screen.getByRole("button", { name });
  if (button.getAttribute("aria-expanded") === "false") fireEvent.click(button);
}

/** Open every fold on the page, for a test about the rows inside them rather than the folds. */
export function openFolds() {
  for (const fold of document.querySelectorAll<HTMLElement>('[data-settings-fold="closed"]')) fireEvent.click(fold.querySelector("button")!);
}

const agentLine = (id: string) => document.querySelector<HTMLElement>(`[data-harness-row="${id}"]`);

/** Open an agent's details on the Agents page. Agents that are not installed wait in their own fold. */
export function openAgent(id: string) {
  openFolds();
  const line = agentLine(id)!;
  if (line.getAttribute("aria-expanded") === "false") fireEvent.click(line);
}

/** The details of the agent that is open now. */
export const agentDetails = () => document.getElementById(document.querySelector('[data-harness-row][aria-expanded="true"]')!.getAttribute("aria-controls")!)!;
