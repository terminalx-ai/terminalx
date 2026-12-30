# Run TerminalX on a headless server

A Linux server, or a Mac with no one at the screen, can run the TerminalX
runtime (`terminalx-serve`) without the desktop app. Once it is paired, you
open its projects and start Claude Code or Codex sessions on it from TerminalX
on your own computer, as you would on your own machine.

It takes about five minutes: install, pair, start a session.

## Requirements

- **Linux** on x86-64 or arm64, with glibc 2.35 or later: Ubuntu 22.04 or
  later, Debian 12, or another distribution as recent. Or **macOS** on Apple
  silicon. Intel Macs are not supported.
- `curl`, and OpenSSH 8.1 or later (`ssh-keygen` checks the release
  signature). Ubuntu and macOS have both. On a minimal image:
  `sudo apt install curl openssh-client`.
- No root needed. TerminalX installs into the home directory of the user who
  runs the installer and runs as that user. Nothing in install, update or
  pairing asks for `sudo`; the one command that does is yours to run
  (`loginctl enable-linger`, below). Root may install and run it, with a
  warning: see [Which user to run as](#which-user-to-run-as).
- **Linux:** a systemd user session. To keep the runtime running after you log
  out, and to start it at boot, turn on lingering once:
  `sudo loginctl enable-linger "$USER"`.
- **macOS:** the runtime runs as a LaunchAgent, which starts when you log in.
  You must stay logged in (with automatic login, or a session left open).
- TerminalX on the computer you will operate the server from.

## Install

Log in to the server as the user who will run the agents (see
[Which user to run as](#which-user-to-run-as)), and run:

```sh
curl -fsSL https://terminalx.ai/install.sh | sh
```

The installer:

1. picks the build for this machine (Linux x86-64 or arm64, or macOS on Apple
   silicon);
2. finds the newest signed TerminalX runtime release;
3. checks the release's signature with `ssh-keygen` against the TerminalX
   release key built into the installer, and the binary's SHA-256 against the
   signed list. A download that does not verify is refused, and nothing is
   installed or changed;
4. installs it under `~/.terminalx` and links `~/.local/bin/terminalx-serve`;
5. installs and starts the user service (`terminalx-serve service install`).

```text
~/.terminalx/
  versions/<version>/terminalx-serve   each installed version
  current -> versions/<version>        the version that runs
  data/                                sessions, settings and keys
  logs/runtime.log                     the service's log
```

The installer ends with the two commands to run next, `login` and `pair`,
written so they work as printed: by name when `~/.local/bin` is on your
`PATH`, by full path (`~/.terminalx/current/terminalx-serve`) when it is not.
In that case it also says how to add it:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile && . ~/.profile
```

(or `~/.bashrc` or `~/.zshrc`, whichever your shell reads). Until then,
`~/.terminalx/current/terminalx-serve` works everywhere `terminalx-serve` is
written below.

Check the service with `terminalx-serve service status`. It says whether the
service runs, where the server listens, and which user it runs as:

```text
Listening  Relay only: no port is open
           (`terminalx-serve hosting --listen relay|tailscale|lan|all` changes it)
Runs as    dev
Sudo       dev has no passwordless sudo
```

## Which user to run as

The runtime runs as the user who installed it. **Every paired computer and
every agent on the server acts as that user**: a paired computer has a shell
there, and so does each agent. The installer never creates a user or
switches to another one; you choose by logging in as the user you want before
you run it. Three set-ups:

- **A disposable VM** (one you create for a task and delete): a dedicated
  user with passwordless `sudo`, as cloud images set up by default (`ubuntu`,
  `ec2-user`). Agents can install packages and change the system, which is
  the point of such a VM; anything they break goes away with it. Running as
  root there comes to the same thing.
- **A shared or long-lived server:** a dedicated user with **no** `sudo`, or
  `sudo` limited to named commands in `/etc/sudoers.d`
  (`dev ALL=(root) NOPASSWD: /usr/bin/systemctl restart myapp`). Agents then
  cannot read other users' files or change the system. Mind the `docker`
  group: a member can start a container that mounts the host's disk as root,
  so membership is passwordless root in practice. Add the user to it only if
  you would also give it `sudo`; rootless Docker or Podman avoids this.
- **Your own machine** (a workstation, a Mac mini under your desk): your own
  user, as for the desktop app. Agents work with your files, as you do.

Root is allowed. The installer and `terminalx-serve service install` print a
warning that every paired computer and every agent on the server will act as
root, and carry on; the runtime logs the same warning each time it starts.
`terminalx-serve service status` and the server's page on your computer
(Settings → Updates and devices → Machines and SSH → the server) say that it runs as root, and for any
other user whether it has passwordless `sudo`.

**Claude Code as root has no Bypass.** It refuses to start with *Bypass
permissions* as root. A Claude Code chat set to Bypass runs in *Auto* mode there
instead, and says so in the chat. Other agents and the other modes are not
affected. To use Bypass, run TerminalX as another user. If the server is itself
a sandbox you can throw away, you can tell Claude Code so with
`"env": { "IS_SANDBOX": "1" }` in `~/.claude/settings.json`: it then allows
Bypass as root, and TerminalX leaves the mode alone. TerminalX never sets this
for you.

## Pair it with your computer

On the server, in a terminal you typed into yourself (not a TerminalX session
or an agent), run:

```sh
terminalx-serve pair
```

The first time, it asks where the server should listen (below); Enter takes
the default, **Relay only**. It then shows a one-time code. On your computer,
open TerminalX → **Settings → Updates and devices → Machines and SSH → Add a machine → Headless server**
and enter the code. The server's
terminal then names your computer, shows a fingerprint, and asks
`Allow? [y/N]`. Check that the fingerprint matches the one on your computer,
then type `y`. Anything else, or no answer, declines.

Pairing turns on "Let other computers operate this one" on the server. The
server then appears under Machines on your computer, with its projects.

### Where the server listens

| Choice | What it opens | Use it when |
| --- | --- | --- |
| **Relay only** (default) | No port. Your computer and phone reach the server through the TerminalX relay, end-to-end encrypted. | The server has a public address, or you do not want to think about firewalls. Needs `terminalx-serve login`. |
| **Tailscale** | TCP 6768 on the server's Tailscale address only. | Your computer is on the same tailnet. |
| **Local network** | TCP 6768 on its private (10.x, 172.16–31.x, 192.168.x) and Tailscale addresses. | Your computer is on the same network. |
| **All interfaces** | TCP 6768 on every address, public ones included. | You front it with your own firewall. Never the default: you choose it in so many words. |

`terminalx-serve pair` asks the first time, naming this server's addresses of
each kind. Change it later, with no restart:

```sh
terminalx-serve hosting --listen lan
terminalx-serve hosting                 # what it is now
```

Whatever the choice, a connection **from** a public address is refused, even
under All interfaces, unless you add `--allow-public`
(`terminalx-serve hosting --listen all --allow-public`). The first refusal in
each hour is written to the log. The phone listener follows the same setting,
and the addresses a pairing code or QR code carries are only those the server
is listening on.

**A server installed before this setting existed** keeps listening as it did
until you choose. If it has a public address, or a caller from one reaches
it, it refuses those callers from the update on and asks once: `service
status` and its page on your computer say so, with the two answers
(`hosting --listen all --allow-public` keeps the public address;
`--listen relay`, `tailscale` or `lan` closes it). Meanwhile it stays
reachable through the relay and your private networks. A server that was
reached only over its public address and never signed in is brought back
over SSH: run `terminalx-serve login`, or the `hosting` command above.

### How your computer reaches the server

- **Relay (the default):** sign the server in to the same TerminalX account as
  your computer, before or after `pair`:

  ```sh
  terminalx-serve login
  ```

  It prints a link. Open it on any device where you are signed in to
  TerminalX, check that it shows the same code as the server's terminal, and
  approve. The service log (`~/.terminalx/logs/runtime.log`) then says
  `machine host: registered with the relay`. A code made after that carries
  a single-use relay invite, so **the first pairing itself goes through the
  relay**, with no port open on the server. Your computer must be signed in
  to TerminalX too; if it is not, Add a machine says so. `pair` on a
  Relay-only server that has not signed in tells you to run `login` first.
- **Same network or Tailscale:** with **Tailscale** or **Local network**
  chosen, pairing by code needs no account. Your computer connects to the
  server directly (TCP port 6768), so that port must be reachable from it.
  Signed in as well, the server is reached directly when it can be and
  through the relay otherwise; the sidebar says **Direct** or **Relay**.

  The server keeps its sign-in session in
  `~/.terminalx/data/account/session.json`, readable by its user only.
  `terminalx-serve logout` signs the server out again. The relay carries
  end-to-end encrypted traffic.

  Signing out also removes the server from your account's machines. If
  that step fails (no network, the account service is down), the server is
  already signed out locally and `terminalx-serve logout` finishes the
  removal when you run it again; `login` waits until it has. If the
  account service has ended the saved session (it expired or was revoked),
  no retry can finish, and `logout` says so. Run
  `terminalx-serve logout --forget-ended` to delete the saved session
  anyway. The account service is not told, so the server stays listed
  under that account: `login` reminds you, signing in as the same account
  takes the entry over again, and another account can be refused until it
  is removed there. `--forget-ended` does nothing more than a plain
  `logout` while the removal can still succeed.

## Add a project

Sessions run in a project: a folder on the server, usually a Git clone. Add
one on the server:

```sh
git clone https://github.com/you/your-repo.git ~/your-repo
terminalx-serve projects add ~/your-repo
terminalx-serve projects            # lists them
```

Paired computers see it at once.

## Sign in the agents on the server

Sessions on the server run the agents installed on the server, signed in with
their own accounts there. Install them on the server and sign in to each once,
in a terminal on the server:

```sh
# Claude Code
curl -fsSL https://claude.ai/install.sh | bash
claude          # follow the sign-in prompts, then exit

# Codex
npm install -g @openai/codex
codex login --device-auth
```

Both give you a link to open in a browser on your computer, so this works over
SSH. After that,
start a session on the server from TerminalX as you would locally. (A later
version signs the agents in from the machine's page in TerminalX.)

## Let it work on GitHub tickets

An automation on the server can start an agent for each GitHub issue with a
label, and Autopilot takes it from there: pull request, review, checks and
merge. It runs in the server's background service, with your own computer
asleep or away.

**Once per server,** in a terminal on it, as the user TerminalX runs as:

```sh
# The GitHub CLI: installation for your system is at https://cli.github.com
gh auth login                                        # automations use this sign-in
gh auth setup-git                                    # git may push with it, over HTTPS
git config --global user.name  "Your Name"           # whose name its commits carry
git config --global user.email "you@example.com"
terminalx-serve login                                # so that no other computer takes the same ticket
```

A token saved under Settings on your computer stays on your computer: the
server uses its own `gh` sign-in, and commits, pull requests and merges appear
as that GitHub account.

**Then on your computer:** Automations → New → **Runs on**: the server. Choose
one of its projects, *GitHub issues* as the trigger, the search (for example
`label:ready state:open`), and Autopilot with automatic merge. TerminalX asks
the server whether everything above is there and names what is missing, with the
command. Until then the automation can be saved, but not switched on.

A project you add starts in **Trial**: Autopilot opens the pull request and has
it reviewed, then stops at *Ready to merge*. To let it merge by itself, open
*Autopilot settings* in the automation and choose *Switch to Auto*. The command
that checks a change on the server before its merge is set there too.

What to know about it:

- **It starts on every issue that matches, whoever opened it.** Match on a
  label only people you trust can add.
- **Root:** Claude Code refuses to run as root without asking for permissions
  ("Full access"). Choose the *Auto* mode, or run TerminalX as another
  user.
- **A restart of the server** does not leave a ticket behind: the work is taken
  up again where it was, up to three times in a row. If another computer took
  the ticket meanwhile, the work here ends and says so. A run you wrote in
  yourself waits for you.
- **Your computer tells you** when a ticket needs you, failed or was merged. If
  it was away, it tells you when it is connected to the server again.

## Pair your phone

On a computer paired with the server, open the server's page in Settings →
Machines and choose **Pair Phone (QR)**. Scan the code with TerminalX on your
phone, check that both show the same fingerprint, and answer Allow on the
computer. The server has to run a TerminalX that can do this; its page says so
when it does not. A code ends after five minutes, when you close its window, and when
the computer's connection to the server ends.

The page lists the phones that can reach the server and where each was let in
from. You can remove those you let in from this computer, and those let in from
a computer that is no longer paired with the server.

Or on the server itself, in a terminal of your own, such as over SSH. It is
refused in a terminal that TerminalX runs:

```sh
terminalx-serve pair --phone
```

It shows a QR code. In TerminalX on your phone, open Machines → Add and scan
it, or paste the link printed under it. The phone shows a fingerprint: check
that it matches the one in your terminal, then answer `y`. The server then
appears in the phone's Machines list with a server icon. The phone reaches it
on the addresses shown, so it must be on the same network or Tailscale.

## Paired computers and phones

```sh
terminalx-serve devices               # the computers and phones that may operate this one
terminalx-serve devices revoke <id>   # remove one; it must pair again
```

## Setup readiness and web board

By default `terminalx-serve` opens no HTTP port. To inspect server readiness
from an agent (`curl`) or view active agent teams in a browser over an SSH
tunnel or private network, pass `--portal-listen <host:port>` (or set
`TERMINALX_SERVE_PORTAL_LISTEN`):

```sh
terminalx-serve --portal-listen 127.0.0.1:6769
```

Non-loopback addresses are refused unless `--portal-allow-remote` is also
passed. Every endpoint requires `Authorization: Bearer <token>` and returns
`401 Unauthorized` without it. By default the bearer token is the runtime's
owner-only control token at `~/.terminalx/data/run/control.token`; set
`TERMINALX_PORTAL_TOKEN` (at least 16 characters) to use a separate token.

- `GET /setup` and `GET /api/setup/status`: checks live readiness (TerminalX
  account sign-in, paired devices, registered projects, available coding
  agents, GitHub CLI auth, bots, and active agent teams) without exposing any
  secrets or tokens. Returns a plain-word Markdown checklist for
  `Accept: text/markdown`, `curl`, or `?format=md`, and structured JSON for
  `Accept: application/json` or `?format=json`.
- `GET /board` (built with `--features local-ui`): read-only, mobile-friendly
  HTML page listing active agent teams, member states, overview tasks, recent
  board messages, and bots with strict HTML escaping and no external assets.

```sh
TOKEN="$(cat ~/.terminalx/data/run/control.token)"
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:6769/setup
curl -H "Authorization: Bearer $TOKEN" -H "Accept: application/json" http://127.0.0.1:6769/api/setup/status
```

## Update

```sh
terminalx-serve update
```

(or `terminalx-serve update --check` to only look) installs the newest signed
runtime release, checked the same way as the installer checks it, into a new
`~/.terminalx/versions/<version>`, and then:

1. starts it on its own, on a scratch data directory, to check that it runs
   (up to a minute). One that does not start is removed and nothing changes;
2. hands the running runtime over to it in place: its agents and terminals
   keep running, and nothing is restarted;
3. waits for the runtime to answer as the new version (up to 90 seconds), and
   only then switches `~/.terminalx/current` to it. If it does not come up,
   `current` stays on the old version and the service is restarted on it; the
   update says so, and that its agents and terminals restarted;
4. keeps `current` and the two versions before it, and removes older ones (in
   `~/.terminalx/versions` and the runtime copies in the data directory). No
   more than three versions stay on disk, and never the one running.

If the runtime runs something an update cannot carry over, it says what and
keeps the old version running; run `terminalx-serve update` again once that is
done. Running the install command again does the same.

The installed service has its own environment. If you started an earlier copy
of the runtime by hand with a variable set only in that shell, such as
`IS_SANDBOX=1`, the service that takes its place does not have it: set it in
`~/.claude/settings.json` or in the service instead.

A computer that operates this server can update it too: its machine page
offers "Update" when a newer runtime is out (once both sides run a TerminalX
that can). It names the work an update would stop and the other computers
connected, and asks first. Progress goes to
`~/.terminalx/data/run/machine-update.json`, and the helper that does the work
logs to `~/.terminalx/data/run/machine-update.log`.

## Remove

```sh
terminalx-serve service uninstall
rm -rf ~/.terminalx ~/.local/bin/terminalx-serve
```

This stops the service, removes it, and deletes the runtime and its data,
including its sessions and the list of paired computers. On your computer,
remove the machine from Settings → Updates and devices → Machines and SSH. If you turned on lingering only
for TerminalX, `sudo loginctl disable-linger "$USER"` turns it off.

## Troubleshooting

- **"no signed TerminalX runtime release … was found"**: no release has been
  signed yet, or GitHub's API limit for your address was reached. Try again
  later.
- **"… does not verify" or "does not match its signed SHA-256"**: the download
  was not what TerminalX released. Nothing was installed. Run the installer
  again; if it keeps failing, report it.
- **"does not run on this machine"**: the server's glibc is older than 2.35.
  Use Ubuntu 22.04 or later.
- **The service does not start at boot (Linux):** turn on lingering (see
  Requirements), then run `terminalx-serve service install` again.
- **Add a machine cannot reach the server:** run `terminalx-serve service
  status` there. With **Relay only** the server must be signed in (`login`)
  and so must your computer; with another choice, your computer must reach
  one of the addresses it lists on TCP 6768.
- **"callers from public addresses are refused":** see
  [Where the server listens](#where-the-server-listens).
- The service's log is `~/.terminalx/logs/runtime.log`.
