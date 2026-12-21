# TerminalX Benchmark Suite Report

Generated `2026-12-21T14:19:54.271Z` | Mode: `synthetic` | Runs: `5` (+ `1` warmup excluded)

## Environment

| Field | Value |
| :--- | :--- |
| OS | `darwin 25.3.0` (`arm64`) |
| CPU | Apple M3 Max (16 logical cores) |
| Memory | 131072 MB |
| Runtime | Node.js `v24.20.0` |
| Git Commit | `367d9ea4a1ca` |
| Suite Schema | `1.0.0` |

## Summary

| Scenario | Metric | Unit | Min | p50 | p95 | p99 | Mean | StdDev |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `cold-start` | `cold_start_ms` | ms | 29.56 | **30.96** | 34.44 | 34.74 | 31.71 | 2.15 |
| `memory` | `idle_rss_mb` | MB | 47.07 | **47.09** | 47.24 | 47.26 | 47.14 | 0.08 |
| `memory` | `active_rss_mb` | MB | 65.59 | **65.73** | 65.91 | 65.93 | 65.74 | 0.15 |
| `memory` | `rss_delta_mb` | MB | 18.48 | **18.52** | 18.74 | 18.75 | 18.60 | 0.13 |
| `memory` | `peak_rss_mb` | MB | 65.84 | **66.00** | 66.18 | 66.20 | 66.00 | 0.15 |
| `first-word` | `cold_first_word_ms` | ms | 29.93 | **32.26** | 36.78 | 37.36 | 33.04 | 2.87 |
| `first-word` | `warm_first_word_ms` | ms | 0.55 | **0.69** | 0.80 | 0.80 | 0.70 | 0.10 |
| `first-word` | `standby_speedup_ms` | ms | 29.13 | **31.70** | 36.08 | 36.68 | 32.34 | 2.89 |
| `first-word` | `standby_speedup_ratio` | x | 37.28 | **46.04** | 57.79 | 58.20 | 48.12 | 8.76 |
| `diff-render` | `parse_index_50f_ms` | ms | 0.45 | **0.69** | 2.96 | 3.09 | 1.41 | 1.23 |
| `diff-render` | `parse_index_200f_ms` | ms | 1.83 | **2.07** | 4.73 | 4.88 | 2.93 | 1.42 |
| `diff-render` | `throughput_lines_per_sec` | lines/s | 5,123,860 | **12,155,076** | 13,713,101 | 13,756,504 | 10,178,397 | 4,123,194 |
| `diff-render` | `virtual_frame_p95_ms` | ms | 0.0010 | **0.0011** | 0.0014 | 0.0014 | 0.0012 | 0.0002 |
| `survival` | `handoff_ms` | ms | 76.80 | **90.09** | 124.07 | 129.25 | 95.26 | 21.41 |
| `survival` | `dropped_sequences` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |
| `survival` | `duplicate_sequences` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |
| `survival` | `orphan_pids` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |

## Scenario Details & Verification Checks

### Cold Start Latency (`cold-start`)

Measures cold process spawn to ready-marker latency with an isolated temporary TERMINALX_HOME per iteration.

| Check | Status | Details |
| :--- | :--- | :--- |
| Zero orphan processes after teardown | PASS | 0 orphan PID(s) across 6 cold starts |

- p50 cold start: 30.96 ms (p95: 34.44 ms, min: 29.56 ms)

### Memory Footprint (Idle vs Active RSS) (`memory`)

Samples OS Resident Set Size (RSS) via /proc/<pid>/status (Linux), ps (macOS), or PowerShell/WMI (Windows), alongside Node heap/RSS breakdown in synthetic mode.

| Check | Status | Details |
| :--- | :--- | :--- |
| RSS sampling valid (active load measurable) | PASS | Platform darwin, source: process.memoryUsage().rss (libuv kernel RSS fallback), idle=47.09 MB -> active=65.73 MB |
| Zero orphan processes after teardown | PASS | 0 orphan PID(s) across 6 runs |

- Idle RSS p50: 47.09 MB | Active RSS p50: 65.73 MB (delta: +18.52 MB)
- Node breakdown (latest run): idle heap 4.53 MB -> active heap 4.9 MB

### First-Word Streaming Latency (Cold vs Standby) (`first-word`)

Compares prompt submit -> first streamed token delta latency for a cold provider launch versus a standby pre-warmed provider using a deterministic stream-json protocol.

| Check | Status | Details |
| :--- | :--- | :--- |
| Standby pre-warm faster than cold launch | PASS | warm p50=0.69 ms vs cold p50=32.26 ms (46.0x faster) |
| Zero orphan provider processes | PASS | 0 orphan PID(s) across 12 provider spawns |

- Cold launch p50: 32.26 ms -> Standby pre-warm p50: 0.69 ms (46.0x speedup, -31.70 ms)

### Diff Parse, Index & Virtualized Render Budget (`diff-render`)

Generates deterministic multi-file unified diffs (50 files / 5,000 lines and 200 files / 20,000 lines) and benchmarks unified diff parsing, hunk indexing, throughput (lines/sec), and virtualized viewport slicing against the 16.67 ms 60 fps frame budget.

| Check | Status | Details |
| :--- | :--- | :--- |
| Within 60 fps frame budget (16.67 ms) | PASS | virtual window p95=0.0014 ms vs 16.67 ms target |
| Exact multi-file diff parse integrity | PASS | medium=50f/5000L, large=200f/20000L |

- 200 files / 20,000 changed lines (25200 total rows) parsed & indexed in p50=2.07 ms (12,155,076 lines/sec)
- Virtualized 60-row viewport scroll slice p95: 0.0014 ms (well within 16.67 ms 60 fps budget)

### Daemon Restart & Session Survival (`survival`)

Verifies session stream continuity across a runtime restart / exec() handover, measuring handoff duration while asserting zero dropped sequence numbers and zero orphan child PIDs after teardown.

| Check | Status | Details |
| :--- | :--- | :--- |
| Zero dropped or duplicate sequence numbers | PASS | 0 dropped, 0 duplicate across 78 frames (39 pre-restart, 39 post-restart) in 6 handovers |
| Zero orphan/ghost child PIDs after teardown | PASS | 0 orphan PID(s)/process group(s) out of 24 spawned processes |
| Daemon generation transitioned cleanly | PASS | gen 1 -> gen 2 verified on every run |

- Handover p50: 90.09 ms (p95: 124.07 ms) with 0 dropped / 0 duplicate frames across 78 observed frames and 0 orphan PIDs

## Reproduction

```bash
node bench/suite/run.mjs --scenario all --mode synthetic --runs 5 --warmup 1 --out ./bench-out
```
