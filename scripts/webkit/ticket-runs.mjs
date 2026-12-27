#!/usr/bin/env node
// Cloud automations that tickets start: the tickets at work, setting one up,
// the organization's list and its spending caps. The real components in
// WebKit, light and dark, wide and narrow, with invented data and no server.
//
// Each view stays inside the window, no text of it is cut off or too faint to
// read, and what can be pressed can be reached and pressed from the keyboard.
//
// Set TICKET_RUNS_SHOTS to a directory to also save a picture of each case.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const shots = process.env.TICKET_RUNS_SHOTS;
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CloudSchedulesDialog } from '/src/components/cloud/CloudSchedulesDialog.tsx';
import { OrganizationAutomationsList } from '/src/components/automations/OrganizationAutomationsList.tsx';
import { OrganizationCompute } from '/src/components/settings/OrganizationCompute.tsx';
import { organizationCompute } from '/src/lib/organizationCompute.ts';
import { ConfirmDialogHost } from '/src/components/ui/ConfirmDialog.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { api } from '/src/lib/api.ts';
import { bootAccount } from '/src/lib/account.ts';
import { refreshDataPrivacy } from '/src/lib/dataPrivacy.ts';
import '/src/styles/app.css';
const params = new URLSearchParams(location.search);
const view = params.get('view');
document.documentElement.dataset.theme = 'den';
document.documentElement.dataset.mode = params.get('mode');
const calls = window.ticketCalls = [];
const estimate = {currency:'EUR',hourlyMicros:120000,perRunMaxMinutes:105,createPerRunMinutes:20,perRunMaxMicros:210000,monthlyRuns:720,monthlyMaxMicros:151200000,keepsMachineRunning:false,runningSlots:1,maxRunsPerDay:24};
const capped = params.has('capped');
const automation = {id:'schedule_1',defaultBranchProtected:false,workspaceId:'w1',name:'Take tickets that are ready',createdBy:'u1',creator:{userId:'u1',displayName:'Robin Vale'},updatedAt:5,agent:'claude',mode:'auto',promptBytes:60,workspaceMode:'fresh',archiveOnPrMerge:true,
  githubTrigger:{repositoryId:'row1',event:'issueReady',filters:[{field:'label',operator:'is',value:'agent-ready'},{field:'label',operator:'is-not',value:'blocked'}],allowForkPullRequests:false},
  schedule:null,missedRunPolicy:'skip',completionPolicy:'suspend',maxRunMinutes:60,state:'active',nextRunAt:null,estimate,lastRun:null,
  autopilot:{merge:'verified',mergeMethod:'squash',maxReviewRounds:3,acceptLocalChecks:false,protectedPaths:[],requiredChecks:['test']},
  ticketLimits:{maxParallel:2,maxRunsPerDay:12,maxAwakeMinutes:240,maxDailySpendMicros:5000000},
  tickets:{working:1,asleep:2,needsYou:2,queued:2},spend:{currency:'EUR',last24hMicros:capped?5120000:1870000,monthMicros:41200000,dailyCapMicros:5000000}};
if (params.has('alarm')) Object.assign(automation,{state:'paused',pausedReason:'merged-outside',pausedDetail:{ref:'main',kind:'branch',commit:'9c04be1aa77d0e55c1f0',at:1798100000000,by:'robin-vale',url:'https://github.com/acme/app/commit/9c04be1aa77d0e55c1f0'}});
const nightly = {...automation,id:'schedule_2',name:'Nightly dependency check',githubTrigger:null,workspaceMode:'existing',autopilot:undefined,ticketLimits:undefined,tickets:undefined,spend:undefined,
  schedule:{preset:'daily',hour:3,minute:0,weekdays:[],timezone:'UTC'},lastRun:{id:'n1',scheduledFor:1798000000000,trigger:'schedule',state:'completed'}};
const issue = (number,title) => ({number,title,url:'https://github.com/acme/app/issues/'+number});
const base = {scheduledFor:1798000000000,trigger:'github',state:'working'};
const runs = [
  {...base,id:'r-work',workspaceId:'vm-1',phase:'working',needs:'nothing',issue:issue(212,'Show the total of an order in the currency it was placed in'),awakeSeconds:1380,costMicros:46000,workBranch:'terminalx/ticket-212'},
  {...base,id:'r-queued',state:'queued',workspaceId:null,phase:'queued',waitReason:'parallel',issue:issue(219,'Remember the last filter'),awakeSeconds:0,costMicros:0},
  {...base,id:'r-cap',state:'queued',workspaceId:null,phase:'queued',waitReason:'spend-cap',note:"The organization's daily spending cap leaves no room for another hour.",issue:issue(220,'Export the list as CSV'),awakeSeconds:0,costMicros:0},
  {...base,id:'r-asleep',workspaceId:'vm-2',phase:'asleep',needs:'checks',issue:issue(208,'Retry an upload that was cut off'),pr:{number:231,url:'https://github.com/acme/app/pull/231'},awakeSeconds:4260,costMicros:142000},
  {...base,id:'r-asks',workspaceId:'vm-3',phase:'needs-you',needs:'person',awake:false,note:'The ticket names two endpoints, /v1/orders and /v2/orders. Which one should change?',issue:issue(205,'Return 404 for an unknown order instead of an empty answer'),awakeSeconds:2700,costMicros:90000},
  {...base,id:'r-ready',workspaceId:'vm-4',phase:'ready',needs:'person',note:'Reviewed and checked. It changes a migration, so the merge is yours.',issue:issue(199,'Store the time zone of an account'),pr:{number:228,url:'https://github.com/acme/app/pull/228'},awakeSeconds:7320,costMicros:244000},
  {...base,id:'r-new',workspaceId:'vm-5',phase:'rehearsing-merge',waitReason:'moon-phase',issue:issue(201,'A_very_long_identifier_without_any_space_that_has_to_wrap_somewhere_or_it_would_push_the_row_out_of_the_window'),awakeSeconds:600,costMicros:20000},
  {...base,id:'r-merged',state:'completed',workspaceId:'vm-6',phase:'merged',issue:issue(190,'Fix the typo on the sign-in page'),pr:{number:222,url:'https://github.com/acme/app/pull/222'},awakeSeconds:1500,costMicros:50000,archivedAt:1798000000000},
  {...base,id:'r-on',state:'failed',category:'agent-exited',workspaceId:'vm-8',phase:'ended',awake:true,issue:issue(188,'Load the settings only once'),awakeSeconds:5400,costMicros:180000},
  {...base,id:'r-failed',state:'failed',category:'agent-failed',workspaceId:'vm-7',phase:'ended',issue:issue(187,'Sort the list by date'),awakeSeconds:900,costMicros:30000,archiveAt:1798260000000,skippedEvents:2},
];
api.accountStatus = async () => ({state:'signed-in',identity:{email:'fixture@example.test',name:'Fixture',organization:'Acme',organizationId:'o1'},context:{account:'fixture',scope:'profile',revision:'r1'},organizations:[{id:'o1',name:'Acme',role:'owner',isPersonal:false,cloud:{enabled:true,flags:{}}}],phase2Readiness:{o1:['cloud.automations.organization.v1','cloud.automations.fresh-workspace.v1','cloud.automations.github-trigger.v1','cloud.automations.tickets.v1']},ticketAgents:{o1:['claude']},expiresAt:null,lastError:null});
api.cloudAutomations = async () => ({schedules:view==='list'?[automation,nightly]:[automation]});
api.cloudAutomation = async () => ({schedule:automation,runs});
api.cloudAutomationRunStop = async (org,schedule,run) => {calls.push({kind:'stop',org,schedule,run});return {...runs.find(each=>each.id===run),state:'canceled',phase:'ended',category:'stopped-by-user'};};
api.cloudAutomationRunStartNow = async (org,schedule,run) => {calls.push({kind:'start',run});return {...runs.find(each=>each.id===run),phase:'starting',waitReason:undefined};};
api.cloudWorkspaces = async () => ({workspaces:[]});
api.cloudCatalogLoad = async () => null;
api.cloudCatalogSave = async () => {};
api.cloudProviders = async () => ({providers:[]});
api.cloudWorkspaceRepositories = async () => ({configured:true,repositories:[{id:'row1',fullName:'acme/app',state:'accessible'}]});
api.cloudAutomationEstimate = async () => ({estimate,supported:true,nextRunAt:null});
api.cloudAutomationCreate = async (input) => {calls.push({kind:'create',input});return automation;};
const policy = {policy:{version:3,maxWorkspaces:40,maxRunningWorkspaces:12,maxRunningWorkspacesPerMember:null,maxCreatesPerMemberPerHour:null,maxCreatesPerMemberPerDay:null,maxDailyAutomationSpendMicros:25000000,maxMonthlyAutomationSpendMicros:null,maxIdleSuspendMinutes:30,allowedMachineClasses:{},allowedLocations:{},provisioningPaused:false,pausedReason:null,pausedAt:null,pausedBy:null,updatedBy:null,updatedAt:1},canEdit:true,counts:{workspaces:14,running:5},workspaceCeiling:null,noLimitAware:true,runningWorkspaceCeiling:null,createBudgetDefaults:null,automationSpend:{currency:'EUR',last24hMicros:6420000,monthMicros:118300000},contextRevision:'r1'};
organizationCompute.policy = async () => policy;
organizationCompute.usage = async () => ({generatedAt:1798000000000,period:{start:1796083200000,end:1798000000000},counts:policy.counts,providers:[],workspaces:[],retained:[],alerts:[],contextRevision:'r1'});
await refreshDataPrivacy();await bootAccount();
const page = view === 'list'
  ? <div className="min-h-screen bg-background p-4"><OrganizationAutomationsList organizationId="o1" listVersion={0} locals={[]} localLoading={false} onSelectLocal={()=>{}} /></div>
  : view === 'compute' ? <div className="mx-auto min-h-screen max-w-2xl bg-background p-4"><OrganizationCompute contextRevision="r1" organizationId="o1" /></div>
  : <CloudSchedulesDialog orgId="o1" workspaceId="w1" name="App template" onClose={()=>{}} />;
createRoot(document.getElementById('root')).render(<TooltipProvider>{page}<ConfirmDialogHost /></TooltipProvider>);
`;

const stub = readFileSync(new URL("./tauri-stub.js", import.meta.url), "utf8");
const server = await createCheckServer({
  server: { host: "127.0.0.1" },
  plugins: [{
    resolveId(id) { if (id === "/ticket-runs-page.tsx") return "\0ticket-runs-page.tsx"; },
    async load(id) { if (id === "\0ticket-runs-page.tsx") return (await transformWithEsbuild(entry, "ticket-runs-page.tsx", { loader: "tsx", jsx: "automatic" })).code; },
    configureServer(dev) {
      dev.middlewares.use("/ticket-runs-test", async (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end(await dev.transformIndexHtml("/ticket-runs-test", '<div id="root"></div><script type="module" src="/ticket-runs-page.tsx"></script>'));
      });
    },
  }],
});

/** Texts under `root` too faint against what is really behind them (WCAG AA), those cut off without a full title, and what reaches past its own box. */
const unreadable = (root) => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, below) => top.slice(0, 3).map((value, at) => value * top[3] + below[at] * (1 - top[3]));
  const backdrop = (element) => {
    const layers = [];
    for (let at = element; at; at = at.parentElement) layers.push(rgba(getComputedStyle(at).backgroundColor));
    return layers.reverse().reduce((below, layer) => over(layer, below), [255, 255, 255]);
  };
  const light = (color) => {
    const [r, g, b] = color.map((value) => { const part = value / 255; return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const faint = [];
  const cut = [];
  const spilled = [];
  for (const element of root.querySelectorAll("*")) {
    const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent.trim()).join(" ").trim();
    const box = element.getBoundingClientRect();
    // The dialog clips what reaches past it, so its own width says nothing: each part is held to the group it is in.
    const group = element.parentElement?.closest("fieldset, li, details, form, [role=dialog], [role=alertdialog]")?.getBoundingClientRect();
    if (group && box.width && !element.closest(".sr-only, table, svg, [aria-hidden=true]") && (box.right > group.right + 1 || box.left < group.left - 1)) spilled.push(own.slice(0, 60) || element.getAttribute("aria-label") || element.tagName);
    if (!own || !box.width || !box.height || element.closest(".sr-only, [disabled], [aria-disabled=true], option")) continue;
    // A row that is off is dimmed as a whole; its words are not what is measured here.
    if ([...function* () { for (let at = element; at; at = at.parentElement) yield Number(getComputedStyle(at).opacity); }()].some((opacity) => opacity < 1)) continue;
    const behind = backdrop(element);
    const [one, other] = [light(over(rgba(getComputedStyle(element).color), behind)), light(behind)].sort((a, b) => b - a);
    const ratio = (one + 0.05) / (other + 0.05);
    // The app's red buttons and the "Cloud" badge have one colour everywhere, set in the theme and not here.
    const house = element.closest("button.text-destructive, .bg-accent\\/10");
    if (ratio < 4.5 && !house) faint.push(`${ratio.toFixed(2)} ${own.slice(0, 60)}`);
    if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible" && !element.title && !element.closest("summary, table")) cut.push(own.slice(0, 60));
  }
  return { faint, cut, spilled };
};

const inside = (element) => {
  const box = element.getBoundingClientRect();
  return box.left >= -1 && box.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
};

let browser;
const problems = [];
try {
  await server.listen();
  browser = await launch();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}/ticket-runs-test`;

  const check = async (mode, width) => {
    const name = `${mode}-${width}`;
    const open = async (view, extra = "") => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: mode });
      page.setDefaultTimeout(10_000);
      page.on("pageerror", (error) => problems.push(`${name} ${view}: ${error.message}`));
      await page.addInitScript(`window.__PW_FIXTURE__={cloud:true};${stub}`);
      await page.goto(`${origin}?view=${view}&mode=${mode}${extra}`);
      return page;
    };
    const look = async (page, locator, what, { tall = false } = {}) => {
      assert(await locator.evaluate(inside), `${name} ${what}: inside the window, nothing sideways`);
      const { faint, cut, spilled } = await locator.evaluate(unreadable);
      if (faint.length) problems.push(`${name} ${what}: too faint: ${[...new Set(faint)].join(" | ")}`);
      if (spilled.length) problems.push(`${name} ${what}: past its box: ${[...new Set(spilled)].join(" | ")}`);
      if (cut.length) problems.push(`${name} ${what}: cut off: ${[...new Set(cut)].join(" | ")}`);
      if (!shots) return;
      // The dialog scrolls inside; for a picture of all of it, it is let grow. Its width and everything in it stay.
      const grown = tall && await page.addStyleTag({ content: "[role=dialog]{max-height:none!important}" });
      if (grown) await page.setViewportSize({ width, height: 3200 });
      const box = await locator.boundingBox();
      if (grown) await page.setViewportSize({ width, height: Math.ceil(box.height) + 48 });
      await page.screenshot({ path: join(shots, `${what.replace(/ /g, "-")}-${name}.png`), animations: "disabled" });
      if (grown) {
        await grown.evaluate((style) => style.remove());
        await page.setViewportSize({ width, height: 900 });
      }
    };

    // The tickets at work.
    let page = await open("dialog");
    const dialog = page.getByTestId("cloud-schedules-dialog");
    await dialog.getByRole("button", { name: "Show tickets" }).click();
    await dialog.getByTestId("automation-run-r-asks").waitFor();
    const order = await dialog.getByRole("list", { name: "Tickets" }).getByRole("listitem").evaluateAll((rows) => rows.map((row) => row.dataset.testid));
    assert.deepEqual(order.slice(0, 2), ["automation-run-r-asks", "automation-run-r-ready"], `${name}: what waits for a person is first`);
    assert.deepEqual(order.slice(-2), ["automation-run-r-merged", "automation-run-r-failed"], `${name}: what is over is last`);
    assert.equal(await dialog.getByText(/Storage and model usage are not included/).count(), 1, `${name}: what a cost leaves out is said once`);
    await look(page, dialog, "tickets", { tall: true });
    // What a task may do and cost waits behind its own row.
    await dialog.getByRole("button", { name: "Take tickets that are ready", exact: true }).click();
    const limits = dialog.getByTestId("ticket-limits");
    await limits.getByRole("button", { name: "Limits" }).focus();
    await page.keyboard.press("Enter");
    await limits.getByText(/One ticket: at most 240 minutes/).waitFor();
    // Stop from the keyboard alone: reached by Tab, pressed, answered.
    const stop = dialog.getByRole("button", { name: "Stop #205" });
    await stop.focus();
    await page.keyboard.press("Enter");
    const question = dialog.getByRole("alert");
    await question.getByText(/^Stop #205\?/).waitFor();
    await look(page, question, "stop question");
    await question.getByRole("button", { name: "Stop the ticket" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.ticketCalls.some((call) => call.kind === "stop" && call.run === "r-asks"));
    await page.close();

    page = await open("dialog", "&capped");
    await page.getByText("Daily cap reached").waitFor();
    await look(page, page.getByTestId("ticket-automation-summary"), "cap reached");
    await page.close();

    page = await open("dialog", "&alarm");
    const alarmed = page.getByTestId("cloud-schedule-schedule_1");
    await alarmed.getByText(/Something reached main \(9c04be1aa7\)/).waitFor();
    await alarmed.getByRole("button", { name: "Open commit 9c04be1aa7 on GitHub" }).waitFor();
    await look(page, alarmed, "alarm");
    await page.close();

    // Setting one up.
    page = await open("new");
    const form = page.getByTestId("cloud-schedules-dialog");
    await form.getByRole("button", { name: /New scheduled task/ }).click();
    await form.getByLabel("Name", { exact: true }).fill("Take tickets that are ready");
    await form.getByLabel("Prompt", { exact: true }).fill("Fix the ticket. Keep the change small and add a test.");
    const timer = form.getByRole("radio", { name: "Schedule", exact: true });
    await timer.focus();
    await page.keyboard.press("ArrowDown");
    const ticket = form.getByRole("radio", { name: "A ticket is ready", exact: true });
    await form.getByRole("group", { name: "Ticket trigger" }).waitFor();
    assert.equal(await ticket.getAttribute("aria-checked"), "true", `${name}: the trigger is chosen with the arrow keys`);
    await form.getByRole("combobox", { name: "GitHub repository" }).click();
    await page.getByRole("option", { name: "acme/app" }).click();
    await form.getByLabel("Label that starts a ticket").fill("agent-ready");
    await form.getByLabel("Spend per day").fill("5");
    await form.getByTestId("cloud-schedule-cost").getByText(/One ticket: at most 240 minutes/).waitFor();
    await look(page, form, "new", { tall: true });
    // Merging without a person is asked for, over the dialog, and "no" is where the keyboard's Escape goes.
    const merge = form.getByRole("radiogroup", { name: "When a run is ready to merge" });
    await merge.getByRole("radio", { name: "Merge when verified" }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.waitFor();
    await look(page, confirm, "merge question");
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "detached" });
    assert(await form.isVisible(), `${name}: Escape closes the question alone`);
    assert.equal(await merge.getByRole("radio", { name: "I merge" }).getAttribute("aria-checked"), "true", `${name}: a person still merges`);
    await merge.getByRole("radio", { name: "Merge when verified" }).click();
    await confirm.getByRole("button", { name: "Merge when verified" }).click();
    await form.getByTestId("ticket-verified-rules").waitFor();
    await form.getByTestId("ticket-more-options").locator("summary").focus();
    await page.keyboard.press("Enter");
    await form.getByLabel("Checks that must pass").fill("test");
    await look(page, form, "verified", { tall: true });
    await form.getByRole("checkbox", { name: /every matching ticket/ }).check();
    await form.getByRole("button", { name: "Create automation" }).click();
    await page.waitForFunction(() => window.ticketCalls.some((call) => call.kind === "create"));
    const sent = await page.evaluate(() => window.ticketCalls.find((call) => call.kind === "create").input);
    assert.deepEqual([sent.autopilot.merge, sent.autopilot.requiredChecks, sent.ticketLimits.maxDailySpendMicros, sent.workspaceMode], ["verified", ["test"], 5_000_000, "fresh"], `${name}: what was set is what is sent`);
    await page.close();

    page = await open("list");
    await page.getByText("Take tickets that are ready").waitFor();
    await look(page, page.locator("#root"), "list");
    await page.close();

    page = await open("compute");
    await page.getByRole("group", { name: "Spending caps of ticket automations" }).waitFor();
    await look(page, page.getByRole("group", { name: "Spending caps of ticket automations" }), "organization caps");
    await page.close();
    console.log(`ok ticket-runs ${name}`);
  };

  // Two at a time: four pages of WebKit at once starve each other's timers on a small runner.
  await Promise.all([check("dark", 1100), check("light", 390)]);
  await Promise.all([check("light", 1100), check("dark", 390)]);
  assert.deepEqual(problems, []);
} finally {
  await browser?.close();
  await server.close();
}
