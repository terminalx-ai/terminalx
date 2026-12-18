#!/usr/bin/env node
// How a turn that failed or was stopped reads in the chat, in real WebKit through the real Chat
// renderer, dark and light at 1440 wide. Synthetic events only; no app or agent launch.
//   - signed out: the agent says it twice; the turn shows one card, in the agent's own words, with Sign in again first.
//   - stopped by the runtime (SIGTERM, exit 143): a stopped turn and one notice, no error card,
//     timed by the turn's own clock, not by the hours until the stop was noticed.
//   - a transcript saved before that: its turn reads the same way, stopped, with no error card and no 20h.
// `TURN_FAILURES_SAVED_ONLY=1` draws only the saved transcripts and checks nothing (for comparing
// with an older build).
//   node scripts/webkit/chat-turn-failures.mjs
//   WEBKIT_LAYOUT_SCREENSHOTS=/path/to/dir node scripts/webkit/chat-turn-failures.mjs   (keeps the captures)
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transformWithEsbuild } from 'vite';
import { createCheckServer } from './vite-page.mjs';
import { launch } from './harness.mjs';

// What the runtime says, after it sanitizes a turn's end for the chat (src-tauri recovery::sanitize).
const SIGNED_OUT = 'The agent is signed out, or its sign-in expired. Sign in again, then retry.';
const FAILED = 'The agent encountered an error. Review the conversation before continuing.';
const STOPPED = 'The agent process was stopped before this turn finished. Its saved conversation resumes when you send the next message.';
const RESTARTED = 'The workspace runtime restarted and the agent process running this turn ended. Its saved conversation resumes when you send the next message.';

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Chat } from '/src/components/chat/Chat.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { buildTranscript } from '/packages/portable/src/transcript.ts';
import { setPrefs } from '/src/lib/prefs.ts';
import '/src/styles/app.css';
// The prompt went in 21 hours ago; the runtime stopped the agent 20 hours after it.
const start = Date.now() - 21 * 3_600_000;
const at = (s) => new Date(start + s * 1000).toISOString();
let seq = 0;
const ev = (t, payload) => ({ id: 'e' + (++seq), seq, ts: at(t), messageTs: at(t), payload, sessionId: 's', tabId: 't', harness: 'claude' });
const prompt = (t, text) => [ev(t, { type: 'user_message', text, queued: false }), ev(t + 1, { type: 'turn_started' })];
const signedOut = (t, detail, extra = {}) => [
  ev(t, { type: 'recovery', kind: 'signed_out' }),
  ev(t, { type: 'turn_completed', status: 'error', authFailed: true, finalText: ${JSON.stringify(SIGNED_OUT)}, detail, ...extra }),
];
const LATER = 20 * 3600;
// The agent read one file in its first seconds, then nothing more happened until the stop.
const read = () => [
  ev(4, { type: 'tool_call_started', callId: 'r1', name: 'Read', toolType: 'file_read', input: { file_path: '/repo/README.md' } }),
  ev(6, { type: 'tool_call_completed', callId: 'r1', result: { text: '# Example project', isError: false } }),
];
const fixtures = {
  // What the runtime wrote before this fix.
  saved: {
    signin: [...prompt(0, 'Explain how the build is configured'), ...signedOut(2, 'authentication_failed'), ...signedOut(2, 'Not logged in · Please run /login')],
    stop: [
      ...prompt(0, 'List the TODO comments in the parser'),
      ...read(),
      ev(LATER, { type: 'error', message: ${JSON.stringify(FAILED)}, fatal: false }),
      ev(LATER, { type: 'turn_completed', status: 'error', finalText: ${JSON.stringify(FAILED)}, detail: 'provider exited (143)' }),
      ev(LATER + 60, { type: 'status', text: ${JSON.stringify(RESTARTED)} }),
    ],
  },
  // What it writes now, for the same two turns. The duration is the turn's monotonic clock.
  current: {
    signin: [...prompt(0, 'Explain how the build is configured'), ...signedOut(2, 'Not logged in · Please run /login', { durationMs: 1400 })],
    stop: [
      ...prompt(0, 'List the TODO comments in the parser'),
      ...read(),
      ev(LATER, { type: 'turn_completed', status: 'aborted', durationMs: 95_000, detail: 'provider exited (143)' }),
      ev(LATER, { type: 'status', text: ${JSON.stringify(STOPPED)} }),
    ],
  },
};
const root = createRoot(document.getElementById('root'));
window.draw = (variant, scenario) => {
  setPrefs({ foldToolCalls: true, transcriptLayout: 'chat', promptMap: false, turnChanges: false });
  const transcript = buildTranscript(fixtures[variant][scenario], false);
  root.render(<TooltipProvider><div style={{ height: '100vh', display: 'flex' }} className="bg-chat">
    <Chat key={variant + scenario} cwd="/repo" sessionId="s" transcript={transcript} stream={[]} live={false} progressing={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<div className="h-24" />} onSendAgain={() => {}} onRetry={() => {}} onRetryInNewChat={() => {}} signIn={{ label: 'Sign in again', onSignIn: () => {} }} />
  </div></TooltipProvider>);
};
`;

// A free port of its own (createCheckServer): other checks' vite servers may hold the default one.
const server = await createCheckServer({ logLevel: 'error', server: { host: '127.0.0.1', hmr: false }, plugins: [{
  resolveId(id) { if (id === '/chat-turn-failures-test.tsx') return '\0chat-turn-failures-test.tsx'; },
  async load(id) { if (id === '\0chat-turn-failures-test.tsx') return (await transformWithEsbuild(entry, 'chat-turn-failures-test.tsx', { loader: 'tsx', jsx: 'automatic' })).code; },
  configureServer(server) { server.middlewares.use('/chat-turn-failures', async (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(await server.transformIndexHtml('/chat-turn-failures', '<div id="root"></div><script type="module" src="/chat-turn-failures-test.tsx"></script>'));
  }); },
}] });
const savedOnly = process.env.TURN_FAILURES_SAVED_ONLY === '1';
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS ?? await mkdtemp(join(tmpdir(), 'terminalx-turn-failures-'));
await mkdir(shots, { recursive: true });
let browser;
try {
  await server.listen();
  browser = await launch();
  for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(await readFile(new URL('./tauri-stub.js', import.meta.url), 'utf8'));
    await page.addInitScript((theme) => localStorage.setItem('raccoon.prefs', JSON.stringify({ theme })), theme);
    // A cold vite optimises dependencies on the first load.
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/chat-turn-failures`, { timeout: 240_000, waitUntil: 'commit' });
    await page.evaluate((theme) => document.documentElement.setAttribute('data-theme', theme), theme);
    await page.waitForFunction(() => typeof window.draw === 'function', null, { timeout: 120_000 });
    const chat = page.locator('[data-chat-scroller]');
    const draw = async (variant, scenario) => {
      await page.evaluate(([v, s]) => window.draw(v, s), [variant, scenario]);
      await chat.getByTestId('reader-message').first().waitFor({ timeout: 120_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);
      const text = await chat.innerText();
      await page.screenshot({ path: join(shots, `${theme}-${variant}-${scenario}.png`), fullPage: false });
      return text;
    };

    const savedStop = await draw('saved', 'stop');
    await draw('saved', 'signin');
    if (!savedOnly) {
      // A turn saved as failed when the runtime stopped it 20 hours on reads as it is recorded now:
      // stopped, timed to the agent's last activity, no error card, the restart said once.
      assert.ok(!/20h/.test(savedStop), `saved stopped turn claims 20h: ${savedStop}`);
      assert.match(savedStop, /Stopped after 6s/);
      assert.ok(!savedStop.includes('provider exited'), 'no raw exit code on a saved stop');
      assert.ok(!savedStop.includes(FAILED), 'no error card on a saved stop');
      assert.equal(savedStop.split(RESTARTED).length - 1, 1, 'the restart said once');

      const signin = await draw('current', 'signin');
      assert.equal(await chat.getByTestId('turn-failure').count(), 1, 'a signed-out turn shows one card');
      assert.match(signin, /Not logged in · Please run \/login/);
      assert.ok(!signin.includes('authentication_failed'), 'the error code is not shown in place of the agent\'s words');
      // The way out is on the card, first: retrying alone would only fail again.
      const actions = await chat.getByTestId('turn-failure').getByRole('button').allInnerTexts();
      assert.equal(actions[0].trim(), 'Sign in again', `sign-in first: ${actions}`);
      assert.ok(actions.some((text) => text.includes('Retry')), 'Retry still offered');

      const stop = await draw('current', 'stop');
      assert.equal(await chat.getByTestId('turn-failure').count(), 0, 'a stopped turn shows no error card');
      assert.ok(!stop.includes('provider exited'), 'no raw exit code');
      assert.equal(await chat.getByText(STOPPED).count(), 1, 'said once');
      assert.ok(!stop.includes(RESTARTED), 'the restart notice is not stacked on it');
      assert.match(stop, /Stopped after 1m 35s/);
      assert.ok(!/20h/.test(stop));
    }

    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${savedOnly ? 'Saved turn failures drawn' : 'Turn failure checks passed'} in dark and light at 1440. Captures: ${shots}`);
} finally {
  await browser?.close();
  await server.close();
}
