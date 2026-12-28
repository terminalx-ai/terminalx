// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const registry = read("./settingsRegistry.tsx");

/** The one control of each row, and the file that draws it. */
const ROWS: [file: string, setting: string][] = [
  ["./GitSettingsTab.tsx", "git.treatOptionalChecksAsBlocking"],
  ["./GitSettingsTab.tsx", "git.showAutomergeButton"],
  ["./GitSettingsTab.tsx", "git.allowSessionsToMergePrs"],
  ["./GitSettingsTab.tsx", "git.useStackedPrs"],
  ["./McpGatewaySettings.tsx", "mcp.gatewayMode"],
  ["./McpGatewaySettings.tsx", "mcp.gatewayEndpointUrl"],
  ["./McpGatewaySettings.tsx", "mcp.gatewayServerName"],
  ["./McpGatewaySettings.tsx", "mcp.gatewayDefaultProfile"],
  ["./OrchestratorSettings.tsx", "swarm.defaultWorkers"],
  ["./OrchestratorSettings.tsx", "swarm.coordinatorModel"],
  ["./OrchestratorSettings.tsx", "swarm.workerModel"],
  ["./OrchestratorSettings.tsx", "swarm.defaultTarget"],
  ["./PortForwardingSettings.tsx", "integrations.portForwardingStrategy"],
  ["./AboutUpdateSection.tsx", "about.updates"],
  ["./SecuritySandboxSettings.tsx", "securitySandbox.enforcement"],
];

it.each(ROWS)("%s names the control of %s as the row reads", (file, setting) => {
  const title = new RegExp(`id: "${setting.replace(".", "\\.")}"[^\\n]*?title: "([^"]+)"`).exec(registry)![1];
  const row = read(file).split(`setting="${setting}"`)[1];
  expect(/(?:aria-)?label="([^"]+)"/.exec(row)![1]).toBe(title);
});
