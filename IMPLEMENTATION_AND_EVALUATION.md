# Implementation Plan, Experiments & Evaluation Record

This document consolidates the implementation roadmap, empirical benchmark results across all phases, maintenance fixes and systems optimizations (`v0.1.1–v0.1.2`), and the completed **12-arm Gemini 3.5 Flash Lite (`gemini-3.5-flash-lite`, `low` reasoning) held-out A/B evaluation**.

---

## 1. Phase-by-Phase Implementation Summary

| Phase | Scope | Status | Key Verification & Artifacts |
| :--- | :--- | :--- | :--- |
| **Phase 0** | Protocol, corpus qualification (20 dev + 18 holdout tasks across Picomatch, JSON Server, Fastify) | **Done** | [`eval/protocol.md`](eval/protocol.md), [`eval/manifests/agent-pool.json`](eval/manifests/agent-pool.json), [`eval/summaries/corpus-qualification.json`](eval/summaries/corpus-qualification.json) |
| **Phase 1** | Foundation: TypeScript/ESM package, Zod v4 contracts, `init`, `doctor`, `node:sqlite` FTS5 + WAL | **Done** | [`src/contracts/index.ts`](src/contracts/index.ts), [`src/cli/doctor.ts`](src/cli/doctor.ts), [`eval/summaries/foundation-source.json`](eval/summaries/foundation-source.json) |
| **Phase 2** | Indexing & Freshness: worktree double-scan, immutable Git capture, AST symbols/imports, SQLite store | **Done** | [`src/indexer.ts`](src/indexer.ts), [`src/analyzer/index.ts`](src/analyzer/index.ts), [`eval/summaries/index-profile.json`](eval/summaries/index-profile.json) |
| **Phase 3** | Lexical Retrieval `v1` & Source-Bound Expansion (`context`, `expand`, full-envelope budgets) | **Done** | [`src/retrieval/index.ts`](src/retrieval/index.ts), [`eval/summaries/lexical-baseline.json`](eval/summaries/lexical-baseline.json), [`eval/summaries/packing-profile.json`](eval/summaries/packing-profile.json) |
| **Phase 4.0** | Bounded Lexical Refinement `v2` (intra-symbol window focus + 40-candidate packing cap) | **Done** | [`src/retrieval/focus.ts`](src/retrieval/focus.ts), [`eval/summaries/lexical-refinement.json`](eval/summaries/lexical-refinement.json) |
| **Phase 4** | Optional 1-Hop Import Neighbors (`--neighbors`) & Reviewed Notes (`--notes`) + Ablation Study | **Done** | [`src/retrieval/neighbors.ts`](src/retrieval/neighbors.ts), [`src/notes/index.ts`](src/notes/index.ts), [`eval/summaries/context-features.json`](eval/summaries/context-features.json) |
| **Phase 5** | Fixed-Root Stdio MCP Server (`ctx_context`, `ctx_expand`, `ctx_check`) & Host Integration | **Done** | [`src/mcp/index.ts`](src/mcp/index.ts), [`eval/summaries/phase5-pilot.json`](eval/summaries/phase5-pilot.json) |
| **Phase 6** | Direct-Import Boundary Checker (`ctxgate check`) & 16-Case Registered Patch Study | **Done** | [`src/checker/index.ts`](src/checker/index.ts), [`eval/summaries/checker.json`](eval/summaries/checker.json) |
| **Phase 7** | Operational Scaling Profile (106 / 506 / 1,006 files), Mutation Resilience & Evaluation Freeze | **Done** | [`eval/summaries/operational.json`](eval/summaries/operational.json), [`eval/manifests/evaluation-freeze.json`](eval/manifests/evaluation-freeze.json) |
| **Phase 8** | Held-Out 12-Arm A/B Evaluation (**Gemini 3.5 Flash Lite, `gemini-3.5-flash-lite`, `low` reasoning**) | **Done (12/12 Arms Completed)** | [`eval/manifests/phase8-gemini-policy.json`](eval/manifests/phase8-gemini-policy.json), [`eval/scripts/phase8-gemini-run.mjs`](eval/scripts/phase8-gemini-run.mjs), [`eval/summaries/phase8-gemini.json`](eval/summaries/phase8-gemini.json) |
| **Phase 9** | Offline Synthetic Demo, Clean-Copy Reproducibility & Consolidated Documentation | **Done** | [`examples/demo.mjs`](examples/demo.mjs), [`eval/scripts/portfolio-reproduce.mjs`](eval/scripts/portfolio-reproduce.mjs), [`eval/summaries/portfolio-reproduction.json`](eval/summaries/portfolio-reproduction.json) |

---

## 2. Empirical Benchmark Results (No-Model Local Studies)

### 2.1 Indexing & Refresh Profile (Phase 2)
Measured on Windows 11 x64 (Ryzen 5 5600H, 16 GB RAM, Node 24 LTS, SQLite 3.53.4) across the pinned repository heads ([`eval/summaries/index-profile.json`](eval/summaries/index-profile.json)):

| Repository | Eligible / Source Files | Eligible Bytes | Cold Build | Warm Refresh (`p50` / `p95`) | 1-File Edit Refresh | SQLite Cache Size |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Picomatch** | 73 / 62 | 838 kB | 776 ms | 465 / 487 ms | 479 ms | 2.79 MB |
| **JSON Server** | 25 / 16 | 82 kB | 295 ms | 245 / 258 ms | 239 ms | 0.36 MB |
| **Fastify** | 358 / 299 | 2.97 MB | 2,681 ms | 1,812 / 1,965 ms | 1,792 ms | 12.99 MB |

*Every warm refresh reparsed `0` files; every 1-file edit reparsed `1` file.*

### 2.2 Lexical Retrieval `v1` vs. Fixed `ripgrep` Baseline `R0` vs. Lexical `v2` (Phases 3 & 4.0)
Evaluated across the 20 pre-fix development tasks at a strict `2,000`-token `o200k_base` budget ([`eval/summaries/lexical-baseline.json`](eval/summaries/lexical-baseline.json), [`eval/summaries/lexical-refinement.json`](eval/summaries/lexical-refinement.json)):

| Metric (20 Development Tasks) | `R0` (Fixed `ripgrep` OR) | `R1` (Lexical `v1`) | `v2` (Intra-Symbol Focus + 40-Cap) |
| :--- | ---: | ---: | ---: |
| **Labeled source-file hits** | 0 / 20 | **16 / 20** | 14 / 20 |
| **Any labeled-source-span overlap** | 0 / 20 | 9 / 20 | **11 / 20** |
| **Mean per-case labeled-span recall** | 0.00% | 36.25% | **45.00%** |
| **Mean labeled source-line coverage** | 0.00% | 18.51% | **23.79%** |
| **Mean useful-file precision** | 2.00% | **38.00%** | 36.58% |
| **Warm latency `p50` / `p95`** | 0.44 s / 5.76 s | 1.78 s / 3.96 s | **1.12 s / 1.86 s** |
| **Mean full-envelope tokenizer calls** | — | 406.85 | **108.80** |

### 2.3 Context Features Ablation: Why Neighbors & Notes Are Default-Off (Phase 4)
Evaluated across all 20 development tasks (`L` = Lexical v2 only, `G` = +Neighbors, `N` = +Notes, `GN` = +Both; [`eval/summaries/context-features.json`](eval/summaries/context-features.json)):

| Budget (`o200k_base`) | Arm | Source-File Hits | Labeled-Span Hits | Mean Span Recall | Delivered Neighbor Items | Delivered Note Items | Added / Displaced Labeled Lines vs. `L` |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **1,000** | `L` | **11 / 20** | **8 / 20** | **30.0%** | 0 | 0 | 0 / 0 |
| **1,000** | `G` | 9 / 20 | 6 / 20 | 22.5% | 2 | 0 | 0 / 14 |
| **1,000** | `N` | 9 / 20 | 6 / 20 | 22.5% | 0 | 1 | 0 / 18 |
| **1,000** | `GN` | 9 / 20 | 6 / 20 | 22.5% | 0 | 0 | 0 / 24 |
| **2,000** | `L` | **14 / 20** | **11 / 20** | **45.0%** | 0 | 0 | 0 / 0 |
| **2,000** | `G` | 12 / 20 | 9 / 20 | 35.0% | 24 | 0 | 0 / 28 |
| **2,000** | `N` | **14 / 20** | 10 / 20 | 40.0% | 0 | 17 | 0 / 12 |
| **2,000** | `GN` | 11 / 20 | 8 / 20 | 30.0% | 13 | 17 | 0 / 40 |
| **4,000** | `L` | **16 / 20** | **11 / 20** | **45.0%** | 0 | 0 | 0 / 0 |
| **4,000** | `G` | **16 / 20** | **11 / 20** | **45.0%** | 33 | 0 | 0 / 0 |
| **4,000** | `N` | 15 / 20 | **11 / 20** | 42.5% | 0 | 20 | 0 / 9 |
| **4,000** | `GN` | 13 / 20 | 9 / 20 | 32.5% | 33 | 20 | 0 / 37 |

### 2.4 Direct-Import Boundary Checker Study (Phase 6)
Registered 16-case patch study ([`eval/manifests/checker-cases.json`](eval/manifests/checker-cases.json), [`eval/summaries/checker.json`](eval/summaries/checker.json)):
- **Matched expected exit codes & counts:** `16 / 16` (`100%` on synthetic benchmark).
- **Complete comparisons (`12 / 16`):** `6` true positives (`0` false negatives) covering direct runtime imports, TS path aliases, `require()`, dynamic `import()`, out-of-band shell writes, and candidate `.ctx/config.json` / `.gitignore` bypass attempts; `6` true negatives (`0` false positives) covering `import type`, service-layer indirection (`UI -> service -> DB`), declared external packages, and line-shifted existing debt.
- **Incomplete comparisons (`4 / 16`):** Missing local targets, dynamic variable imports, syntax errors, and missing baseline commits all exited `2` (`incomplete`) without false-clean verdicts.

### 2.5 Operational Scaling & Compact Wire-Format Profile (Phases 7 & `v0.1.2`)
Measured first on fresh CLI child processes across `106`, `506`, and `1,006` files in the `v0.1.0` frozen engine ([`eval/summaries/operational.json`](eval/summaries/operational.json)), then re-benchmarked on `v0.1.2` across `106`, `506`, `1,006`, and `2,506` files (`n = 10` per scale) for both fresh CLI and persistent stdio MCP sessions ([`eval/summaries/operational-v012.json`](eval/summaries/operational-v012.json)):

| Operation / Mode | 106 Files | 506 Files | 1,006 Files | 2,506 Files | Notes |
| :--- | ---: | ---: | ---: | ---: | :--- |
| **`v0.1.0` CLI Cold `index`** *(target `<= 30s`)* | 1,568 ms | 1,733 ms | 2,424 ms | — | Baseline frozen engine |
| **`v0.1.2` CLI Cold `index`** | **842.9 ms** | **1,194.2 ms** | **1,774.2 ms** | **3,064.2 ms** | Full double-scan default |
| **`v0.1.0` CLI Warm `context` (`estimate` / `o200k` `p95`)** | 1,387 / 1,964 ms | 1,599 / 2,078 ms | 1,982 / 2,488 ms | — | `o200k` missed `2s` above 106 files |
| **`v0.1.2` CLI Warm `context` (`estimate` `p50` / `p95`)** | 604.6 / 640.5 ms | 636.6 / 676.5 ms | 723.4 / **768.7 ms** | 930.1 / 987.8 ms | Under `1s` across all 4 scales |
| **`v0.1.2` CLI Warm `context` (`o200k_base` `p50` / `p95`)** | 1,130.0 / 1,199.6 ms | 1,159.1 / 1,194.7 ms | 1,256.5 / **1,335.3 ms** | 1,431.1 / 3,441.0 ms | **`1,006`-file `p95` `-46.3%`** (`<= 2s` met) |
| **`v0.1.2` Persistent MCP `context` (`o200k_base` `p50` / `p95`)** | **13.7 / 16.5 ms** | **22.3 / 27.9 ms** | **30.5 / 40.2 ms** | **65.7 / 99.6 ms** | **`-98.4%` vs `v0.1.0` CLI at `1,006` files** |
| **`v0.1.2` Persistent MCP `context` (`compact` `o200k` `p50` / `p95`)** | **12.3 / 17.5 ms** | **21.2 / 36.0 ms** | **29.1 / 35.8 ms** | **61.9 / 90.5 ms** | Persistent `IndexStore` + `git_cache` |
| **`v0.1.0` → `v0.1.2` CLI Warm `expand` `p95`** *(MCP `v0.1.2` `p95`)* | 916 → **607.5 ms** *(12.6 ms)* | 964 → **667.8 ms** *(19.9 ms)* | 1,089 → **742.6 ms** *(32.6 ms)* | **965.0 ms** *(69.9 ms)* | Live target read + `verifyLiveFile()` |
| **`v0.1.0` → `v0.1.2` CLI Ordinary `check` `p95`** *(target `<= 5s`)* | 2,216 → **2,022.6 ms** | 2,499 → 4,076.2 ms | 2,996 → 6,455.3 ms | 16,487.1 ms | Full untrusted worktree analysis |

Across the 20 pre-fix development tasks using exact `o200k_base` tokenization ([`eval/summaries/compact-format-v012.json`](eval/summaries/compact-format-v012.json)):

| Arm / Wire Format (`o200k_base`) | Source-File Hits | Labeled-Span Hits | Mean Span Recall | Mean Tokens | Mean Payload Bytes | Warm `p50` / `p95` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Same-Span Wire Comparison (`standard` → `compact`)** | — | — | **0% recall loss** | `1,939.50` → **`1,471.65`** (**`-24.18%`**) | `5,916.1` → **`4,952.6`** (**`-963.6 B`**) | — |
| **`standard` @ `2,000` tokens** | 14 / 20 | 11 / 20 | 45.00% | 1,939.50 | 5,916.1 | 242.3 / 953.7 ms |
| **`compact` @ `2,000` tokens** | **15 / 20** | 11 / 20 | 45.00% | **1,647.10** | 5,595.8 | **222.1** / 960.0 ms |
| **`compact` @ `1,500` tokens** | 14 / 20 | 11 / 20 | 45.00% | **1,438.20** (**`-25.8%`**) | 4,830.5 | 230.9 / **799.9 ms** |

---

## 3. Maintenance Fixes & Systems Optimizations (`v0.1.1–v0.1.2`)

Following the `v0.1.0` freeze ([`eval/manifests/evaluation-freeze-v1.json`](eval/manifests/evaluation-freeze-v1.json), original modified files preserved in [`eval/manifests/frozen-v1-archive/`](eval/manifests/frozen-v1-archive/)), `v0.1.1` and `v0.1.2` landed these verified fixes and optimizations (pinned by the 97-file freeze in [`eval/manifests/evaluation-freeze.json`](eval/manifests/evaluation-freeze.json)):

1. **Async Test-Fixture Initialization Race (`v0.1.1`, [`tests/features.test.mjs`](tests/features.test.mjs)):** Awaited `initialize(root)` in `fixture()` to eliminate parallel `.ctx/config.json`/`.gitignore` creation races.
2. **Snapshot Case-Sensitivity Consistency (`v0.1.1`, [`src/retrieval/index.ts`](src/retrieval/index.ts)):** Unified `context()` note selection on `observed.case_sensitive` matching `expand()`.
3. **Post-Ignore `missing_scope` & Ancestor Git Isolation (`v0.1.1`, [`src/workspace/git.ts`](src/workspace/git.ts), [`src/workspace/snapshot.ts`](src/workspace/snapshot.ts)):** Checked `missing_scope` on post-ignore `selected` entries in `captureCommit()` and gated `git check-ignore` on `realpathSync(toplevel) === root`.
4. **Defensive `package.json` Dependency Map Guard (`v0.1.1`, [`src/analyzer/index.ts`](src/analyzer/index.ts)):** Added plain-object validation (`depMap`) and `Object.hasOwn` lookup in `resolveImports()`.
5. **Racy-Clean Stat-Gated Fast Path (`v0.1.2`, [`src/workspace/snapshot.ts`](src/workspace/snapshot.ts), [`src/store/index.ts`](src/store/index.ts), [`src/indexer.ts`](src/indexer.ts), [`src/retrieval/index.ts`](src/retrieval/index.ts)):** Stored `(mtime_ns, ctime_ns, ino)` in SQLite with automatic `ALTER TABLE` migration, skipped re-hashing unchanged files outside a 2-second racy window on warm `context()`/`expand()`, verified every emitted/expanded span against live disk bytes via `verifyLiveFile()`, and kept full double-scan hashing for explicit `ctxgate index` / `--verify-hashes` and `ctxgate check --mode required`.
6. **Persistent MCP Store, Session `git_cache`, & Compact Wire Mode (`v0.1.2`, [`src/mcp/index.ts`](src/mcp/index.ts), [`src/contracts/index.ts`](src/contracts/index.ts), [`src/retrieval/budget.ts`](src/retrieval/budget.ts), [`src/version.ts`](src/version.ts)):** Reused a single `IndexStore` + `git_cache` across serialized MCP requests with automatic corruption recovery, unified server version (`PACKAGE_VERSION = "0.1.2"`), batched `git check-ignore` (`1,000` paths/chunk), and added opt-in `format: "compact"` (`--format compact`) hoisting `root_id`/`view_id` while accepting both reference formats in `expand`/`ctx_expand`.
7. **Cross-Module Audit Hardening (`v0.1.2`, [`src/analyzer/index.ts`](src/analyzer/index.ts), [`src/checker/index.ts`](src/checker/index.ts), [`src/cli/index.ts`](src/cli/index.ts)):** Cached per-project `ts.ModuleResolutionCache`, hoisted ignore matcher compilation out of `excluded()`, pre-split candidate lines once, enforced non-symlink regular-file checks on `options.policy_file`, rejected out-of-range pagination cursors (`offset >= total`) as `stale_cursor`, and aligned `--budget` / `--budget-tokens` CLI flags.

---

## 4. Held-Out Agent A/B Evaluation: Gemini 3.5 Flash Lite (`gemini-3.5-flash-lite`, `low` reasoning)

### 4.1 Experimental Design & Harness
Earlier exploratory runs using Codex-hosted models (`gpt-6.1-sol` and `gpt-5.6-terra`) were stopped by external provider model retirement and account usage limits; their scripts and logs remain preserved untouched as historical evidence. To evaluate `ctx-gate` end-to-end with a live coding agent under realistic rate limits (`15 RPM`, `250K TPM`, `500 RPD`), a standalone 12-arm paired A/B study was registered and executed on **`gemini-3.5-flash-lite`** (`thinkingConfig: { thinkingLevel: "LOW" }`):
- **Policy & Registration:** [`eval/manifests/phase8-gemini-policy.json`](eval/manifests/phase8-gemini-policy.json), [`eval/manifests/phase8-gemini-registration.json`](eval/manifests/phase8-gemini-registration.json) (`stratum: "gemini_35_flash_lite_low_pilot"`, 6 held-out bug-fix tasks across Picomatch, JSON Server, and Fastify, counterbalanced `BA` / `AB` order, `16` max turns, `240 s` timeout).
- **Execution Harness:** [`eval/scripts/phase8-gemini-run.mjs`](eval/scripts/phase8-gemini-run.mjs) with `--execute` and `--resume` support, exponential backoff for transient HTTP `503` spikes, line-numbered `read_workspace_file`, surgical `patch_workspace_file`, `write_workspace_file`, and `run_focused_node_test`.
- **Treatment vs. Control:** Condition `A` uses only the workspace tools; Condition `B` adds `ctx_context` (`o200k_base`, `budget_tokens: 2000`, `neighbors: false`, `notes: false`) and provenance-checked `ctx_expand`.

### 4.2 Paired 12-Arm Results (`eval/summaries/phase8-gemini.json`)

| Held-Out Task | Condition `A` (Baseline) | Condition `B` (`ctx-gate`) | `A` Wall Time | `B` Wall Time | `A` Cmds (1st Edit Event) | `B` Cmds (1st Edit Event) | `B` `ctx_context` Calls (Pre-Edit?) | `A` / `B` Input Tokens |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :---: | ---: |
| **`picomatch-h07`** (Single-element `{abc}` literal braces) | `task_failure` | **`resolved_clean`** | 109.00 s | 109.88 s | 17 (ev 9) | 19 (ev 14) | 1 (`true`) | 273.4k / 337.3k |
| **`picomatch-h08`** (`makeRe` fastpath token state) | `task_failure` | `task_failure` | 64.62 s | 101.39 s | 14 (ev 14) | 13 (ev 13) | 1 (`true`) | 140.3k / 168.3k |
| **`json-server-h07`** (Nested `POST` foreign-key coercion) | `task_failure` | `task_failure` | 240.00 s | 67.83 s | 10 (none) | 14 (none) | 2 (`true`) | 16.1k / 136.9k |
| **`json-server-h09`** (Duplicate `?q=` query array handling) | **`resolved_clean`** | **`resolved_clean`** | 90.79 s | **66.31 s (-27%)** | 12 (ev 10) | **9 (ev 4)** | 1 (`true`) | 65.9k / 102.8k |
| **`fastify-h01`** (Sync throw in custom content-type parser) | **`resolved_clean`** | **`resolved_clean`** | 155.50 s | **90.48 s (-42%)** | 8 (ev 7) | 8 (ev 9) | 4 (`true`) | 85.6k / 214.4k |
| **`fastify-h03`** (`reply.mediaType` case-insensitive raw header) | **`resolved_clean`** | **`resolved_clean`** | 72.68 s | **39.32 s (-46%)** | 10 (ev 7) | **5 (ev 4)** | 1 (`true`) | 68.0k / 73.5k |

### 4.3 What the Real-Model Evaluation Proved (Strengths & Honest Limits)

1. **100% Pre-Edit `ctx_context` Uptake (`6 / 6` Condition `B` tasks):**
   - In every Condition `B` session, `gemini-3.5-flash-lite` voluntarily invoked `ctx_context` on Turn 1 before editing any file (`251 ms – 2,187 ms` warm engine latency).
2. **Higher Bug-Fix Resolution (`4 / 6` vs. `3 / 6` `resolved_clean`):**
   - On **`picomatch-h07`**, `ctx_context` immediately surfaced `lib/parse.js:561–577`, allowing Condition `B` to patch `lib/parse.js` and pass the focused regression test, smoke controls, and all `116 / 116` existing unit tests. Condition `A` spent its turns searching and writing a reproduction script without ever patching `lib/parse.js`.
3. **38.5% Faster Convergence on Shared Successes (`json-server-h09`, `fastify-h01`, `fastify-h03`):**
   - Across the 3 tasks solved cleanly by both conditions, Condition `B` reduced mean wall-clock solve time from **`106.32 s` to `65.37 s` (`-38.5%`)**, reduced mean workspace commands from **`10.0` to `7.33` (`-27%`)**, and reached its first substantive file edit earlier (**event `5.67` vs. event `8.00`**).
   - On **`fastify-h03`**, both conditions produced the exact same 1-line fix in `lib/reply.js:98` (`this.getHeader('content-type')`), but Condition `B` finished in **`39.32 s` with `5` commands** vs. **`72.68 s` with `10` commands** in Condition `A`.
4. **Where Simple Lexical Context Was Insufficient:**
   - **Algorithmic / Multi-Hop Reasoning (`picomatch-h08`, `json-server-h07`):** On `picomatch-h08`, both conditions located `lib/picomatch.js` (`makeRe`), and on `json-server-h07`, Condition `B` retrieved `src/server/router/nested.js` and `plural.js` in `< 320 ms`, yet a lightweight model (`gemini-3.5-flash-lite` at `low` thinking) still failed to synthesize the multi-function state/coercion fix. Fast localization cannot substitute for deeper model reasoning on subtle control-flow bugs.
   - **Cumulative Input Token Overhead in Multi-Turn Chat:** Because each `ctx_context` response injects a `~1,400–1,950`-token structured JSON brief into the conversation history on Turn 1—and that history is re-sent on every subsequent turn—Condition `B` used more cumulative input tokens (`73.5k–337.3k` vs. `65.9k–273.4k`, though ~60–75% were served from Gemini's implicit prefix cache).

---

## 5. Reproducible Verification Commands

With **Node 24 LTS** (`v24.x`) and **Git** installed:

```powershell
# 1. Full code style, TypeScript typecheck, build, and 99 unit/integration/eval tests
npm run check

# 2. Verify the SHA-256 source/evaluation freeze
node eval/scripts/verify-freeze.mjs

# 3. Run the deterministic offline synthetic demo (0 model calls)
node examples/demo.mjs

# 4. Run the clean-copy offline reproduction pipeline (0 model calls)
node eval/scripts/portfolio-reproduce.mjs

# 5. Preview the Gemini 3.5 Flash Lite (gemini-3.5-flash-lite, low reasoning) evaluation plan (0 model calls)
node eval/scripts/phase8-gemini-run.mjs

# 6. Run v0.1.2 compact wire-format & scaling benchmarks (0 model calls)
node eval/scripts/compact-benchmark.mjs
node eval/scripts/benchmark-v012.mjs
```
