# TerminalX Benchmark Suite Report

Generated `2026-12-21T13:06:02.393Z` | Mode: `synthetic` | Runs: `5` (+ `1` warmup excluded)

## Environment

| Field | Value |
| :--- | :--- |
| OS | `darwin 25.3.0` (`arm64`) |
| CPU | Apple M3 Max (16 logical cores) |
| Memory | 131072 MB |
| Runtime | Node.js `v24.20.0` |
| Git Commit | `d6c5d02794d3` (dirty) |
| Suite Schema | `1.0.0` |

## Summary

| Scenario | Metric | Unit | Min | p50 | p95 | p99 | Mean | StdDev |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `cold-start` | `cold_start_ms` | ms | 28.94 | **29.61** | 30.10 | 30.11 | 29.65 | 0.48 |
| `memory` | `idle_rss_mb` | MB | 47.11 | **47.18** | 47.19 | 47.20 | 47.16 | 0.0400 |
| `memory` | `active_rss_mb` | MB | 65.60 | **65.74** | 65.93 | 65.93 | 65.78 | 0.14 |
| `memory` | `rss_delta_mb` | MB | 18.49 | **18.55** | 18.76 | 18.76 | 18.62 | 0.13 |
| `memory` | `peak_rss_mb` | MB | 65.86 | **66.00** | 66.20 | 66.20 | 66.05 | 0.14 |
| `first-word` | `cold_first_word_ms` | ms | 28.64 | **29.35** | 29.60 | 29.60 | 29.17 | 0.47 |
| `first-word` | `warm_first_word_ms` | ms | 0.38 | **0.43** | 0.57 | 0.57 | 0.47 | 0.08 |
| `first-word` | `standby_speedup_ms` | ms | 28.25 | **28.92** | 29.03 | 29.03 | 28.70 | 0.40 |
| `first-word` | `standby_speedup_ratio` | x | 51.80 | **67.18** | 73.81 | 74.81 | 63.49 | 9.90 |
| `diff-render` | `parse_index_50f_ms` | ms | 0.48 | **0.49** | 2.11 | 2.32 | 0.97 | 0.82 |
| `diff-render` | `parse_index_200f_ms` | ms | 1.76 | **3.24** | 4.78 | 4.99 | 3.13 | 1.36 |
| `diff-render` | `throughput_lines_per_sec` | lines/s | 4,997,190 | **7,775,978** | 14,142,368 | 14,312,381 | 9,439,532 | 4,141,069 |
| `diff-render` | `virtual_frame_p95_ms` | ms | 0.0006 | **0.0010** | 0.0013 | 0.0014 | 0.0010 | 0.0003 |
| `survival` | `handoff_ms` | ms | 60.82 | **72.71** | 76.56 | 77.31 | 71.25 | 6.20 |
| `survival` | `dropped_sequences` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |
| `survival` | `duplicate_sequences` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |
| `survival` | `orphan_pids` | count | 0.00 | **0.00** | 0.00 | 0.00 | 0.00 | 0.00 |

## Scenario Details & Verification Checks

### Cold Start Latency (`cold-start`)

Measures cold process spawn to ready-marker latency with an isolated temporary TERMINALX_HOME per iteration.

| Check | Status | Details |
| :--- | :--- | :--- |
| Zero orphan processes after teardown | PASS | 0 orphan PID(s) across 6 cold starts |

- p50 cold start: 29.61 ms (p95: 30.10 ms, min: 28.94 ms)

### Memory Footprint (Idle vs Active RSS) (`memory`)

Samples OS Resident Set Size (RSS) via /proc/<pid>/status (Linux), ps (macOS), or PowerShell/WMI (Windows), alongside Node heap/RSS breakdown in synthetic mode.

| Check | Status | Details |
| :--- | :--- | :--- |
| RSS sampling valid (active load measurable) | PASS | Platform darwin, source: process.memoryUsage().rss (libuv kernel RSS fallback), idle=47.18 MB -> active=65.74 MB |
| Zero orphan processes after teardown | PASS | 0 orphan PID(s) across 6 runs |

- Idle RSS p50: 47.18 MB | Active RSS p50: 65.74 MB (delta: +18.55 MB)
- Node breakdown (latest run): idle heap 4.53 MB -> active heap 4.89 MB

### First-Word Streaming Latency (Cold vs Standby) (`first-word`)

Compares prompt submit -> first streamed token delta latency for a cold provider launch versus a standby pre-warmed provider using a deterministic stream-json protocol.

| Check | Status | Details |
| :--- | :--- | :--- |
| Standby pre-warm faster than cold launch | PASS | warm p50=0.43 ms vs cold p50=29.35 ms (67.2x faster) |
| Zero orphan provider processes | PASS | 0 orphan PID(s) across 12 provider spawns |

- Cold launch p50: 29.35 ms -> Standby pre-warm p50: 0.43 ms (67.2x speedup, -28.92 ms)

### Diff Parse, Index & Virtualized Render Budget (`diff-render`)

Generates deterministic multi-file unified diffs (50 files / 5,000 lines and 200 files / 20,000 lines) and benchmarks unified diff parsing, hunk indexing, throughput (lines/sec), and virtualized viewport slicing against the 16.67 ms 60 fps frame budget.

| Check | Status | Details |
| :--- | :--- | :--- |
| Within 60 fps frame budget (16.67 ms) | PASS | virtual window p95=0.0013 ms vs 16.67 ms target |
| Exact multi-file diff parse integrity | PASS | medium=50f/5000L, large=200f/20000L |

- 200 files / 20,000 changed lines (25200 total rows) parsed & indexed in p50=3.24 ms (7,775,978 lines/sec)
- Virtualized 60-row viewport scroll slice p95: 0.0013 ms (well within 16.67 ms 60 fps budget)

### Daemon Restart & Session Survival (`survival`)

Verifies session stream continuity across a runtime restart / exec() handover, measuring handoff duration while asserting zero dropped sequence numbers and zero orphan child PIDs after teardown.

| Check | Status | Details |
| :--- | :--- | :--- |
| Zero dropped or duplicate sequence numbers | PASS | 0 dropped, 0 duplicate across 74 frames in 6 handovers |
| Zero orphan/ghost child PIDs after teardown | PASS | 0 orphan PID(s) out of 24 spawned processes |
| Daemon generation transitioned cleanly | PASS | gen 1 -> gen 2 verified on every run |

- Handover p50: 72.71 ms (p95: 76.56 ms) with 0 dropped / 0 duplicate frames across 74 observed frames and 0 orphan PIDs

## Reproduction

```bash
node bench/suite/run.mjs --scenario all --mode synthetic --runs 5 --warmup 1 --out ./bench-out
```
