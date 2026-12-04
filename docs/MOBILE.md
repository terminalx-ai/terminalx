# Mobile companion integration plan

Status: Approved client-only plan

Date: 2026-09-03

Issue: [#7](https://github.com/terminalx-ai/raccoon/issues/7)

The TerminalX companion is an Expo client of the deployed TerminalX account,
pairing, relay, and runtime contracts. The paired computer remains the source
of truth for sessions and terminal state. The phone does not need a new hosted backend.

Operating one desktop from another reuses this pairing (host key, one-time code,
fingerprint, direct and relay routes) with a different scope and protocol; see
[MACHINES.md](./MACHINES.md). A Mac keeps one host key for phones and computers.

## Product boundary and app shell

**Contract:** `docs/reference/cloud-endpoints.md` § “Scope” and
`docs/reference/relay-server-contract.md` § “Topology”. **Server:**
`apps/api/src/app.ts` mounts `/v1/auth` and `/v1/account`; relay director and
cell entry points are implemented by
`apps/relay/src/director/director-server.ts` and
`apps/relay/src/cell/cell-server.ts`.

Version one is iOS-first and uses an Expo development build. The same app
also builds and runs on Android; see [mobile/README.md](../mobile/README.md).
It has four screens: Machines, Sessions, Session, and Settings. One computer
connection is active at a time, and switching is explicit. There is no phone-only session or
cloud copy of a transcript.

The Expo app renders native views over shared portable event/fold types. It does
not import desktop UI or Tauri APIs. Version one can discover and pair machines,
read existing sessions and tabs, render chat/transcript and terminal output,
post notes, promote a note, and send write-gated terminal input. It does not
create sessions, worktrees, terminals, files, commits, reviews, issues, or
automations, and it exposes no general-purpose host command surface.

## Mobile OAuth

**Contract:** `docs/reference/cloud-endpoints.md` §
“`login.terminalx.ai` / User-scoped authentication” and § “Conventions”.
**Server:** `apps/api/src/routes/cloudAuth.ts` implements
`GET /v1/auth/authorize` and `POST /v1/auth/session`, `/refresh`, and `/logout`
through `apps/api/src/controllers/desktop/authorize.ts` and
`apps/api/src/controllers/cloud/auth.ts`; accepted values are fixed in
`apps/api/src/lib/cloudAuthContract.ts`.

The app uses the registered client id `terminalx-mobile`, the exact redirect
URI `terminalx://auth/callback`, and scope
`openid profile email offline_access`. It opens the hosted authorize page in
the system authentication browser with fresh state, nonce, and PKCE S256
challenge. It accepts a callback only for that URI and matching state, then
exchanges the code with the original verifier, nonce, redirect URI, and client
id. The hosted page owns account creation and login method selection.

The app stores the returned `{accessToken, refreshToken, expiresAt, user}` in
Expo SecureStore. It refreshes once the expiry is within 60 seconds and keeps
refresh single-flight. Refresh `400`, `401`, or `403` signs out locally;
network errors and `5xx` keep the cached account in an offline state. Auth
requests have a 30-second deadline, use `redirect: error`, and never log codes,
verifiers, or tokens.

The Mac side independently uses the existing `terminalx-desktop` loopback PKCE
flow described in [ACCOUNTS.md](./ACCOUNTS.md). Mobile does not exchange a
mobile token for a desktop session or vice versa.

## Machine discovery and installation identity

**Contract:** `apps/api/docs/account-bound-host-pairing.md` § “Security
boundary” and § “Discovery and installation APIs”. **Server:**
`apps/api/src/app.ts` mounts `/v1/account`; host discovery, installation
listing, registration, logout, and revocation are handled by
`apps/api/src/controllers/accountPairing/account.ts`;
`apps/api/src/routes/desktop.ts` wires host bindings and heartbeats to
`apps/api/src/controllers/accountPairing/host.ts`.

On first sign-in the Expo app creates a P-256 signing key and random client
installation id in device secure storage. It registers the public JWK and exact
capability list with the P1363 ECDSA-SHA256 proof over the
`terminalx-client-installation-registration/v1` transcript. A stale cloud
session may require recent reauthentication; the app repeats registration after
reauth instead of treating a pending installation as trusted. A revoked id is
replaced, never recycled.

Machines displays the existing account directory. It treats a host as
automatically pairable only when its capabilities include the exact
`account-bound-host-pairing.v1` string and its 32-byte public key derives the
advertised 16-character host id. `live`, `unverifiable`, and `exited` are
rendered as distinct reachability states. Repository names, paths, session
lists, and terminal contents are not directory fields and are not requested.

A signed-in headless server with hosting enabled appears with a server icon
once it registers with the relay. Its Pair action opens the QR scanner. Run
`terminalx-serve pair --phone` on the server and approve in the terminal after
comparing fingerprints. The QR uses Relay when the server has registered and
supports nearby pairing when a direct listener is available.
The QR/code path also works without account discovery and uses the same
version-2 pairing-offer decoder. Explicit pairings remain on the phone when
its account signs out.

## Account-bound HPKE pairing

**Contract:** `apps/api/docs/account-bound-host-pairing.md` § “One-time
grant broker” and § “Revocation and generation fences”; the offer shape is in
`src/shared/mobile-relay-pairing-offer.ts`. **Server:** grant request, read,
consume, and revoke operations are handled by
`apps/api/src/controllers/accountPairing/account.ts`; host polling, envelope
publication/rejection, and revocation acknowledgement are wired by
`apps/api/src/routes/desktop.ts` to
`apps/api/src/controllers/accountPairing/host.ts`.

Tapping an eligible machine performs the deployed grant flow:

1. Create a fresh ephemeral X25519 keypair and nonce.
2. Sign the exact `terminalx-pairing-grant-request/v1` transcript for literal
   requested scope `mobile` with the installation key.
3. Create and poll the five-minute grant request.
4. Verify that the response names the selected host and key, then open the
   envelope with `HPKE-Base-X25519-HKDF-SHA256-ChaCha20Poly1305`, passing the
   returned associated-data bytes unchanged.
5. Validate that the decrypted version-2 offer's `publicKeyB64` matches the
   directory key byte-for-byte, persist the pairing, establish E2EE, and only
   then consume the grant.

The offer uses the existing fields and values: direct `endpoint`, fresh
`deviceToken`, pinned `publicKeyB64`, optional `pairedDeviceId`, scope `mobile`,
`identityMode: authenticate`, and an optional version-1 relay bundle with
`e2eeFraming: 2`. Partial failures revoke the grant and remove the partial host
record. The app never invents another scope, passes plaintext device tokens to
the account API, or reuses an HPKE private key.

## Direct networking, Local Network permission, and Tailscale

**Contract:** `docs/reference/relay-server-contract.md` § “Topology” and the
direct endpoint in `src/shared/mobile-relay-pairing-offer.ts`. **Server:** a
direct WebSocket has no hosted route; relay fallback begins at the director and
cell routes in `apps/relay/src/director/director-server.ts` and
`apps/relay/src/cell/cell-server.ts`.

The app tries the paired direct endpoint when the network makes it reachable
and falls back to relay when a relay bundle exists. Direct transport enters the
same E2EE and RPC pipeline as relay; it is not a lower-security mode. Both
paths terminate at the Mac's one runtime listener and one persistent host key,
not transport-specific listeners or identities.

The listener is bound where `machines.listen` says (PRO-487; docs/MACHINES.md,
"As built (PRO-487)"): no port under "Relay only", otherwise the Tailscale,
private or all addresses chosen. A pairing offer carries only addresses that
are bound, so with "Relay only" a phone pairs and connects through the relay.
A connection from a public source address is refused unless
`machines.allowPublic` is on, and one that is already open is closed when it
is turned off (PRO-495), whether the runtime or the window holds the port.

The iOS build includes `NSLocalNetworkUsageDescription`. The app requests Local
Network access just in time when the user pairs or connects to a LAN address,
explains why it is needed, and presents a Settings recovery action after denial.
It does not trigger the prompt merely by opening the app or viewing an
account-provided machine directory.

The Android build permits plain sockets so a phone can
reach a computer at its local IP address, and refuses them for TerminalX's own
servers. Only private, loopback, link-local and `.local` hosts are accepted as
a direct endpoint, and what crosses the socket is sealed end to end to the key
pinned at pairing (`mobile/plugins/security-hardening.js`).

Tailscale detection recognizes the full IPv4 CGNAT range `100.64.0.0/10`, not
all of `100.0.0.0/8`. A `*.ts.net` endpoint may also be described as Tailscale,
but the label is only a connection hint, never an authentication decision.
Address classification never weakens certificate, pairing-key, or E2EE checks.

## Relay director and cell client

**Contract:** `docs/reference/relay-server-contract.md` § “HTTP”, §
“WebSocket: phone leg”, § “Trust boundary”, and § “Lifecycle”. **Server:**
`POST /v1/resolve` and director moves are implemented by
`apps/relay/src/director/director-server.ts`; the phone leg
`/v1/connect/:relayHostId` is implemented by
`apps/relay/src/cell/cell-server.ts`.

The Expo transport sends the version-1 `relay-auth` frame first, using the
invite credential for the first connection and a resume token thereafter. It
accepts only the strict version-1 `relay-hello` response. If a director socket
returns `relay-moved`, the assignment epoch must be strictly newer. Resolve
sends `{v: 1, relayHostId, resumeToken}` in the body with no Authorization
header and accepts the strict returned placement.

The client keeps current and grace resume credentials during rotation, honors
`Retry-After`, and implements the existing relay close-code meanings. It uses a
single reconnect owner so foregrounding, reachability changes, direct probes,
lease rotation, and socket close cannot create parallel retry loops. When
direct transport recovers, it may upgrade without changing the logical RPC
session.

The relay is treated as a strictly ordered byte pipe after its first control
frame. An unexpected relay field is a fatal contract error; an in-band relay
status frame after attachment would be interpreted as application data and is
never accepted.

## E2EE framing v2 and runtime compatibility

**Contract:** `docs/reference/relay-server-contract.md` § “Trust boundary”,
`docs/reference/remote-wire-compatibility.md` §§ “Rule 1”–“Rule 3”, and
the concrete v2 contracts in `src/shared/mobile-e2ee-v2-contract.ts` and
`src/shared/mobile-e2ee-v2-framing.ts`. **Server:** the cell byte splice is in
`apps/relay/src/cell/cell-server.ts`; the hosted service does not terminate
application E2EE.

Direct and relay connections run the same v2 exchange. Mobile sends
`e2ee_hello` with its device-bound Curve25519 public key, a fresh nonce,
framing `[2]`, payload kinds `text` and `binary`, and the exact
`terminalx-mobile-e2ee`/mobile/desktop context. It verifies `e2ee_ready`, pins
the host key from the pairing offer, derives directional keys and session id,
and sends the device token and client capabilities only inside encrypted
`e2ee_auth`. It accepts RPC only after encrypted `e2ee_authenticated` confirms
the transcript hash.

Secretbox frames use a 24-byte nonce and bind session id, direction, payload
kind, and a strictly increasing uint64 counter. Missing, repeated, reordered,
or injected frames fail closed. The relay can see connection metadata and
handshake frames; it cannot see the device token, RPC, transcript, terminal,
or pairing payloads.

### Message size and fragments (#669)

The relay cell accepts at most 1 MiB per WebSocket message (its
`maxPayloadLength`) and closes both legs on a larger one; the Mac's pairing
socket accepts 10 MiB. Each side therefore sizes what it sends to the
connection's transport: on Relay one text frame carries about 765 KiB of
plaintext once sealing and base64 are counted. Transcript pages
(`session.sync`, `session.tail`) are held to one such frame.

A larger message crosses as fragments: binary E2EE frames, each sealed on its
own so the counter stays in order, carrying a 12 byte header (`0x66`, version
1, two zero bytes, the message length and the part's offset, both u32 little
endian) and that part of the UTF-8 JSON. One message's fragments are sent
back to back from offset 0, up to 10 MiB in all. Both ends must agree first:
right after authentication the phone calls
`transport.negotiate({fragments: 1})`, and a Mac that answers
`{fragments: 1}` reassembles requests and may fragment replies. A Mac from
before this refuses the method, and nothing is fragmented in either direction.

A message the connection cannot carry is never sent, because sending it would
close the connection and fail every request in flight. The phone refuses that
request with a message that names the limit. The Mac answers that request with
`message_too_large`, and drops a notification the phone can read again. An
event too large for a page on its own is sent alone. If even that is too large,
its longest strings are cut short with a note saying so; see
[mobile-incremental-sync.md](./mobile-incremental-sync.md).
Implementation: `src-tauri/src/pairing/wire.rs` and
`mobile/src/transport/wire.ts`.

The app keeps the deployed runtime protocol range and existing capability
names. Relevant checks include `account-bound-host-pairing.v1`,
`remote-runtime.shared-control.v1`, `terminal.binary-stream.v1`,
`terminal.multiplex.v1`, `terminal.query-reply-input.v1`,
`agent-message-attribution.v1`, `terminal.paired-parking.v1`,
`terminal.control-lease.v1`, and `session.workspace-access-events.v1`.
Absence means unsupported; the app never guesses support from app version.

## Sessions, chat, and tab-only RPC

**Contract:** `docs/reference/remote-wire-compatibility.md` § “Rule 1 — a
new optional JSON field on an existing frame is safe” and § “Rule 3 —
changing what the host publishes breaks old clients with no wire change”.
**Server:** session RPC is application ciphertext; it has no hosted API route
and is forwarded verbatim by `apps/relay/src/cell/cell-server.ts`.

After `session.authenticate`, Machines opens the selected computer, Sessions lists
only host-published session summaries, and Session subscribes to one session.
The app follows the existing method families for `session.status`,
`session.roster`, `presence.*`, `chat.*`, `session.tabs.*`, terminal
read/subscription methods, and the session-scoped steering methods documented
in [MULTIPLAYER.md](./MULTIPLAYER.md). Refusals are protocol data and render as
unavailable/forbidden states instead of falling through to broader RPC.

Opening a local tab acknowledges its read state through `session.markRead`.
Both viewer and driver pairings may acknowledge a tab: this clears its
`markedUnread` reminder and changes Completed to Idle, without starting an
agent, changing a working/waiting status, or updating activity time. The
reminder is shared with the desktop; a viewer reading it clears it there too.
The live device grant is checked for every acknowledgement.

### What the phone is offered (#730)

`sync.capabilities` names what the Mac can do beyond the first phone
protocol, and the phone hides every feature it does not name. Most of them
(`sendIds`, `sessionControls`, `sessionCreate`, `macSettings`, `terminal`) are
served by the Mac's background runtime (`terminalx-serve`), which outlives the
app and may be older than it. So the app names those only as far as the
runtime its phone connection reaches serves them: a runtime says so in its
status (`localRuntime.mobileFeatures`); one from before that is judged by its
version (0.2.22 serves all five; earlier releases none). A 0.2.21 runtime gets
the phone no Terminal view, session controls, new sessions or Mac settings,
and no `clientMessageId` on sends.

When the app attaches to another runtime (an update replaced it, or the
connection was re-established), it sends each phone
`{"method":"sync.capabilitiesChanged"}`. A phone connection admitted by the
previous attachment closes on it, and the phone reconnects; one on the new
attachment passes it on. Either way the phone reads `sync.capabilities`
again and shows or hides features without a restart. If the runtime still
refuses an operation it does not know, the phone says "TerminalX on your
computer needs updating or restarting to do this." in place of the runtime's
"Unsupported paired-device owner operation.", and the rest of the session
keeps working.

The TerminalX mobile API carries public `tabId` values only. It never stores,
accepts, or displays a PTY id, pane id, process handle, host path, or arbitrary
filesystem path. The Rust host resolves each tab id under the session lock and
rechecks that mapping at the point of use.

Chat notes remain distinct from agent messages. The Session screen's **Send
to agent** sends its text and attachments with `session.send`, and the message
shows once, as the prompt of the turn it starts; **Add worktree note** posts
with `chat.post` and sends nothing to the agent (#541). Promoting an existing
note uses `chat.promoteToAgent` and passes the multiplayer write gate. Once the
agent has the message, the host records `promotedTo: [{ tabId, seq }]` on the
note (one entry per tab, `seq` being the `UserMessage` it became), and the
phone leaves the note out of that tab's conversation. Phones before #541
posted and then promoted every message without that record; the phone hides
such a note when a prompt with the same text follows it within 30 seconds.

A host advertising `messageQueue: 1` serves the active tab’s queue through
`session.messageQueue`. It includes desktop-held follow-ups and paired-phone
messages waiting for the agent. A phone reads it when opening the chat,
reconnecting, or receiving `session.queueChanged`. Desktop edits and reorders
also arrive in the transcript. A delivered phone prompt carries the waiting
entry’s ID in `promptRequestId`, so identical messages remain distinct.

The phone learns that a send arrived only from the host's reply, and a
connection that drops first loses it even when the host has the message
(#675). So the phone gives each draft a `clientMessageId` (a UUID) the first
time it is sent, and sends the same draft again under the same id; any change
to where it goes, its text or its attachments makes it another message under a
new id, and a send that succeeds retires the id. The id is saved with the
draft, so a retry after the app was closed still carries it. A host that
reports `sendIds: 1` in `sync.capabilities` accepts the field on `session.send`
and `chat.post`; the phone sends it to no other host, since every params type
refuses fields it does not know.

- `session.send`, delivered: the host keeps its reply (`{ status, queued }`)
  for each tab and id in `mobile-sends.json`, for 24 hours and at most 1,000
  replies. A repeat returns that reply and sends nothing.
- `session.send`, queued behind the agent's turn: the queued copy belongs to
  the connection it came over, and is skipped if that connection closes before
  the turn ends; that is the connection whose drop lost the reply. So a queued
  reply answers no repeat. The repeat goes to the runtime with the id, which
  knows where the first copy is: delivered (it answers sent, and sends
  nothing), still queued (that copy moves under the new connection, in the
  same place in line, instead of a second one joining it), being delivered
  right now (refused, to try again in a moment), or dropped (sent as new). A
  runtime that predates #675 ignores the id and queues it again, as before.
- A repeat that arrives while the first try is still being sent is refused at
  once, with a message to send it again in a moment, rather than holding the
  connection it came over. A send that failed is not kept; sending it again
  tries it in full.
- `chat.post`: the note records the id, and the same draft posted again
  returns that note, promotions included, without adding another.
- The same id with other text or attachments is refused, never answered with
  the reply to a different message.

Presence aggregates multiple surfaces belonging to the same verified person.
The host must still have `multiplayer.use`, and the session must have passed the
Bypass-mode share gate.

### Quick chats

Quick chats (sessions with no project, see
[FLOATING-WINDOW.md](FLOATING-WINDOW.md)) are visible to paired devices. Each
host-published session summary carries `kind` (`project` or `quick`). A quick
chat's `project` is the fixed group name `Quick chats`, and its `worktree` is
`scratch` or the name of the folder it runs in, so the phone shows one group
rather than one per scratch directory. A phone cannot create one: it reads
and steers existing sessions only, as before.

## Terminal, steering, and permissions

**Contract:** `docs/reference/remote-wire-compatibility.md` § “Rule 2 — a
new stream opcode is NOT safe; negotiate it” and § “Rule 3 — changing what
the host publishes breaks old clients with no wire change”. **Server:** terminal
and steering payloads have no hosted route and remain encrypted through
`apps/relay/src/cell/cell-server.ts`.

The terminal view decodes the negotiated binary stream, preserves ordered
snapshot/live output, and sends input only through the host's steering gate.
The app may locally crop, scale, or reflow the view, but it never calls
`terminal.updateViewport`; mobile cannot resize the host viewport or PTY.

The UI makes lease ownership, queued input, denial, and disconnection explicit.
Stopping a share, revoking the device, losing the verified identity, entering
Bypass mode, or closing the tab cancels or refuses pending writes. No reconnect
may replay input whose result is unknown.

Permission requests use the same structured decision path as desktop. A driver
device may call `permission.respond` with the public session id, tab id, request
id, and one of the option ids emitted by the pending permission event. The host
resolves the session and tab again, verifies that the request is still pending,
and lets the session manager validate the option before returning the decision
to the parked hook. Viewer devices are refused, terminal bytes are never
written, and a lapsed request remains visible as a terminal fallback. The
resulting `permission_decided` event is the local activity record and removes
the card on every subscribed surface.

An agent's question (Claude Code's `AskUserQuestion`) is answered the same way
(#979). The phone draws the pending `questions_asked` event as a question card
with every option, and a driver device calls `questions.respond` with the public
session id, tab id, request id and `answers`: each question's text mapped to its
answer, a multi-select answer being the chosen labels joined with ", " in the
order picked. That is what the desktop card sends (`questionAnswers` in
`packages/portable/src/transcript.ts` builds it for both), and an empty map
skips the question. The host ends in the desktop's own `answer_questions`; a
question the Mac or another device answered first is refused with "that question
is no longer open", which the card says. A Mac names `questions: 1` in
`sync.capabilities` when its runtime serves this; with one that does not, the
phone shows the question and its options read-only, to be answered on the Mac.

## Persistence, sign-out, and privacy

**Contract:** `docs/reference/cloud-endpoints.md` § “User-scoped
authentication”, `apps/api/docs/account-bound-host-pairing.md` § “Revocation
and generation fences”, and `docs/reference/relay-server-contract.md` §
“Trust boundary”. **Server:** installation logout/revocation and pairing-grant
cleanup are handled by `apps/api/src/controllers/accountPairing/account.ts`;
relay credential revocation is handled over host control in
`apps/relay/src/cell/cell-server.ts`.

Expo SecureStore holds the cloud session, installation key/id, device-bound
E2EE client key, host device credential, and relay resume bundle. AsyncStorage
may hold non-secret UI preferences and redacted cache records. Authorization codes,
PKCE verifiers, HPKE private keys, invite credentials after exchange, E2EE
session keys, and plaintext RPC payloads are never durable.

Sign-out first increments a local account epoch and removes automatic pairing
records and credentials so late async work cannot restore them. It records
cleanup intents before network calls, retries idempotent host/relay revocations,
then makes best-effort installation logout and cloud logout requests. Explicit
QR/code pairings survive. A network outage leaves visible retryable cleanup
state rather than silently declaring remote credentials revoked.

Setting up cloud workspaces (PRO-527) keeps one thing in AsyncStorage: which
organization the signed-in person chose to set up
(`terminalx:cloud-setup-organization:v1`, an organization id beside the user
id). It is dropped when nobody is signed in or another account signs in. How
far that organization's setup is, is never kept: the Cloud tab reads the
organization list, the provider list and the agent logins from the account
service each time it is shown (`mobile/src/cloud/setup.ts`). The setup's steps
open by path with the organization's id as `orgId`
(`mobile/src/cloud/setup-routes.ts`): `/cloud/compute`, `/agent-logins` and
`/cloud/new`. A step is offered only when the router has a page at its path,
since a path with no page of its own opens as a workspace of that name.

The phone stores only bounded local transcript/terminal cache needed for the UI
and clears it with its paired host. The host, not the phone or cloud, writes
owner-only multiplayer activity to
`$TERMINALX_HOME/sessions/<session-id>/activity.jsonl`, without prompt, note,
agent, or terminal content and with 30-day retention.

## Notifications and background behavior

**Contract:** `docs/reference/relay-server-contract.md` § “Lifecycle” and
`docs/reference/remote-wire-compatibility.md` § “Rule 3 — changing what the
host publishes breaks old clients with no wire change”. **Server:** the current
API and relay routes contain no push-notification endpoint; live encrypted
traffic uses `apps/relay/src/cell/cell-server.ts`.

Version one uses local notifications derived from events received while the app
is allowed to run. It does not promise continuous background sockets on iOS and
does not present silence as proof that a host or agent is idle. On foreground,
the app refreshes the cloud session if needed, reconciles account pairing,
reconnects direct/relay transport, reauthenticates the runtime, and catches up
from host-published sequence/cursor state before notifying.

Notification payloads contain the minimum local summary and no prompt,
terminal, secret, token, or host path. Turning notifications off does not alter
pairing, relay demand, or host authorization.

The keep-alive interval, measured cold-start and reconnect times, and the
design for end-to-end encrypted Apple push are in
[PHONE-CONNECTION.md](./PHONE-CONNECTION.md) (#989).

## Verification and delivery

**Contract:** `docs/reference/cloud-endpoints.md` § “Conventions”,
`docs/reference/relay-server-contract.md` § “Lifecycle”, and
`docs/reference/remote-wire-compatibility.md` § “Enforcement”. **Server:**
conformance targets are `apps/api/src/routes/cloudAuth.ts`,
`apps/api/src/routes/desktop.ts`,
`apps/api/src/controllers/accountPairing/account.ts`,
`apps/api/src/controllers/accountPairing/host.ts`,
`apps/relay/src/director/director-server.ts`, and
`apps/relay/src/cell/cell-server.ts`.

Implementation proceeds in client-only vertical slices: OAuth and secure
session storage; installation registration and machine directory; HPKE pairing;
direct E2EE; relay/resume; read-only sessions/chat/terminal; write-gated input;
then local notification and offline polish. Each slice must work against the
already-deployed service before the next depends on it.

Tests cover exact OAuth parameters and callbacks, refresh failure classes,
installation proofs, HPKE vectors and associated data, host-key pinning,
grant cleanup, direct/relay parity, strict relay schemas, E2EE transcript and
counter failures, capability absence, tab-id containment, Bypass gating,
viewport non-mutation, unknown-outcome input, sign-out races, and local cache
redaction. Physical-device checks cover the Local Network prompt, denial
recovery, Tailscale and LAN changes, background/foreground recovery, and
SecureStore persistence.

## Would require a server change (out of scope)

**Contract:** `docs/reference/cloud-endpoints.md` § “User-scoped
authentication” and `docs/reference/relay-server-contract.md` § “Versioning”.
**Server:** accepted OAuth clients/redirects are in
`apps/api/src/lib/cloudAuthContract.ts`; current account and relay surfaces are
implemented by `apps/api/src/controllers/accountPairing/account.ts`,
`apps/api/src/controllers/accountPairing/host.ts`,
`apps/relay/src/director/director-server.ts`, and
`apps/relay/src/cell/cell-server.ts`.

Reusing `terminalx-mobile` with the exact `terminalx://auth/callback` redirect
means the TerminalX mobile app must claim the `terminalx://` scheme on the phone.
It therefore cannot be installed alongside the existing TerminalX mobile app.
The owner must choose between the two no-server-change options for this plan:

1. the TerminalX mobile app replaces the existing mobile app; or
2. mobile sign-in waits until a distinct server-side client/redirect entry is
   available.

This is an owner decision, not something the client implementation can resolve.
The baseline above otherwise requires no server change. The following are not
part of it:

- a new mobile client id or redirect such as `terminalx-next://...`; the
  deployed API accepts `terminalx-mobile` with exactly
  `terminalx://auth/callback`;
- remote push-notification registration and delivery;
- cloud-stored sessions, transcripts, terminal output, activity, or mobile UI
  cache;
- additional directory fields, pairing scopes, grant behavior, HPKE suites, or
  host capabilities; or
- relay schema extensions, new control messages, or an E2EE framing version
  other than v2.

Any such feature needs a separate server contract and rollout. The Expo app
must not probe undocumented endpoints or send speculative fields.
