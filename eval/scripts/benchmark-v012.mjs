import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  utimesSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { cpus, totalmem, platform, release } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cliPath = resolve("dist/cli/index.js");
const scales = [100, 500, 1000, 2500];
const warmReps = 10;
const runId = new Date().toISOString().replaceAll(/[:.]/g, "-");
const parent = resolve(".cache/benchmark-v012", runId);
mkdirSync(parent, { recursive: true });

const percentile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(2));
};
const summarize = (samples) => ({
  n: samples.length,
  p50_ms: percentile(samples, 0.5),
  p95_ms: percentile(samples, 0.95),
});
const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();

function writeBackdated(root, relPath, text, mtimeDate) {
  const full = join(root, relPath);
  mkdirSync(resolve(full, ".."), { recursive: true });
  writeFileSync(full, text);
  utimesSync(full, mtimeDate, mtimeDate);
}

function buildFixture(count) {
  const root = mkdtempSync(join(parent, `files-${count + 6}-`));
  const mtimeDate = new Date(Date.now() - 15_000);
  writeBackdated(
    root,
    ".ctx/config.json",
    JSON.stringify({
      schema_version: 1,
      roots: ["src"],
      rules: [
        {
          id: "ui-no-db",
          kind: "deny_import",
          from: "src/ui/**",
          to: "src/db/**",
          explanation: "Use a service boundary.",
        },
      ],
    }),
    mtimeDate,
  );
  writeBackdated(root, ".gitignore", ".ctx/cache/\n", mtimeDate);
  writeBackdated(
    root,
    "package.json",
    '{"name":"benchmark-v012-fixture","private":true}',
    mtimeDate,
  );
  writeBackdated(
    root,
    "tsconfig.json",
    '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src"]}',
    mtimeDate,
  );
  writeBackdated(
    root,
    "src/ui/view.ts",
    'export { feature00000 } from "../services/item00000";\n',
    mtimeDate,
  );
  writeBackdated(
    root,
    "src/db/storage.ts",
    "export const readStorage = () => 1;\n",
    mtimeDate,
  );
  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(5, "0");
    const header = `export function feature${id}(value: number) { return value + ${i}; }\n`;
    const body =
      header +
      "// " +
      ("deterministic body " + id + " ").repeat(30).slice(0, 440) +
      "\n";
    writeBackdated(root, `src/services/item${id}.ts`, body, mtimeDate);
  }
  git(root, "init", "--quiet");
  git(root, "config", "user.name", "Benchmark Fixture");
  git(root, "config", "user.email", "bench@example.invalid");
  git(root, "add", "--all");
  git(
    root,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "baseline",
  );
  const base = git(root, "rev-parse", "HEAD");
  return { root, base, files: count + 6 };
}

function runCli(args) {
  const started = performance.now();
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const wall_ms = performance.now() - started;
  if (res.status !== 0) {
    throw new Error(
      `CLI failed (${args.join(" ")}): exit=${res.status} stderr=${res.stderr}`,
    );
  }
  return { wall_ms, payload: JSON.parse(res.stdout) };
}

const results = [];
try {
  for (const count of scales) {
    const { root, base, files } = buildFixture(count);
    const cold = runCli(["index", "--root", root, "--json"]);
    if (cold.payload.coverage?.complete !== true) {
      throw new Error(`Cold index incomplete at ${files} files`);
    }
    // Wait past the 2s racy-clean guard once, then perform one steady-state warmup so stat_captured_ns advances cleanly.
    await new Promise((r) => setTimeout(r, 2150));
    runCli([
      "context",
      "--root",
      root,
      "--query",
      "symbol:feature00000",
      "--encoding",
      "estimate",
      "--budget",
      "2000",
    ]);

    const cliSamples = {
      warm_context_estimate: [],
      warm_context_o200k: [],
      warm_context_compact_o200k: [],
      warm_expand: [],
      check_worktree: [],
    };

    let sampleRef = null;
    for (let rep = 0; rep < warmReps; rep++) {
      const ce = runCli([
        "context",
        "--root",
        root,
        "--query",
        "symbol:feature00000",
        "--encoding",
        "estimate",
        "--budget",
        "2000",
      ]);
      if (ce.payload.status !== "ok" || !ce.payload.items.length)
        throw new Error("context estimate failed");
      sampleRef = ce.payload.items[0].reference;
      cliSamples.warm_context_estimate.push(ce.wall_ms);

      const cx = runCli([
        "context",
        "--root",
        root,
        "--query",
        "symbol:feature00000",
        "--encoding",
        "o200k_base",
        "--budget",
        "2000",
      ]);
      if (cx.payload.status !== "ok") throw new Error("context o200k failed");
      cliSamples.warm_context_o200k.push(cx.wall_ms);

      const cc = runCli([
        "context",
        "--root",
        root,
        "--query",
        "symbol:feature00000",
        "--encoding",
        "o200k_base",
        "--format",
        "compact",
        "--budget",
        "2000",
      ]);
      if (cc.payload.status !== "ok") throw new Error("context compact failed");
      cliSamples.warm_context_compact_o200k.push(cc.wall_ms);

      const ex = runCli([
        "expand",
        "--root",
        root,
        "--ref",
        JSON.stringify(sampleRef),
      ]);
      if (ex.payload.status !== "expanded") throw new Error("expand failed");
      cliSamples.warm_expand.push(ex.wall_ms);

      const ck = runCli([
        "check",
        "--root",
        root,
        "--base",
        base,
        "--mode",
        "required",
      ]);
      if (ck.payload.exit_code !== 0) throw new Error("check failed");
      cliSamples.check_worktree.push(ck.wall_ms);
    }

    // Persistent stdio MCP server measurement
    const mcpSamples = {
      mcp_context_estimate: [],
      mcp_context_o200k: [],
      mcp_context_compact_o200k: [],
      mcp_expand: [],
    };
    const client = new Client({ name: "bench-mcp", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "mcp", "--root", root],
      stderr: "pipe",
      cwd: root,
    });
    await client.connect(transport);
    try {
      // One warmup call loads js-tiktoken inside the persistent MCP worker, as in real multi-turn usage.
      const warm = await client.callTool({
        name: "ctx_context",
        arguments: {
          query: "symbol:feature00000",
          encoding: "o200k_base",
          budget_tokens: 2000,
        },
      });
      const mcpRef = JSON.parse(warm.content[0].text).items[0].reference;

      for (let rep = 0; rep < warmReps; rep++) {
        let t0 = performance.now();
        let res = await client.callTool({
          name: "ctx_context",
          arguments: {
            query: "symbol:feature00000",
            encoding: "estimate",
            budget_tokens: 2000,
          },
        });
        mcpSamples.mcp_context_estimate.push(performance.now() - t0);
        if (res.isError) throw new Error("MCP estimate failed");

        t0 = performance.now();
        res = await client.callTool({
          name: "ctx_context",
          arguments: {
            query: "symbol:feature00000",
            encoding: "o200k_base",
            budget_tokens: 2000,
          },
        });
        mcpSamples.mcp_context_o200k.push(performance.now() - t0);
        if (res.isError) throw new Error("MCP o200k failed");

        t0 = performance.now();
        res = await client.callTool({
          name: "ctx_context",
          arguments: {
            query: "symbol:feature00000",
            encoding: "o200k_base",
            format: "compact",
            budget_tokens: 2000,
          },
        });
        mcpSamples.mcp_context_compact_o200k.push(performance.now() - t0);
        if (res.isError) throw new Error("MCP compact failed");

        t0 = performance.now();
        res = await client.callTool({
          name: "ctx_expand",
          arguments: { reference: mcpRef },
        });
        mcpSamples.mcp_expand.push(performance.now() - t0);
        if (res.isError) throw new Error("MCP expand failed");
      }
    } finally {
      await client.close();
    }

    const row = {
      files,
      cold_index_ms: Number(cold.wall_ms.toFixed(2)),
      cli: Object.fromEntries(
        Object.entries(cliSamples).map(([k, v]) => [k, summarize(v)]),
      ),
      mcp: Object.fromEntries(
        Object.entries(mcpSamples).map(([k, v]) => [k, summarize(v)]),
      ),
    };
    results.push(row);
    console.log(JSON.stringify(row));
  }

  const report = {
    schema_version: 1,
    created_at: new Date().toISOString(),
    version: "0.1.2",
    runtime: process.version,
    platform: {
      system: platform(),
      release: release(),
      cpu: cpus()[0]?.model,
      logical_cpus: cpus().length,
      memory_bytes: totalmem(),
    },
    methodology:
      "Synthetic fixtures (106, 506, 1006, 2506 files, backdated -15s before cold index) measured on Node 24. CLI column spawns a fresh Node process per sample (n=10). MCP column measures warm round-trip over a persistent StdioClientTransport session after one session warmup (n=10).",
    results,
  };
  writeFileSync(
    "eval/summaries/operational-v012.json",
    JSON.stringify(report, null, 2) + "\n",
    "utf8",
  );
} finally {
  rmSync(parent, { recursive: true, force: true });
}
