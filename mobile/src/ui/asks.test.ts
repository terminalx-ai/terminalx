import { expect, it } from "vitest";
import { askWords } from "./asks";

it("asks about a command and shows the command, not its field names", () => {
  expect(askWords({ toolName: "Bash", title: "Bash", input: { command: "git push", description: "Push the branch" } })).toEqual({ question: "Run this command?", subject: "git push", rest: null });
  expect(askWords({ toolName: "shell", input: { command: ["git", "push"] } }).subject).toBe("git push");
});

it("keeps everything else the call carries, so the card can show it", () => {
  const words = askWords({ toolName: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" } });
  expect(words).toEqual({ question: "Change this file?", subject: "src/a.ts", rest: { old_string: "a", new_string: "b" } });
});

it("names a server's tool in words, and uses the agent's own title for a tool it does not know", () => {
  expect(askWords({ toolName: "mcp__linear__create_issue", input: { title: "Bug" } })).toEqual({ question: "Use create issue from linear?", subject: null, rest: { title: "Bug" } });
  expect(askWords({ toolName: "deploy", title: "Deploy to production", input: undefined }).question).toBe("Deploy to production");
  expect(askWords({ toolName: "deploy", input: 3 })).toEqual({ question: "Use deploy?", subject: "3", rest: null });
});

it("still asks when the request says nothing about itself", () => {
  expect(askWords({ toolName: "", input: null })).toEqual({ question: "Permission request", subject: null, rest: null });
});

it("names every file of a call that only gives its locations, and keeps the locations", () => {
  const input = { locations: [{ path: "a.ts" }, { path: "b.ts", line: 2 }] };
  expect(askWords({ toolName: "edit", title: "Edit two files", input })).toEqual({ question: "Change this file?", subject: "a.ts\nb.ts", rest: input });
});

it("leaves out of the rest only the words shown as the agent's", () => {
  expect(askWords({ toolName: "Bash", input: { command: "ls", description: "List" } }).rest).toBeNull();
  expect(askWords({ toolName: "Bash", input: { command: "ls", description: "List", justification: "To look" } }).rest).toEqual({ description: "List", justification: "To look" });
  expect(askWords({ toolName: "Bash", input: { command: "ls", description: ["List"] } }).rest).toEqual({ description: ["List"] });
  expect(askWords({ toolName: "mcp__jira__create_issue", input: { description: "Body" } }).rest).toEqual({ description: "Body" });
});

it("asks about more access in plain words, says which, and keeps the request as it came", () => {
  const input = { justification: "Write the report", permissions: { network: { enabled: true } } };
  expect(askWords({ toolName: "request_permissions", title: "Use the network", input })).toEqual({ question: "Give the agent more access?", subject: "Use the network", rest: input });
});
