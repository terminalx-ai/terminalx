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

```bash
# macOS / Linux example
node bench/suite/run.mjs \
  --scenario cold-start,memory,survival \
  --mode live \
  --runtime ./target/release/terminalx-serve \
  --ready-marker "listening|ready" \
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
  --runs 5 `
  --out .\bench-live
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
  --warmup <n>           Warmup iterations excluded from stats (default: 1)
  --mode <mode>          synthetic | live (default: synthetic)
  --binary <path>        Path to TerminalX binary for --mode live
  --runtime <path>       Path to TerminalX daemon/runtime for --mode live
  --ready-marker <re>    Custom ready-marker regex for --mode live
  --args <str>           Extra space-separated arguments for live target
  --timeout-ms <n>       Per-iteration timeout in ms (default: 15000)
  --out <dir>            Directory to write results.json and report.md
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
