// The checks that wait on a product decision, and the only place that says so.
//
// A parked check stays in its script and runs with it. It is for a behaviour that lost its place in the app and whose
// future someone still has to decide; never for a check that merely fails. So each entry says what it waits on, and
// the failure it is expected to have (`fails`): failing in any other way fails its script like any check. One that
// passes is reported as such, so that its entry is taken out. run-all.mjs prints both at the end of a run.
export const parked = new Map([
  ["split-by-dragging-a-tab", {
    waits: "whether a chat can be dragged again: dragging its tab to the edge split the view, and the strip of tabs went in 3a43c2eda. Split right · Chat still does it, and so does Open side by side in the header's list of chats (#2060)",
    fails: /waiting for getByRole\('tab', \{ name: 'Agent a2'/,
  }],
  ["split-after-restart", {
    waits: "where a split view made in the header is kept: it lives in memory only, so a restart loses it, and keeping it needs a store of its own",
    fails: /waiting for .*split-pane-header-/,
  }],
  ["bot-move-and-github-login", {
    waits: "where a bot is moved or brought back, a listed person's GitHub login is set, and another bot is added to who can ask: only the old settings page does these, and it cannot be opened since bad3aeae5",
    fails: /waiting for getByTestId\('bot-drawer-settings'\)\.getByTestId\('bot-runs-on-cloud'\)/,
  }],
]);

const WAITING = "PARKED, waiting on a product decision: ";
const PASSES = "PARKED, but it passes now: ";

/**
 * Run the parked check `id`: `check(page)`, on a page whose waits are short, since what it waits for is not there.
 * Resolves with 1 for a failure other than the one its entry expects, as `report` counts failures, else 0.
 */
export async function runParked(id, page, check) {
  const entry = parked.get(id);
  if (!entry) throw new Error(`No parked check is named ${JSON.stringify(id)}: parked.mjs lists them.`);
  page.setDefaultTimeout(3_000);
  try {
    await check(page);
  } catch (error) {
    const said = String(error?.message ?? error).replace(/\x1b\[[0-9;]*m/g, "");
    if (entry.fails.test(said)) {
      console.log(`${WAITING}${id}: ${entry.waits}`);
      return 0;
    }
    console.log(`FAIL parked check ${id}: it failed in another way than parked.mjs expects\n${said}`);
    return 1;
  }
  console.log(`${PASSES}${id}: take it out of parked.mjs and make it an ordinary check`);
  return 0;
}

/** The parked checks a script's output tells of, in the two kinds, each once. */
export function parkedIn(text) {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const told = (start) => [...new Set(lines.filter((line) => line.startsWith(start)).map((line) => line.slice(start.length)))];
  return { waiting: told(WAITING), passing: told(PASSES) };
}
