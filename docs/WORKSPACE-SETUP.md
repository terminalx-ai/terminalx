# Workspace setup

How TerminalX prepares a new session worktree: the setup command you save
for a repository, when it runs, and what it is given.


Save a setup command in Settings → Repositories → your repository → Scripts,
for example `bun install`. This uses the local `scripts.setup` field in the
project store. Repository files, including `terminalx.json`, never supply
commands; committed or managed configuration with trust is deferred to PRO-136.

New worktrees run the saved command through the same private-file `/bin/sh`
runner as archive scripts (on Windows, Git for Windows' `sh.exe`),
independently of the login shell. Scripts receive
Settings environment variables and `TERMINALX_WORKSPACE_PATH`,
`TERMINALX_REPO_ROOT`, `TERMINALX_BRANCH`, and their owning `TERMINALX_SESSION_ID`.
Inherited agent attribution is removed. Setup is scheduled after worktree
creation: the file-copy step from #804 completes first when that dependency
is present. Agent tabs can start during setup; their first turn is not delayed
and may encounter files or dependencies that setup has not finished preparing.

At most two setup scripts run concurrently per runtime; additional attempts
queue. A run times out after 30 minutes. The terminal dock's **Setup** tab keeps
status and output, with **Stop** (including queued attempts) and **Rerun**.
The Scripts page also offers **Run setup now** for an existing worktree.
Rerun reads the current local setting, and queued work is cancelled if that
setting changes. Opening an existing checkout never runs setup automatically.

Failures offer **Show log** and **Ask agent to fix**, which attaches a bounded
log to a diagnostic prompt. Live terminal output retains up to 512 KiB; saved
logs and fix attachments use the most recent 32 KiB. Finished logs survive a
runtime restart; an interrupted attempt is stopped and requires an explicit
rerun. Clearing the local setup script disables it for new worktrees.

