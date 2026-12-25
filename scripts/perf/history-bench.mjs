#!/usr/bin/env node
// How long the runtime takes to hand a chat's history to the app: the real
// `terminalx-serve` binary, over its real socket, on copies of real logs in a
// home folder of its own (removed afterwards). Nothing of the logs is printed.
//
//   node scripts/perf/history-bench.mjs --bin before=/path/terminalx-serve --bin after=/path/terminalx-serve \
//     --log huge=~/.raccoon/sessions/<session>/<tab>.jsonl --runs 5 --out history.json
//
// A binary that has the history as shown (`eventsOpen` with `shown`) is asked for
// it, as the app does; one that has not is asked as the app asked before.
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { load, serveRuntime } from "./runtime.mjs";

const args = process.argv.slice(2);
const all = (name) => args.flatMap((arg, i) => (arg === `--${name}` ? [args[i + 1]] : []));
const named = (value) => [value.slice(0, value.indexOf("=")), resolve(value.slice(value.indexOf("=") + 1).replace(/^~(?=\/)/, homedir()))];
const bins = Object.fromEntries(all("bin").map(named));
const logs = Object.fromEntries(all("log").map(named));
const runs = Number(all("runs").at(-1) ?? 5);
const samples = {};
const keep = all("keep").at(-1);
const servers = [];
try {
  for (const [bin, path] of Object.entries(bins)) servers.push(await serveRuntime(bin, path, logs));
  for (let i = 0; i < runs; i++) {
    for (const name of Object.keys(logs)) {
      // The binaries take turns, and take turns at going first, so whatever else this computer does falls on each alike.
      for (const server of i % 2 ? [...servers].reverse() : servers) {
        const { bin } = server;
        const { body, ...result } = await load(server, name);
        ((samples[name] ??= {})[bin] ??= []).push(result);
        if (keep && i === 0) { await mkdir(keep, { recursive: true }); await writeFile(join(keep, `${name}.${bin}.json`), body, { mode: 0o600 }); }
      }
    }
  }
} finally {
  await Promise.all(servers.map(({ stop }) => stop()));
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [name, byBin] of Object.entries(samples)) {
  console.log(`\n${name}`);
  for (const [bin, results] of Object.entries(byBin)) {
    const of = (key) => median(results.map((result) => result[key]));
    const totals = results.map((result) => result.total);
    console.log(`  ${bin.padEnd(8)} total ${of("total").toFixed(0).padStart(6)} ms (${Math.min(...totals).toFixed(0)}–${Math.max(...totals).toFixed(0)})   prepare ${of("prepare").toFixed(0).padStart(5)}   transfer ${of("transfer").toFixed(0).padStart(5)}   ${(of("bytes") / 1e6).toFixed(1)} MB in ${of("trips")} trips`);
  }
}
const out = all("out").at(-1);
if (out) { await mkdir(dirname(resolve(out)), { recursive: true }); await writeFile(out, `${JSON.stringify({ at: new Date().toISOString(), runs, samples }, null, 1)}\n`); }
