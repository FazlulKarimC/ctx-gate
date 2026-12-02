# ctx-gate (`ctxgate`)

A deliberately simple, local-first repository context and boundary-checking SDK, CLI, and stdio MCP server for AI coding agents on TypeScript and JavaScript codebases.

Built on **Node 24 LTS** (`node:sqlite` WAL + FTS5, TypeScript syntax/module-resolution APIs, `js-tiktoken`, and Zod v4) with **zero external services, zero background daemons, and zero model calls inside the engine**.

---

## Core Documentation (Start Here)

1. **[`PROBLEM_AND_RESEARCH.md`](PROBLEM_AND_RESEARCH.md)** — Problem statement, why AI coding agents fail on repository context, comparison with RAG/graph/daemon alternatives, and research hypotheses.
2. **[`ARCHITECTURE_AND_TRADEOFFS.md`](ARCHITECTURE_AND_TRADEOFFS.md)** — The 6-module architecture, provenance & freshness contracts, full-envelope token budgeting, why graph neighbors & reviewed notes are default-off, and the trusted baseline boundary checker.
3. **[`IMPLEMENTATION_AND_EVALUATION.md`](IMPLEMENTATION_AND_EVALUATION.md)** — Phase-by-phase implementation record, empirical benchmark tables, `v0.1.1–v0.1.2` fixes & optimizations, and the completed **12-arm Gemini 3.5 Flash Lite (`gemini-3.5-flash-lite`, `low` reasoning) held-out A/B evaluation**.

---

## Quickstart

Requires **Node 24 LTS** (`>=24 <25`) and **Git**.

```powershell
# Install locked dependencies, typecheck, build, and run all 99 tests
npm ci
npm run check

# Run the offline synthetic end-to-end demo (0 model calls)
node examples/demo.mjs
```

### CLI Commands

```powershell
# 1. Check runtime & SQLite FTS5/WAL readiness
node dist/cli/index.js doctor --root C:/path/to/repo --json

# 2. Initialize .ctx/config.json and .ctx/notes/
node dist/cli/index.js init --root C:/path/to/repo --json

# 3. Build or refresh the local SQLite/FTS5 index (--verify-hashes enforces full double-scan)
node dist/cli/index.js index --root C:/path/to/repo --json

# 4. Retrieve a 2,000-token budgeted evidence brief (supports --format compact for multi-turn agent loops)
node dist/cli/index.js context --root C:/path/to/repo --query "symbol:readSession" --encoding o200k_base --budget 2000 --format compact --json

# 5. Expand a standard or compact provenance-bound reference (fails safely with stale_reference if the file changed)
node dist/cli/index.js expand --root C:/path/to/repo --ref '{"path":"src/db/session.ts","content_hash":"...","start_line":1,"end_line":3}' --json

# 6. Enforce direct-import boundary rules against a trusted baseline commit
node dist/cli/index.js check --root C:/path/to/repo --base <40-hex-commit-sha> --target worktree --mode required --json

# 7. Launch the fixed-root stdio MCP server (exposes ctx_context, ctx_expand, and advisory ctx_check)
node dist/cli/index.js mcp --root C:/path/to/repo
```

### Programmatic SDK Usage

```js
import { initialize, context, expand, check } from "./dist/index.js";

await initialize(repoRoot);
const brief = await context(repoRoot, "symbol:sum", {
  encoding: "o200k_base",
  budget_tokens: 2000,
  format: "compact", // optional: hoists root_id/view_id for -24.18% envelope tokens
});
const expanded = await expand(repoRoot, brief.items[0].reference, {
  encoding: "o200k_base",
  budget_tokens: 1000,
  format: "compact",
});
const verdict = check(repoRoot, { base: baselineCommitSha, mode: "required" });
```

---

## Key Empirical Takeaways

- **Lexical Retrieval vs. Raw Search:** On the 20-task development benchmark at a strict 2,000-token `o200k_base` budget, lexical retrieval (`v2`) hit `14/20` relevant source files and `11/20` labeled implementation spans (`45.00%` mean span recall) vs. `0/20` for an alphabetical `ripgrep` baseline.
- **Intra-Symbol Focus & Bounded Packing (`v2` vs. `v1`):** Focusing windows inside matched symbols and capping packing attempts at 40 reduced warm `p95` latency from `3.96 s` to `1.86 s` and reduced full-envelope tokenizer calls by `73%` (`406.85` to `108.80`).
- **Evidence-Gated Features:** One-hop import neighbors (`--neighbors`) and reviewed Markdown notes (`--notes`) are supported but **disabled by default** because controlled ablations showed they displaced `9–40` labeled code lines under fixed token budgets without adding new relevant spans.
- **Stat-Gated Fast Path & Persistent MCP (`v0.1.2`):** Using racy-clean `(size, mtime_ns, ctime_ns, ino)` reuse with live-byte provenance verification on emitted/expanded files reduced `1,006`-file warm `o200k_base` CLI `p95` from `2,488 ms` to `1,335 ms` (`-46%`) and delivers **`40.18 ms` `p95` at `1,006` files** (`99.60 ms` at `2,506` files) over a persistent stdio MCP session ([`eval/summaries/operational-v012.json`](eval/summaries/operational-v012.json)).
- **Compact Wire Format (`--format compact`):** Hoisting shared `root_id`/`view_id` hashes and omitting default fields reduces identical-span `o200k_base` envelope size by **`24.18%`** (`1,939.50` → `1,471.65` mean tokens across the 20 dev tasks) with **zero span recall loss** (`45.00%`), improving 2,000-token file hits from `14/20` to `15/20` ([`eval/summaries/compact-format-v012.json`](eval/summaries/compact-format-v012.json)).
- **Held-Out Agent A/B Evaluation (`gemini-3.5-flash-lite`, `low` reasoning, 12 arms across 6 tasks):**
  - **100% Pre-Edit Tool Uptake:** Condition `B` (`ctx-gate`) called `ctx_context` before the first file edit on `6 / 6` tasks (`251 ms – 2,187 ms` warm retrieval).
  - **Test-Verified Resolution (`resolved_clean`):** Condition `B` solved **`4 / 6` tasks** (`picomatch-h07`, `json-server-h09`, `fastify-h01`, `fastify-h03`) vs. **`3 / 6` tasks** for Condition `A` (which failed `picomatch-h07`).
  - **Faster Convergence on Shared Solves:** Across the 3 tasks solved by both arms (`json-server-h09`, `fastify-h01`, `fastify-h03`), Condition `B` reduced mean wall-clock solve time by **`38.5%`** (`106.32 s` -> `65.37 s`), cut workspace commands from `10.0` to `7.33`, and reached the first substantive edit earlier (event `5.67` vs. `8.00`), at the cost of higher cumulative prompt tokens from multi-turn standard-JSON replay—which opt-in `format: "compact"` directly reduces by `24.18%` per brief ([`eval/summaries/phase8-gemini.json`](eval/summaries/phase8-gemini.json)).
