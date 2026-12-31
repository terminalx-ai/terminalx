// A cloud workspace runtime for WebKit layout checks, loaded after
// `tauri-stub.js` when the fixture has `session`: one shared workspace with one
// session, a long transcript, and a runtime that answers the workspace RPC the
// way `SessionView.cloud.test.tsx`'s FakeRuntime does. `window.__PW_RUNTIME__`
// drives it from the test: another person's turn, a permission request, a
// terminal someone else opened.
(() => {
  const stub = window.__PW_STUB__;
  const f = stub.fixture.session;
  if (!f) return;
  const ORG = "org-a";
  const WS = "w1";
  const SESSION = "s1";
  const TAB = "t1";
  const CONNECTION = "conn-1";
  const now = Date.now();
  const at = new Date(now).toISOString();
  const role = f.role ?? "manager";
  const you = { userId: "u-you", role, canApprove: role === "manager" || !!f.canApprove };
  const authority = role === "manager" ? "manage" : "participate";
  const title = f.title ?? "echo:hello from Alice";

  const workspace = {
    workspace: { id: WS, orgId: ORG, name: "share-demo", provider: "local-docker", state: "ready", accessMode: "organization", createdAt: 1, updatedAt: now, releaseDisposition: null, repositories: [], authority, you: { role, canApprove: you.canApprove }, sharedWith: 1 },
    latestOperation: null,
  };
  const tab = { id: TAB, harness: "claude", title: "Echo:hello from Alice", model: "", permissionMode: "default", status: "idle", created: at, modified: at };
  // The session holds two finished turns, so the runtime's list says when its
  // last message was: since PRO-180 a chat without one is "Not started".
  const session = { id: SESSION, projectPath: "/w", cwd: "/w", title, branch: f.branch ?? null, created: at, modified: at, lastMessageAt: at, archived: false, pinned: !!f.pinned, tabs: [tab], activeTab: TAB };
  const capabilities = ["pty/1", ...(f.sessionTerminals === false ? [] : ["pty/2"]), "fs/1", "git/1", "session/1", "session/2", "keys/1", "agents/1", "collab/1", ...(f.agentTerminal ? ["agent-pty/1"] : [])];
  // `f.transfer`: the runtime offers Move to this Mac (PRO-217) and answers its preview; `f.uncommittedFiles` is what it says stays behind.
  if (f.transfer) capabilities.push("workspace-transfer/3");
  // `f.handoff`: the runtime opens another agent's tab with its first prompt (`handoff/1`, #1327), and runs Codex too.
  if (f.handoff) capabilities.push("handoff/1");
  if (f.manualStatus) {
    session.manualStatus = f.manualStatus;
    capabilities.push("session-status/1");
  }
  const catalog = { version: 1, createMemory: {}, orgs: { [ORG]: { workspaces: [workspace], repositories: [], quota: { used: 1, limit: 3 }, fetchedAt: now, sessions: { [WS]: { sessions: [session], capabilities, at: now } } } } };
  const org = { id: ORG, name: "Local E2E", role: role === "manager" ? "owner" : "member", isPersonal: false, cloud: { enabled: true, flags: {} } };

  let seq = 0;
  const events = [];
  const event = (payload) => ({ id: `e${++seq}`, seq, sessionId: SESSION, tabId: TAB, harness: "claude", ts: new Date(now + seq).toISOString(), payload });
  const turn = (prompt, lines) => {
    events.push(event({ type: "user_message", text: prompt, queued: false }), event({ type: "turn_started" }));
    for (const line of lines) events.push(event({ type: "assistant_text", text: line }));
    events.push(event({ type: "turn_completed", status: "ok", authFailed: false, durationMs: 1000 }));
  };
  const lines = f.lines ?? 25;
  turn("echo:hello from Alice", ["hello from Alice"]);
  turn(`slow:${lines}:1500`, Array.from({ length: lines }, (_, i) => `chunk ${i + 1} of ${lines}`));
  // `f.usageLimit`: one more turn, which the provider refused at its usage limit, resetting at `resetsAt` (PRO-200).
  if (f.usageLimit) {
    events.push(event({ type: "user_message", text: "Add the retry to the uploader", queued: false }), event({ type: "turn_started" }));
    events.push(event({ type: "rate_limited", status: "rejected", resetsAt: f.usageLimit.resetsAt, window: "five_hour" }));
    events.push(event({ type: "turn_completed", status: "error", authFailed: false, durationMs: 1000 }), event({ type: "recovery", kind: "usage_limit" }));
  }

  // `f.handoff`: tabs another agent was added in, each with its own events, and what the app asked for.
  const added = [];
  const asked = [];
  const closed = new Set();
  const addTab = ({ agent, model = "", prompt }) => {
    const tabId = `t${added.length + 2}`;
    const own = (n, payload) => ({ id: `${tabId}-e${n}`, seq: n, sessionId: SESSION, tabId, harness: agent, ts: new Date(now + seq + n).toISOString(), payload });
    const said = prompt ? [{ type: "user_message", text: prompt, queued: false }, { type: "turn_started" }, { type: "assistant_text", text: "I have the history. What next?" }, { type: "turn_completed", status: "ok", authFailed: false, durationMs: 1000 }] : [];
    const info = { ...tabInfo(), tabId, title: tab.title, harness: agent, model, status: "idle", lastSeq: said.length, hasMessages: said.length > 0 };
    added.push({ info, events: said.map((payload, i) => own(i + 1, payload)) });
    return info;
  };
  const tabs = () => [tabInfo(), ...added.map((entry) => entry.info)].filter((info) => !closed.has(info.tabId));

  const outbox = (f.outbox ?? []).map((entry, i) => ({ clientCommandId: `c${i + 1}`, tabId: TAB, kind: "send", state: "rejected", createdAt: now - 1000 + i, updatedAt: now - 1000 + i, ...entry }));
  let status = "idle";
  // What the agent asks and nobody has answered, and every live command this window sent about it.
  let waitingFor = [];
  const commands = [];
  const settle = (kind) => {
    waitingFor = [];
    setTimeout(() => setStatus(kind === "permission-decision" ? "in_progress" : "idle"), 0);
  };
  // `model` and `permissionMode`: what the composer's pickers read (their labels decide how wide its toolbar wants to be).
  // `tabProcess`: what the runtime says of the agent's process; a chat agent on an older one reads "exited" while it works.
  // `signIn`: the tab's agent has no way to sign in (PRO-78), and the tab says so.
  const tabInfo = () => ({ sessionId: SESSION, tabId: TAB, title: tab.title, harness: "claude", model: f.model ?? "", effort: null, permissionMode: f.permissionMode ?? "default", status, process: f.tabProcess ?? "running", pendingPermissions: waitingFor, followUps: [], lastSeq: seq, created: at, modified: at, ...(f.signIn ? { signIn: f.signIn } : {}), ...(f.login ? { login: f.login } : {}) });
  // `f.continued`: another agent already went on from the tab with this handoff, and the tab was closed since.
  if (f.continued) {
    addTab({ agent: "codex", model: "gpt-5.4", prompt: f.continued });
    closed.add(TAB);
  }
  const terminals = [];
  const terminal = (sessionId) => ({ ptyId: `p${terminals.length + 1}`, number: terminals.length + 1, epoch: "e1", pid: 100 + terminals.length, cwd: "/w", cols: 80, rows: 24, createdAt: now, offset: 0, exited: false, exitCode: null, control: "none", controllerId: null, ...(sessionId ? { sessionId } : {}) });
  const notes = [];
  const subscriptions = new Map();
  let subscription = 0;
  let connected = false;

  const deliver = (message) => setTimeout(() => connected && stub.emit("cloud_remote_event", { kind: "message", connectionId: CONNECTION, message }), 0);
  const notify = (name, params) => deliver({ event: name, params });
  const toSessionSubscribers = (name, params) => {
    for (const [id, kind] of subscriptions) if (kind === "session") notify(name, { subscriptionId: id, ...params });
  };
  const setStatus = (next) => {
    status = next;
    toSessionSubscribers("session.status", { sessionId: SESSION, tabId: TAB, status });
    notify("session.tabs", { tabs: [tabInfo()] });
  };
  const push = (payload) => {
    const next = event(payload);
    events.push(next);
    toSessionSubscribers("session.event", { cursor: `1:${next.seq}`, event: next });
  };

  const answer = (frame) => {
    const params = frame.params ?? {};
    const ok = (result) => ({ id: frame.id, ok: true, result });
    switch (frame.method) {
      case "session.tabs":
        return ok({ tabs: tabs() });
      case "session.handoff":
      case "session.addTab": {
        if (!f.handoff) return { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
        asked.push({ method: frame.method, ...params });
        const info = addTab(params);
        return ok({ sessionId: SESSION, tabId: info.tabId, session, tab: info, startError: null });
      }
      case "session.close":
        if (!f.handoff) return { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
        asked.push({ method: frame.method, ...params });
        closed.add(params.tabId);
        return ok({ sessionId: SESSION });
      case "session.list":
        return ok({ sessions: [session] });
      case "session.update":
        if (authority !== "manage" || !capabilities.includes("session-status/1") || params.sessionId !== SESSION) return { id: frame.id, ok: false, error: { code: "forbidden", message: "Status update refused" } };
        session.manualStatus = params.manualStatus;
        notify("session.sessions", { sessions: [session] });
        return ok({ session });
      case "session.subscribe": {
        const id = `sub-${++subscription}`;
        subscriptions.set(id, "session");
        const other = added.find((entry) => entry.info.tabId === params.tabId);
        if (other) return ok({ subscriptionId: id, events: other.events.map((entry) => ({ cursor: `1:${entry.seq}`, event: entry })), cursor: `1:${other.events.length}` });
        return ok({ subscriptionId: id, events: events.map((entry) => ({ cursor: `1:${entry.seq}`, event: entry })), cursor: `1:${seq}` });
      }
      case "session.unsubscribe":
      case "pty.detach":
      case "fs.unwatch":
        subscriptions.delete(params.subscriptionId);
        return ok({});
      case "session.nudge":
      case "session.markRead":
      case "presence.update":
      case "lease.release":
        return ok({});
      case "collab.state":
        return ok({ you: { ...you, listed: true }, participants: [{ ...you, surfaces: 1, tabId: TAB, activity: "viewing", since: now },
          // `teammate`: Alice is there too, so a manager has the bar that says who drives, with its Notes.
          ...(f.teammate ? [{ userId: "u-alice", role: "driver", canApprove: false, surfaces: 1, tabId: TAB, activity: "viewing", since: now }] : [])], leases: [] });
      case "notes.list":
        return ok({ notes: notes.filter((note) => note.tabId === params.tabId), more: false });
      case "notes.post": {
        const note = { id: `n${notes.length + 1}`, tabId: params.tabId, authorId: you.userId, text: params.text, createdAt: Date.now() };
        notes.push(note);
        return ok({ note });
      }
      case "lease.acquire":
      case "lease.takeOver":
        return ok({ lease: { tabId: params.tabId, holderId: you.userId, acquiredAt: Date.now(), expiresAt: Date.now() + 120_000 } });
      case "runtime.agents":
        return ok({ agents: [{ id: "claude", name: "Claude Code", caps: {}, models: [], modes: [], defaultMode: "default" },
          ...(f.handoff ? [{ id: "codex", name: "Codex", caps: {}, models: [], modes: [], defaultMode: "default" }] : [])] });
      case "session.handoffContext":
        return ok({ sessionId: SESSION, tabId: params.tabId, title: tab.title, provider: "claude", providerSessionId: "conv-1", cwd: "/w", sourceActive: false,
          transcriptPath: "/home/tx/.claude/projects/w/conv-1.jsonl", fullUnavailableReason: null, lastPrompt: "Add the retry to the uploader", lastUpdate: "chunk 6 of 6", partialCapture: null });
      case "pty.list":
        return ok({ epoch: "e1", terminals });
      case "pty.create": {
        const created = { ...terminal(params.sessionId), control: "you", controllerId: you.userId };
        terminals.push(created);
        return ok(created);
      }
      case "pty.attach": {
        const id = `sub-${++subscription}`;
        subscriptions.set(id, "pty");
        const found = terminals.find((entry) => entry.ptyId === params.ptyId);
        return found ? ok({ subscriptionId: id, ...found, data: "", truncated: false }) : { id: frame.id, ok: false, error: { code: "not_found", message: "no such terminal" } };
      }
      case "transfer.preview":
        return f.transfer ? ok({ branch: "raccoon/org-event-channel", commit: "a".repeat(40), commits: 2, hasRemoteBase: false,
          uncommittedFiles: f.uncommittedFiles ?? 0, messages: 214, harness: "claude", title }) : { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
      case "git.repositories":
        return ok({ repositories: [] });
      case "fs.list":
        return ok({ path: "", entries: [] });
      case "fs.watch": {
        const id = `sub-${++subscription}`;
        subscriptions.set(id, "fs");
        return ok({ subscriptionId: id });
      }
      default:
        return { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
    }
  };

  Object.assign(stub.answers, {
    // `f.readiness`: the Phase 2 readiness keys the account service gives the organization.
    account_status: { state: "signed-in", identity: { name: "You", email: "you@example.com", organization: org.name, organizationId: ORG }, expiresAt: null, lastError: null, context: { scope: "s", revision: "s:1" }, organizations: [org], ...(f.readiness ? { phase2Readiness: { [ORG]: f.readiness } } : {}) },
    // `f.agentLogins`: the organization's agent logins, as an owner or admin lists them.
    ...(f.agentLogins ? { cloud_agent_logins: { credentials: f.agentLogins } } : {}),
    cloud_catalog_load: catalog,
    cloud_workspaces: { workspaces: [workspace], quota: { used: 1, limit: 3 } },
    cloud_workspace_shares: { shares: [], you: { role, canApprove: you.canApprove } },
    cloud_agent_cache_save: null,
    // `f.outbox`: commands the runtime settled, such as the refusals a plain driver gets (PRO-88).
    cloud_agent_outbox_sync: () => outbox,
    cloud_agent_outbox: () => outbox,
    // A stop or an answer the reader sends: kept for the test, and taken by the agent at once.
    cloud_agent_enqueue: ({ kind, payload, ...rest }) => {
      commands.push({ kind, payload });
      settle(kind);
      return { clientCommandId: `sent-${commands.length}`, tabId: rest.tabId ?? TAB, kind, state: "applied", createdAt: Date.now(), updatedAt: Date.now(), payload };
    },
    cloud_agent_checkpoint: null,
    git_identity: { name: "You", email: "you@example.com" },
    cloud_remote_attach: () => {
      setTimeout(() => {
        connected = true;
        stub.emit("cloud_remote_event", { kind: "state", connectionId: CONNECTION, state: { state: "connected", runtimeGeneration: 1, runtimeEpoch: "e1", runtimeVersion: "0.3.0", capabilities, authority, you: { ...you, listed: true } } });
      }, 0);
      return CONNECTION;
    },
    cloud_remote_send: ({ frame }) => {
      // `f.replayDelayMs`: the replay of a session is slow to come (a second person opening it).
      if (frame.method === "session.subscribe" && f.replayDelayMs) setTimeout(() => deliver(answer(frame)), f.replayDelayMs);
      else deliver(answer(frame));
      return true;
    },
    cloud_remote_activate: null,
    cloud_remote_detach: null,
  });

  window.__PW_RUNTIME__ = {
    commands,
    sessionTitle: title,
    /** The tabs the app asked this runtime to hand over to, add or close, in order (`f.handoff`). */
    asked,
    /** Another person starts a turn. */
    prompt(text) {
      push({ type: "user_message", text, queued: false });
      push({ type: "turn_started" });
      setStatus("in_progress");
    },
    /** The running turn says one more line. */
    chunk(text) {
      push({ type: "assistant_text", text });
    },
    /** The running turn asks for permission. */
    ask() {
      const requestId = `req-${seq}`;
      waitingFor = [{ requestId, toolName: "Bash", input: { command: "touch /tmp/asked" }, options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }] }];
      push({ type: "permission_requested", requestId, toolUseId: `tool-${seq}`, toolName: "Bash", input: { command: "touch /tmp/asked" }, options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }] });
      setStatus("waiting");
    },
    /** The runtime restarts under the running turn: it says so in the chat, and reports the tab as waiting. With
     * `goesOnInMs` the chat goes on by itself then, and its list of sessions says when. */
    restart(goesOnInMs = null) {
      push({ type: "status", text: "The workspace runtime restarted and the agent process running this turn ended. Its saved conversation resumes when you send the next message." });
      setStatus("waiting");
      if (goesOnInMs === null) return;
      Object.assign(tab, { status, goesOnAt: Date.now() + goesOnInMs });
      notify("session.sessions", { sessions: [session] });
    },
    /** Someone else opens a terminal: in this session (`pty/2`), or one that belongs to no session. */
    openTerminal(inSession = true) {
      const created = { ...terminal(inSession ? SESSION : null), control: "other", controllerId: "u-other" };
      terminals.push(created);
      return created.ptyId;
    },
  };
})();
