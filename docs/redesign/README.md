# The redesign: before, after and what moved

Every screen of the desktop and phone apps now follows one page system, described in [DESIGN.md](../DESIGN.md). What the
app can do is the same. Where a control moved, the table under "What moved" says where it is now.

Each picture has the old screen on the left and the new one on the right, in light above and in dark below. The projects,
people and chats in them are made up. The phone pictures show the old screen, then the new one in dark and in light. The old
Plugins picture was taken while that page was still reading its folders.

## Before and after

| Screen | What is better |
| --- | --- |
| [Home](#home) | One box to write in. The model, the place and the permission mode are under it, and nothing competes with them. |
| [Chat](#chat) | The conversation comes first. Finished steps fold into one line, and actions show when you point at a message. |
| [Side panel](#side-panel) | One set of tabs with one row each. Pull request details are in its menu. |
| [Runs](#runs) | One page with List, Board and Map, instead of separate tabs for the board and the graph. Runs are switched off for everyone in this version, so the picture shows what is ready, not what you can open. |
| [Overview](#overview) | What needs you comes first. One search, one Filter. |
| [Issues](#issues) | One Filter instead of five pills. |
| [Automations](#automations) | Say what should run and when, in one box. Below it is what runs now. |
| [Cloud VMs](#cloud-vms) | One list. Each machine says how it stands, and its actions are in its row. |
| [Plugins](#plugins) | Two views: In use here and Discover. |
| [Bots](#bots) | One page for the team, its duties and its hand-offs. |
| [New bot](#new-bot) | One short form instead of a page of steps. |
| [Settings](#settings) | Three groups with one page for each subject, and a search that opens the right row. |
| [Phone](#phone) | The same words and order as the desktop. Less used actions are under "…". |

### Home
![Home before and after](home.webp)

### Home as the front desk
Since then Home also says what needs you, lets you answer it there, and lists the work that is ready, with what proves it.
The phone opens on the same queue.

![Home with things waiting, before and after](front-desk-waiting.webp)
![Home with finished work](front-desk-ready.webp)
![Home with fifteen things waiting, before and after](front-desk-fifteen.webp)
![Home with nothing waiting, before and after](front-desk-calm.webp)
![Home with a computer that is not connected, before and after](front-desk-away.webp)
![Home in the smallest window, before and after](front-desk-narrow.webp)
![The phone with things waiting, before and after](front-desk-phone-waiting.webp)
![The phone with finished work, before and after](front-desk-phone-calm.webp)
![The phone without its computer, before and after](front-desk-phone-away.webp)
![The notice for sessions that could not be saved](unsaved-sessions.webp)

### Chat
![A chat before and after](session.webp)

### Side panel
![The side panel before and after](panel.webp)

### Runs
![A run before and after](plan.webp)

### Overview
![Overview before and after](overview.webp)

### Issues
![Issues before and after](issues.webp)

### Automations
![Automations before and after](automations.webp)

### Cloud VMs
![Cloud VMs before and after](cloud.webp)

### Plugins
![Plugins before and after](plugins.webp)

### Bots
![Bots before and after](bots.webp)

### New bot
![The new bot form before and after](newbot.webp)

### Settings
![Agent settings before and after](settings-agents.webp)
![Limits and safety before and after](settings-limits.webp)
![Appearance before and after](settings-appearance.webp)

### Phone
![The phone's session list before and after](phone-sessions.webp)
![A phone session before and after](phone-session.webp)
![The phone's machines before and after](phone-machines.webp)
![The phone's automations before and after](phone-autos.webp)
![The phone's bots before and after](phone-bots.webp)

## What moved

### First start and home

| What | Before | Now |
| --- | --- | --- |
| Setup | The Quick setup window and a checklist on Home | One guide with four steps, on Home. Again from Settings → General |
| macOS permissions | Asked for when first needed, with no overview | "What TerminalX may use on this computer" in the guide |
| Permission mode, dictation, new automation | The + menu | The mode is under the box, dictation is the microphone in it, and automations are on their page |
| Plan a run (switched off in this version) | Beside Start session | The options of Start session |
| Session, worker and cost tiles | Home and Overview | Removed. Usage is in the status bar and in Settings → Usage |

### Chat and side panel

| What | Before | Now |
| --- | --- | --- |
| Copy, retry, fork and time | Always shown at a message | At your own message, when you point at it or reach it with the keyboard. Under an answer they stay, or are in its ⋮ menu |
| Cache hits and speed | On the line under a turn | Turn details |
| Session overview | A button in the header | The side panel's start page: there while no tab is open, and under + beside the tabs |
| Verify and unlink a pull request | Buttons on the pull request | Its ⋮ menu |
| Diff options | A row of icons above the diff | View options |
| Browser tools | Buttons beside the address | The browser's menu |
| Board and graph of a run (switched off in this version) | The tabs Swarm Board and Task DAG | List, Board and Map on the run |

### Pages

| What | Before | Now |
| --- | --- | --- |
| Answering what an agent asks | In its session | Also on Overview, in the list and on the board: Allow, Deny or an answer, where the whole request fits there. Anything longer opens the session |
| People and organizations in Overview | A column on the left | Filter → People |
| Filters of Issues | Five pills | One Filter |
| Connecting a tracker | A page before the list | The project menu of Issues, and Settings → Connections |
| Refresh and Set up compute for cloud VMs | The header | The page's ⋮ menu |
| Desktop of a cloud VM | A button on every row | The row's ⋮ menu |
| Bots | A shortcut and tiles | "All bots" in the sidebar, while Bots are on: Team, Duties, Hand-offs and Team brief on one page |
| Hiring a bot | A page of its own | The New bot dialog |
| Portfolio | Its own menu on the left | Workstreams, Limits and History at the top |
| Installed, Marketplace and Skills in Plugins | Tabs | In use here and Discover, with a Filter |
| Switching organization | An organization's own menu, Settings and the command palette | The account menu too |
| A project's page | File → Open Recent, and its name in one of the sidebar's layouts | "Project page" in the project's menu |

### Settings

| What | Before | Now |
| --- | --- | --- |
| Agents | Seven tabs, and Default models and Swarm as pages | Agents and models: Agents, Default models and Agent teams |
| What agents may do | Security & Sandbox, Agents, General and Advanced | Limits and safety |
| Where links open | General | Browser and links |
| Chat behaviour | General and Appearance | Chats |
| Environment | Environment | Secrets and variables |
| Transcription | Transcription | Voice |
| Orchestrator | Orchestrator | Runs (hidden while runs are switched off) |
| Stats | Stats & usage | Usage |
| Scrollback, shell and folders | Advanced | General → Terminal and folders |
| Version and help | About | Updates and devices |

### Phone

| What | Before | Now |
| --- | --- | --- |
| Session details | Pills in the session's header | "…" in the header |
| Filters and sorting of the lists | A row above each list | "…" on most lists. Artifacts, Customizations and a machine's page on a tablet keep their row |
| Transfer in "All machines and cloud" | A button on every row | Press and hold the row. With one machine chosen, it is under "…" |
| Permission mode | A label on the box | The box's options, with the desktop's words |

### Words

| Before | Now |
| --- | --- |
| Swarm | Team |
| Orchestrator, orchestration | Runs, main agent |
| Bypass permissions, YOLO | Full access |
| Cloud workspace | Cloud VM |
| Resume a cloud workspace | Wake |

### Removed

| What | Why |
| --- | --- |
| A second New session button on most pages | It is always at the top of the sidebar |
| Tiles that only showed a count, and tabs with nothing in them | They took the room of the list |
| "Resolve conflicts" and "Merge when green" in the New VM form | They were saved nowhere and did nothing |
| The glow behind Home | Surfaces are flat, in black or white |
| Google sign-in code that was commented out in Plugins | It never ran |

## Also fixed on the way

- Picking an accent colour changes the main button too. Before, it changed only the focus ring and the working marks.
- Messages that send you to a Settings page name the page as it is called now.
- Pages no longer shift sideways when a scrollbar appears.
- "Loading" shows only when a page takes long enough to notice.
- "Run now" of a bot's duty no longer lies under its switch.
