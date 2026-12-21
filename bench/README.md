# TerminalX Benchmarks

This directory houses two benchmark suites:

- **`bench/suite/`** — Open, reproducible, cross-platform performance & reliability benchmark suite (Node.js 20+ ESM, zero external npm dependencies).
- **`bench/orchestration/`** — Multi-agent orchestration evaluation tasks and reference patches.

---

## Quick Start (`bench/suite/`)

Requires **Node.js 20 or newer** with no extra package installation.

### macOS & Linux

```bash
# Run all 5 scenarios in fast, deterministic synthetic mode
node bench/suite/run.mjs --scenario all --mode synthetic --runs 5 --out ./bench-results

# Run a single scenario or a comma-separated subset
node bench/suite/run.mjs --scenario cold-start,first-word --mode synthetic --runs 10

# Run automated self-tests
node --test bench/suite/run.test.mjs
```

### Windows (PowerShell)

```powershell
# Run all 5 scenarios in synthetic mode
node bench\suite\run.mjs --scenario all --mode synthetic --runs 5 --out .\bench-results

# Run automated self-tests
node --test bench\suite\run.test.mjs
```

### Live Mode (Targeting a Built TerminalX Binary or Runtime)

Point `--mode live` at a compiled TerminalX desktop binary (`--binary`) or daemon/runtime binary (`--runtime`). Every iteration receives a fresh, isolated temporary `TERMINALX_HOME` directory that is removed on teardown.

For `survival` in `--mode live`, stream sequence continuity requires either:
- an explicit sequence probe command via `--probe-cmd "<cmd>"` (tokenized directly without invoking a shell), `--probe-bin <path> --probe-arg <arg>`, or `TERMINALX_SURVIVAL_PROBE_CMD` that emits JSON-lines `{"seq": N}` across the restart/handover (the suite spawns the probe directly with `shell: false` and a minimal sanitized environment containing `TERMINALX_HOME` and `TERMINALX_SURVIVAL_STATE_FILE` — never inheriting credential tokens), **or**
- JSON-lines `{"seq": N}` emitted directly on stdout by the live daemon across restarts.

When no live sequence probe is configured and the target does not stream `{"seq": N}`, the sequence continuity check is honestly reported as `UNSUPPORTED` (`supported: false, passed: null`) rather than faking a pass.

```bash
# macOS / Linux example (with working live sequence probe fixture)
node bench/suite/run.mjs \
  --scenario cold-start,memory,survival \
  --mode live \
  --runtime ./target/release/terminalx-serve \
  --ready-marker "listening|ready" \
  --probe-cmd "node bench/suite/fixtures/live-seq-probe.mjs" \
  --runs 5 \
  --out ./bench-live

# Or pass executable + arguments explicitly without command tokenization
node bench/suite/run.mjs \
  --scenario survival \
  --mode live \
  --runtime ./target/release/terminalx-serve \
  --ready-marker "listening|ready" \
  --probe-bin node \
  --probe-arg bench/suite/fixtures/live-seq-probe.mjs \
  --probe-arg --interval-ms \
  --probe-arg 20 \
  --runs 5 \
  --out ./bench-live
```

```powershell
# Windows PowerShell example
node bench\suite\run.mjs `
  --scenario cold-start,memory,survival `
  --mode live `
  --runtime .\target\release\terminalx-serve.exe `
  --ready-marker "listening|ready" `
  --probe-cmd "node bench\suite\fixtures\live-seq-probe.mjs" `
  --runs 5 `
  --out .\bench-live
```

---

## Published Baseline

Real-machine reproducible baseline artifacts live in [`bench/results/`](./results/):

- **Markdown report:** [`bench/results/apple-silicon-baseline.md`](./results/apple-silicon-baseline.md)
- **Structured JSON:** [`bench/results/apple-silicon-baseline.json`](./results/apple-silicon-baseline.json)

> **Measurement mode disclosure:** The published baseline was captured in **`synthetic` mode** (deterministic local harness fixtures with zero external network/API dependencies, 5 measured iterations + 1 warmup excluded) on **Apple M3 Max (16 logical cores, 128 GB RAM, macOS `darwin 25.3.0` / `arm64`, Node.js `v24.20.0`)**. Live desktop/daemon timings (`--mode live`) depend on the compiled target binary and optional `--probe-cmd` stream continuity probe and should not be conflated with synthetic harness baselines.

| Scenario (Synthetic) | Key Metric | p50 | p95 | Verification |
| :--- | :--- | ---: | ---: | :--- |
| `cold-start` | `cold_start_ms` | **30.96 ms** | 34.44 ms | PASS (0 orphan PIDs) |
| `memory` | `idle_rss_mb` -> `active_rss_mb` | **47.09 -> 65.73 MB** | 47.24 -> 65.91 MB | PASS (+18.52 MB delta, 0 orphans) |
| `first-word` | `cold` -> `warm` (`standby_speedup_ratio`) | **32.26 -> 0.69 ms (46.04x)** | 36.78 -> 0.80 ms | PASS (0 orphan providers) |
| `diff-render` | `parse_index_200f_ms` / `virtual_frame_p95_ms` | **2.07 ms** / **0.0011 ms** | 4.73 ms / **0.0014 ms** | PASS (12.16M lines/s; well within 16.67 ms 60 fps budget) |
| `survival` | `handoff_ms` (`dropped_sequences` / `duplicate_sequences`) | **90.09 ms** (`0` / `0`) | 124.07 ms | PASS (78 frames: 39 pre / 39 post, 0 orphans) |

### Reproduce and Compare Against the Published Baseline

Write your local reproduction run to a separate output file (`bench/results/local-run.json` / `bench/results/local-run.md`) so the committed baseline stays intact for `--compare`:

```bash
# Capture a fresh local synthetic run without overwriting the committed baseline
node bench/suite/run.mjs \
  --iterations 5 \
  --warmup 1 \
  --output bench/results/local-run.json \
  --markdown bench/results/local-run.md

# Compare your local run against the published baseline
node bench/suite/run.mjs \
  --compare bench/results/apple-silicon-baseline.json bench/results/local-run.json
```

---

## Scenarios & Methodology

Every scenario executes `warmup + runs` iterations (default `--warmup 1 --runs 5`). Warmup samples are recorded separately in `warmupSamples` and **excluded** from `min`, `max`, `mean`, `stddev`, `p50`, `p95`, and `p99`. Percentiles use exact linear interpolation (NIST / R-7 method).

| Scenario | File | What It Measures | Key Verification Checks |
| :--- | :--- | :--- | :--- |
| `cold-start` | `scenarios/cold-start.mjs` | Process spawn -> ready-marker / first-frame latency with an isolated temp `TERMINALX_HOME` per run. | Zero orphan PIDs after teardown. |
| `memory` | `scenarios/memory.mjs` | Idle RSS, active-load RSS, delta RSS, and peak RSS sampled via `/proc/<pid>/status` (Linux), `ps -o rss=` (macOS), or PowerShell/WMI (Windows), plus Node heap/RSS breakdown. | OS RSS sampler active; zero orphan PIDs after teardown. |
| `first-word` | `scenarios/first-word.mjs` | Prompt submit -> first streamed token delta latency comparing cold provider launch vs standby pre-warmed launch over a deterministic `stream-json` protocol. | Standby pre-warm faster than cold launch; zero orphan providers. |
| `diff-render` | `scenarios/diff-render.mjs` | Deterministic multi-file unified diff parsing, hunk indexing, throughput (`lines/sec`) on 50 files / 5,000 lines and 200 files / 20,000 lines, plus 120 virtualized 60-row scroll slices. | Virtualized viewport p95 <= **16.67 ms** (60 fps budget); exact file/line parse integrity. |
| `survival` | `scenarios/survival.mjs` | Daemon/session continuity across a simulated runtime restart / `exec()` handover with live sequence streaming and managed child workers. | Zero dropped or duplicate sequence numbers; generation transitioned cleanly; zero orphan/ghost child PIDs after teardown. |

### Privacy & Reproducibility Guarantees

- `results.json` and `report.md` record OS platform/release/arch, CPU model/core count, total RAM, Node.js version, git commit SHA, and UTC timestamp.
- Hostnames, usernames, local IP addresses, and absolute user directory paths are **never** written into output reports.

---

## CLI Reference

```text
node bench/suite/run.mjs [options]
node bench/suite/run.mjs --compare <baseline.json> <current.json> [--out <dir>]

Options:
  --scenario <list>      all | cold-start | memory | first-word | diff-render | survival
  --runs <n>             Measured iterations per scenario (default: 5)
  --iterations <n>       Alias for --runs
  --warmup <n>           Warmup iterations excluded from stats (default: 1)
  --mode <mode>          synthetic | live (default: synthetic)
  --binary <path>        Path to TerminalX binary for --mode live
  --runtime <path>       Path to TerminalX daemon/runtime for --mode live
  --ready-marker <re>    Custom ready-marker regex for --mode live
  --probe-cmd <cmd>      Sequence probe command (parsed directly without a shell) emitting
                         JSON-lines {"seq": N} for live survival
                         (also configurable via TERMINALX_SURVIVAL_PROBE_CMD)
  --probe-bin <path>     Executable path for live survival sequence probe (no shell)
  --probe-arg <arg>      Repeatable argument passed to --probe-bin
  --args <str>           Extra space-separated arguments for live target
  --timeout-ms <n>       Per-iteration timeout in ms (default: 15000)
  --out <dir>            Directory to write results.json and report.md
  --output <file>        Explicit output file path for JSON results
  --markdown <file>      Explicit output file path for Markdown report
  --compare <a> <b>      Compare two results.json files
  --threshold <pct>      Noise threshold % for --compare status (default: 2)
  -h, --help             Print CLI help
```

---

## Comparing Two Benchmark Runs

Save a baseline before your change and a current run after, then diff them:

```bash
node bench/suite/run.mjs --scenario all --mode synthetic --runs 5 --out ./bench-base
# ... apply changes ...
node bench/suite/run.mjs --scenario all --mode synthetic --runs 5 --out ./bench-curr

# Print Markdown comparison table (and optionally write comparison.md + comparison.json)
node bench/suite/run.mjs \
  --compare ./bench-base/results.json ./bench-curr/results.json \
  --out ./bench-diff
```

Each metric is classified using its direction (`lower_is_better` for latencies, memory, and error counts; `higher_is_better` for throughput and speedup ratios) against `--threshold` (default `+/-2%`):

- **IMPROVED** — performance improved beyond the threshold.
- **REGRESSED** — performance regressed beyond the threshold.
- **NEUTRAL** — within `+/-threshold%`.

---

## `results.json` Schema (`1.0.0`)

```json
{
  "schemaVersion": "1.0.0",
  "suite": "terminalx-benchmark-suite",
  "environment": {
    "platform": "darwin",
    "release": "24.3.0",
    "arch": "arm64",
    "cpuModel": "Apple M3 Max",
    "cpuCount": 14,
    "totalMemoryMb": 36864,
    "nodeVersion": "v22.14.0",
    "gitSha": "0123456789abcdef0123456789abcdef01234567",
    "gitShortSha": "0123456789ab",
    "gitDirty": false,
    "timestamp": "2026-01-15T12:00:00.000Z"
  },
  "config": {
    "mode": "synthetic",
    "runs": 5,
    "warmup": 1,
    "scenarios": ["cold-start", "memory", "first-word", "diff-render", "survival"],
    "hasCustomTarget": false
  },
  "durationMs": 2150.42,
  "allChecksPassed": true,
  "scenarios": {
    "cold-start": {
      "id": "cold-start",
      "name": "Cold Start Latency",
      "description": "...",
      "mode": "synthetic",
      "metrics": {
        "cold_start_ms": {
          "unit": "ms",
          "direction": "lower_is_better",
          "count": 5,
          "min": 31.2,
          "max": 38.9,
          "mean": 34.1,
          "stddev": 2.9,
          "p50": 33.4,
          "p95": 38.1,
          "p99": 38.7,
          "samples": [33.4, 31.2, 34.8, 32.2, 38.9],
          "warmupSamples": [46.5]
        }
      },
      "checks": [
        {
          "name": "Zero orphan processes after teardown",
          "passed": true,
          "detail": "0 orphan PID(s) across 6 cold starts"
        }
      ],
      "highlights": ["..."],
      "metadata": {}
    }
  }
}
```
