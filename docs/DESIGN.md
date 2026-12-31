# How TerminalX is designed

Read this before you change a screen. The parts named here are in `src/components/ui/page.tsx`, `button.tsx`, `controls.tsx`, `menu.tsx`, `dialog.tsx` and `src/styles/craft.css`.

## What a screen is for

A person comes to a screen with one question. Name that question before you draw anything, and put its answer at the top.

| Screen | The question |
| --- | --- |
| Home | What should be built next? |
| Session | What is it doing, and does it need me? |
| Overview | Which of my sessions need me now? |
| Changes | Is this good enough to merge? |
| Automations | What runs by itself, and did the last run work? |
| Bots | Who is on the team, and what are they waiting for? |
| Cloud VMs, Machines | Where can work run, and is it up? |
| Issues | What should I pick up, and is someone already on it? |
| Plugins | What can agents use here, and what else could they? |
| Settings | Where do I change this one thing? |

## Where things go

Place a control by how often it is used and by what it costs to get wrong.

|  | Cheap to undo | Costly to undo |
| --- | --- | --- |
| Used often | On the surface, one press | On the surface, says what will happen |
| Used now and then | In the row's or page's menu | In the menu, asks first |
| Used once | In Settings, or a fold | In Settings, asks first, at the end of the page |

- One solid button on a page: the one thing to do there. Everything else is quieter.
- Two levels of menu at most. A menu longer than nine lines needs groups or a search.
- One place for a thing. If it must be reachable from two, one of them is a link to the other.
- Nothing dead on the screen. A control that cannot work now is not there, or says in words why.
- Do not show a count of zero, a dash for "none", or a tile for a number nobody acts on.

## The order of a page

1. `PageHeader`: the name, one sentence, and the actions with the solid one last.
2. `NeedsYou`: what waits for this person, answered on the same line. Absent when nothing waits.
3. `Toolbar`: search, one view switch, one Filter button. What is narrowing the list shows as chips that come off. Leave it out under about eight things.
4. `Section` with `Rows`: the work. A row opens when pressed anywhere. It has a title, one line under it, a state word and a time. The rest waits for the pointer or the keyboard.
5. `Section fold`: what is needed now and then.

With nothing there yet, `Blank` takes the place of 3 to 5: what will be here, why someone would want it, the first step.

Something with an order of work uses `Steps`, one step open at a time. Something the page must say uses `Notice`, with one action. A few facts use `Facts`.

## Material

- Space groups things; a box does not. Before you draw a frame, a line or a card, try more space and a small heading.
- The window is one sheet. One hairline stands between the sidebar, the page and the right panel, and that is all: no frame around the page, no line under a header or a toolbar, none above a footer.
- What must hold together without space (output, a card in a list, a tile) sits on the quiet ground, `tx-quiet`: a tone a step off the page, no line around it. Not a card in a card. With strong contrast or forced colours it draws its edge by itself.
- What lies on something that is not the app (a web page, a picture, an artifact) keeps an opaque ground of its own.
- A search field is `tx-search`: the quiet ground, with the same edge under strong contrast. Any other field you type in keeps its outline (`tx-field`).
- An edge is for what floats (menus, dialogs, notices), what you type in, what is picked among cards, and where you can drop something.
- A hairline inside a part goes between two rows of a list or a table, or between two areas that scroll by themselves. Never around them, never between columns.
- `tx-control` is the fill of what you can press. A place in the sidebar, a tab or a view is a plain row until it is pointed at or picked.
- Colour is for state only: blue works, amber needs you, green is done, red failed. A state is a word with a dot (`StateWord`), not a filled badge.
- Four weights of button: solid, filled, plain, link. An icon alone needs a name in a tooltip, and is only for actions everyone knows.
- Type: 24 for a page's name, 14 for what you read, 12 for what explains it. Nothing under 12. Code font only for code, paths, branches and commands.

## Motion

- A press answers within a frame. A button that waits shows it in place (`busy`) and keeps its width.
- What opens grows from what opened it. What unfolds pushes its neighbours; nothing jumps.
- Something that succeeded says so where it was pressed (`CopySwap`, a drawn tick), not in a corner of the window.
- Prefer an undo to a question, where it can really be undone.
- Reduce Motion keeps every change of state and drops the movement.

## Words

- Sentence case. Plain words for what the person sees, never for how it is built. A button says what happens: "Stop machine", not "Confirm".
- The same act keeps its name from button to notice.
- An error says what failed, what is safe, and what to do next.

## Vocabulary

One thing has one name, on the desktop, on the phone and in Settings. Look here before you name something; add a line when something new needs a name.

| Say | For | Not |
| --- | --- | --- |
| Cloud VM, then VM | The machine an organization runs in the cloud, with its start, stop and price | Cloud workspace, cloud machine |
| Workspace | The folder a session works in, on this computer or another | The machine it is on |
| Local VM | A virtual machine on this computer | Guest, sandbox |
| Machine | Another computer you paired | Host, device |
| Wake, Waking | Starting a VM that is stopped | Resume, start |
| Start, Starting | A VM's first start, and a session or agent | Launch, spawn |
| Resume | Something that was paused: a bot, an automation, a run, a conversation | Wake |
| Overview | The page that says which sessions need you | Dashboard |
| Usage | Tokens, cost and limits | Stats & usage |
| Set up TerminalX | The guide a new person follows | Quick setup, onboarding |
| Agent team, then team | Agents that share one task, started with `/swarm` | Swarm |
| Run | One goal split into pieces, with a plan you approve | Orchestration, orchestrator run |
| Main agent | The one that splits the work and checks it | Lead, coordinator |
| Agent | Everyone else in a team or a run | Worker, subagent |
| Cheaper model for the legwork | The second, smaller model a chat hands its searching and log reading to | Sidekick |
| Permission mode | What an agent may do without asking | Permissions level, stance |
| Full access | The mode that never asks | Bypass |
| Bot: Work, Settings, Hire | A bot's pages, and making a new one | Home, Files, Setup, Create |
| Folder | Bots kept together in the sidebar; one bot is in one folder at most | Group, section |
| Done, open, next | The line over the message box: how many steps are done, how many are open, which is next. It says only what the agent, the team or the app has on record, and is not there when that is nothing | Status bar, progress bar, summary |
| Step | One line of an agent's own list. In a team or a run it is a task | To-do, checklist item |
| Ended | A turn that is over while steps are open or none are known. Done is for steps that are all done | Completed, finished |
| Continue | Sends "continue" to the agent of this chat, once, because a person pressed it. After a normal end it is offered only while the agent's own steps are open. The app never presses it after a normal end | Resume, proceed |
| Fixes | Recurring friction and suggested fixes logged by bots, under Bots | Patches, autofixes, issues |
| Right panel | The panel beside the chat | Side panel, right sidebar |
| Bot | The tab of the right panel, in a bot's chat, with its Work, Chats, Apps and Settings | Inspector |
| Check-in | A bounded, scheduled follow-up a bot sets in its chat | Wake, poll, cron |
| Share… | Letting other people into a session | Share session… |
| Mark as read, Mark as unread | | Mark read, mark unread |

- Sentence case everywhere, menus included. Capitals are for names of products, agents, people and organizations, for buttons quoted in a sentence, and for keys.
- A bot may have a lead: that is a bot, and keeps the word.
- What a person types or a program reads keeps its old name: `/swarm`, `terminalx cloud resume`, settings keys, links, and what is sent to agents.
- When a name changes, the old one stays a search word in Settings and in the command palette.
