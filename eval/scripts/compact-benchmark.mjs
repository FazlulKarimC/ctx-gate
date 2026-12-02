import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { context, captureWorktree, renderResult } from "../../dist/index.js";
import { tokenCounter, measure } from "../../dist/retrieval/budget.js";
import { relevanceMetrics, mean, percentile } from "./relevance-metrics.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const json = async (path) =>
  JSON.parse(await readFile(join(root, path), "utf8"));

const labels = (await json("eval/labels/development-retrieval.json")).tasks;
const baseline = await json("eval/summaries/lexical-baseline.json");
const corpus = await json("eval/manifests/corpus.json");
const encoding = "o200k_base";
const counter = await tokenCounter(encoding);

const rows = [];
for (const label of labels) {
  const workspace = join(
    root,
    "eval/.cache/retrieval",
    baseline.run_id,
    label.id,
  );
  if (!existsSync(workspace)) {
    throw new Error("Missing cached development workspace: " + workspace);
  }
  const view = captureWorktree(workspace).view;
  const task = corpus.tasks.find((item) => item.id === label.id);
  // Warm index/store cache for this workspace
  await context(workspace, label.prompt, {
    budget_tokens: 2000,
    encoding,
    lexical_version: "v2",
    format: "standard",
  });

  const measureArm = async (budget, format) => {
    const start = performance.now();
    const response = await context(workspace, label.prompt, {
      budget_tokens: budget,
      encoding,
      lexical_version: "v2",
      format,
    });
    const elapsed_ms = performance.now() - start;
    const rendered = renderResult(response);
    if (
      response.budget.count !== counter.count(rendered) ||
      response.budget.bytes !== Buffer.byteLength(rendered) ||
      response.budget.count > budget
    ) {
      throw new Error(`Budget accounting mismatch on ${label.id} (${format})`);
    }
    return {
      response,
      elapsed_ms,
      metrics: relevanceMetrics(response, label, view),
    };
  };

  const std2000 = await measureArm(2000, "standard");
  const cmp2000 = await measureArm(2000, "compact");
  const cmp1500 = await measureArm(1500, "compact");

  // Same-span apples-to-apples comparison: convert std2000's exact items to compact wire format.
  const sameSpanCompact = {
    schema_version: 1,
    format: "compact",
    operation: "context",
    root_id: std2000.response.root_id,
    view_id: std2000.response.view_id,
    generation: std2000.response.generation,
    evidence_trust: "repository_data",
    status: std2000.response.status,
    coverage: std2000.response.coverage.complete
      ? { complete: true }
      : std2000.response.coverage,
    ...(std2000.response.coverage_reason_count > 0
      ? { coverage_reason_count: std2000.response.coverage_reason_count }
      : {}),
    ...(std2000.response.diagnostics.length > 0
      ? { diagnostics: std2000.response.diagnostics }
      : {}),
    items: std2000.response.items.map((item) => ({
      reference: {
        path: item.reference.path,
        content_hash: item.reference.content_hash,
        start_line: item.reference.start_line,
        end_line: item.reference.end_line,
      },
      kind: item.kind,
      reason: item.reason,
      excerpt: item.excerpt,
      ...(item.omitted_before ? { omitted_before: true } : {}),
      ...(item.omitted_after ? { omitted_after: true } : {}),
      ...(item.relationship ? { relationship: item.relationship } : {}),
      ...(item.note ? { note: item.note } : {}),
    })),
    budget: { ...std2000.response.budget },
  };
  measure(sameSpanCompact, counter);

  rows.push({
    id: label.id,
    repository: task.repository,
    item_count: std2000.response.items.length,
    same_span: {
      standard_tokens: std2000.response.budget.count,
      compact_tokens: sameSpanCompact.budget.count,
      token_saved: std2000.response.budget.count - sameSpanCompact.budget.count,
      token_saved_pct: Number(
        (
          ((std2000.response.budget.count - sameSpanCompact.budget.count) /
            std2000.response.budget.count) *
          100
        ).toFixed(2),
      ),
      standard_bytes: std2000.response.budget.bytes,
      compact_bytes: sameSpanCompact.budget.bytes,
      bytes_saved: std2000.response.budget.bytes - sameSpanCompact.budget.bytes,
    },
    standard_2000: {
      elapsed_ms: Number(std2000.elapsed_ms.toFixed(2)),
      ...std2000.metrics,
    },
    compact_2000: {
      elapsed_ms: Number(cmp2000.elapsed_ms.toFixed(2)),
      ...cmp2000.metrics,
    },
    compact_1500: {
      elapsed_ms: Number(cmp1500.elapsed_ms.toFixed(2)),
      ...cmp1500.metrics,
    },
  });
}

const summarizeArm = (key) => ({
  n: rows.length,
  source_file_hits: rows.filter((r) => r[key].source_file_hit).length,
  source_span_hits: rows.filter((r) => r[key].source_span_hit).length,
  mean_span_recall: Number(
    mean(rows.map((r) => r[key].source_span_recall)).toFixed(4),
  ),
  mean_labeled_line_recall: Number(
    mean(rows.map((r) => r[key].labeled_source_line_recall)).toFixed(4),
  ),
  mean_tokens: Number(mean(rows.map((r) => r[key].budget_count)).toFixed(2)),
  mean_bytes: Number(mean(rows.map((r) => r[key].bytes)).toFixed(2)),
  warm_p50_ms: Number(
    percentile(
      rows.map((r) => r[key].elapsed_ms),
      0.5,
    ).toFixed(2),
  ),
  warm_p95_ms: Number(
    percentile(
      rows.map((r) => r[key].elapsed_ms),
      0.95,
    ).toFixed(2),
  ),
});

const summary = {
  schema_version: 1,
  created_at: new Date().toISOString(),
  version: "0.1.2",
  encoding,
  tasks: rows.length,
  same_span_envelope_savings: {
    mean_standard_tokens: Number(
      mean(rows.map((r) => r.same_span.standard_tokens)).toFixed(2),
    ),
    mean_compact_tokens: Number(
      mean(rows.map((r) => r.same_span.compact_tokens)).toFixed(2),
    ),
    mean_tokens_saved: Number(
      mean(rows.map((r) => r.same_span.token_saved)).toFixed(2),
    ),
    mean_token_reduction_pct: Number(
      mean(rows.map((r) => r.same_span.token_saved_pct)).toFixed(2),
    ),
    mean_standard_bytes: Number(
      mean(rows.map((r) => r.same_span.standard_bytes)).toFixed(2),
    ),
    mean_compact_bytes: Number(
      mean(rows.map((r) => r.same_span.compact_bytes)).toFixed(2),
    ),
    mean_bytes_saved: Number(
      mean(rows.map((r) => r.same_span.bytes_saved)).toFixed(2),
    ),
  },
  arms: {
    standard_2000: summarizeArm("standard_2000"),
    compact_2000: summarizeArm("compact_2000"),
    compact_1500: summarizeArm("compact_1500"),
  },
  rows,
};

const outPath = join(root, "eval/summaries/compact-format-v012.json");
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
console.log(
  JSON.stringify(
    {
      same_span_envelope_savings: summary.same_span_envelope_savings,
      arms: summary.arms,
    },
    null,
    2,
  ),
);
