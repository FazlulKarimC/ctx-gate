import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { type DatabaseSync } from "node:sqlite";
import {
  ExpandReferenceInputSchema,
  ContextResultSchema,
  ExpandResultSchema,
  CompactContextResultSchema,
  CompactExpandResultSchema,
  type Coverage,
  type EvidenceItem,
  type EvidenceReference,
  type ContextResult,
  type ExpandResult,
  type CompactEvidenceItem,
  type CompactReference,
  type CompactCoverage,
  type CompactContextResult,
  type CompactExpandResult,
  type AnyContextResult,
  type AnyExpandResult,
  type ResponseFormat,
} from "../contracts/index.js";
import { refreshIndexSnapshot } from "../indexer.js";
import { IndexStore } from "../store/index.js";
import {
  captureWorktree,
  digest,
  verifyLiveFile,
  type CaptureOptions,
  type GitIgnoreCache,
  type ScanLimits,
} from "../workspace/snapshot.js";
import {
  normalizeQuery,
  quoteFts,
  compareText,
  isNote,
  LEXICAL_DEFAULTS,
  LEXICAL_VARIANTS,
  DEFAULT_LEXICAL_VARIANT,
  type LexicalVariant,
  type Query,
} from "./query.js";
import { behaviorTerms, bodyFocusedCandidates } from "./focus.js";
import { neighbors } from "./neighbors.js";
import { buildAnalysisContext, parseSource } from "../analyzer/index.js";
import type { ReviewedNote } from "../notes/index.js";
import {
  responseBudget,
  measure,
  type BudgetOptions,
  type Counter,
} from "./budget.js";
export { renderResult } from "./budget.js";
export {
  normalizeQuery,
  LEXICAL_VERSION,
  LEXICAL_DEFAULTS,
  LEXICAL_VARIANTS,
  DEFAULT_LEXICAL_VARIANT,
} from "./query.js";
export type { LexicalVariant } from "./query.js";
export type { Encoding, BudgetOptions } from "./budget.js";

export interface ContextOptions extends BudgetOptions {
  scan_limits?: ScanLimits;
  lexical_version?: LexicalVariant;
  neighbors?: boolean;
  notes?: boolean;
}
export interface ExpandOptions extends ContextOptions {
  before?: number;
  after?: number;
}
export interface RetrievalSession {
  store?: IndexStore;
  git_cache?: GitIgnoreCache;
}
export interface Candidate {
  path: string;
  content_hash: string;
  kind: string;
  start_line: number;
  end_line: number;
  file_end: number;
  text: string;
  _lines?: string[];
  tier: number;
  rank: number;
  reason: string;
  focus?: number;
  symbol_start?: number;
  symbol_end?: number;
  focus_role?: number;
  relationship?: EvidenceItem["relationship"];
  atomic?: EvidenceItem;
}
const fields =
  "c.path,f.content_hash,f.kind,c.start_line,c.end_line,c.text,(SELECT max(end_line) FROM chunks e WHERE e.path=c.path) file_end";
const allowed = "c.path NOT LIKE '.ctx/notes/%'";
const rootId = (root: string) => digest(root);
const compactCoverage = (coverage: Coverage): Coverage => ({
  ...coverage,
  reasons: coverage.complete
    ? []
    : [
        {
          code: "incomplete_index",
          message:
            coverage.reasons.length +
            " reasons; inspect ctxgate index for details",
        },
      ],
});
const makeReference = (
  root_id: string,
  view_id: string,
  path: string,
  hash: string,
  start: number,
  end: number,
): EvidenceReference => ({
  schema_version: 1,
  root_id,
  view_id,
  path,
  content_hash: hash,
  start_line: start,
  end_line: end,
});
const toCompactRef = (ref: EvidenceReference): CompactReference => ({
  path: ref.path,
  content_hash: ref.content_hash,
  start_line: ref.start_line,
  end_line: ref.end_line,
});
const toCompactItem = (item: EvidenceItem): CompactEvidenceItem => ({
  reference: toCompactRef(item.reference),
  kind: item.kind,
  reason: item.reason,
  excerpt: item.excerpt,
  ...(item.omitted_before ? { omitted_before: true as const } : {}),
  ...(item.omitted_after ? { omitted_after: true as const } : {}),
  ...(item.relationship ? { relationship: item.relationship } : {}),
  ...(item.note ? { note: item.note } : {}),
});
const linesOf = (candidate: Candidate) =>
  (candidate._lines ??= candidate.text.split("\n"));
const kindFor = (candidate: Candidate): EvidenceItem["kind"] =>
  candidate.kind === "documentation"
    ? "documentation"
    : candidate.kind === "configuration"
      ? "config"
      : /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./.test(
            candidate.path,
          )
        ? "test"
        : "source";
const escapedLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

function candidates(
  db: DatabaseSync,
  query: Query,
  variant: LexicalVariant = "v1",
): Candidate[] {
  const all: Candidate[] = [];
  const focusedMode =
    LEXICAL_VARIANTS[variant].body_focus && behaviorTerms(query).length > 0;
  const limit = LEXICAL_DEFAULTS.candidate_limit;
  for (const path of query.paths) {
    const rows = db
      .prepare(
        `SELECT ${fields} FROM chunks c JOIN files f ON f.path=c.path WHERE ${allowed} AND (c.path=? OR c.path LIKE ? ESCAPE '\\') ORDER BY c.path,c.ordinal LIMIT ?`,
      )
      .all(path, "%/" + escapedLike(path), limit) as unknown as Candidate[];
    all.push(
      ...rows.map((row) => ({
        ...row,
        tier: 0,
        rank: 0,
        reason: "path anchor",
      })),
    );
  }
  if (query.symbols.length) {
    const marks = query.symbols.map(() => "?").join(",");
    const fullSymbol = focusedMode;
    const overlap = fullSymbol
      ? "s.start_line<=c.end_line AND s.end_line>=c.start_line"
      : "s.start_line BETWEEN c.start_line AND c.end_line";
    const rows = db
      .prepare(
        `SELECT ${fields},s.start_line focus${fullSymbol ? ",s.start_line symbol_start,s.end_line symbol_end" : ""} FROM symbols s JOIN chunks c ON c.path=s.path AND ${overlap} JOIN files f ON f.path=c.path WHERE ${allowed} AND s.name COLLATE NOCASE IN (${marks}) ORDER BY c.path,c.start_line,s.ordinal LIMIT ?`,
      )
      .all(...query.symbols, limit) as unknown as Candidate[];
    all.push(
      ...rows.map((row) => ({
        ...row,
        tier: 0,
        rank: 0,
        reason: "exact symbol",
      })),
    );
  }
  const search = (expression: string, tier: number, reason: string) => {
    const rows = db
      .prepare(
        `SELECT ${fields},bm25(chunk_search,${LEXICAL_DEFAULTS.field_weights.join(",")}) rank FROM chunk_search JOIN chunks c ON c.id=chunk_search.rowid JOIN files f ON f.path=c.path WHERE chunk_search MATCH ? AND ${allowed} ORDER BY rank,c.path,c.start_line LIMIT ?`,
      )
      .all(expression, limit) as unknown as Candidate[];
    all.push(...rows.map((row) => ({ ...row, tier, reason })));
  };
  if (query.phrases.length)
    search(query.phrases.map(quoteFts).join(" OR "), 1, "quoted phrase");
  if (query.terms.length)
    search(query.terms.map(quoteFts).join(" OR "), 2, "lexical match");
  const sorted = (
    LEXICAL_VARIANTS[variant].body_focus
      ? bodyFocusedCandidates(all, query)
      : all
  ).sort(
    (a, b) =>
      a.tier - b.tier ||
      a.rank - b.rank ||
      compareText(a.path, b.path) ||
      (a.focus_role ?? 0) - (b.focus_role ?? 0) ||
      (a.focus ?? a.start_line) - (b.focus ?? b.start_line) ||
      compareText(a.reason, b.reason),
  );
  const seen = new Set<string>();
  return sorted
    .filter((row) => {
      const key =
        row.path +
        ":" +
        row.start_line +
        (focusedMode ? ":" + (row.focus ?? "chunk") : "");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

function focusFor(candidate: Candidate, query: Query): number {
  if (candidate.focus) return candidate.focus;
  let best = 0,
    score = -1;
  const lines = linesOf(candidate);
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index]!.toLowerCase();
    const value =
      query.terms.reduce((n, term) => n + (text.includes(term) ? 1 : 0), 0) +
      query.phrases.reduce(
        (n, phrase) => n + (text.includes(phrase.toLowerCase()) ? 4 : 0),
        0,
      );
    if (value > score) {
      score = value;
      best = index;
    }
  }
  return candidate.start_line + best;
}
function itemFor(
  candidate: Candidate,
  root_id: string,
  view_id: string,
  focus: number,
  radius: number,
): EvidenceItem {
  if (candidate.atomic) return candidate.atomic;
  const start = Math.max(candidate.start_line, focus - radius),
    end = Math.min(candidate.end_line, focus + radius);
  return {
    reference: makeReference(
      root_id,
      view_id,
      candidate.path,
      candidate.content_hash,
      start,
      end,
    ),
    kind: kindFor(candidate),
    reason: candidate.reason,
    excerpt: linesOf(candidate)
      .slice(start - candidate.start_line, end - candidate.start_line + 1)
      .join("\n"),
    omitted_before: start > 1,
    omitted_after: end < candidate.file_end,
    ...(candidate.relationship ? { relationship: candidate.relationship } : {}),
  };
}
function fitBase<T extends AnyContextResult | AnyExpandResult>(
  result: T,
  counter: Counter,
) {
  if (!measure(result, counter))
    throw new Error(
      "Budget is too small for required response metadata; increase the allowance",
    );
}
function finish<T extends AnyContextResult | AnyExpandResult>(
  result: T,
  counter: Counter,
): T {
  fitBase(result, counter);
  const compact = "format" in result && result.format === "compact";
  if (result.operation === "context") {
    if (compact) CompactContextResultSchema.parse(result);
    else ContextResultSchema.parse(result);
  } else {
    if (compact) CompactExpandResultSchema.parse(result);
    else ExpandResultSchema.parse(result);
  }
  return result;
}

function packResult<T extends AnyContextResult>(
  result: T,
  ranked: Candidate[],
  query: Query,
  counter: Counter,
  variant: LexicalVariant = "v1",
): T {
  fitBase(result, counter);
  const compact = "format" in result && result.format === "compact";
  const perFile = new Map<string, number>();
  let omitted = false;
  let attempted = 0;
  for (const candidate of ranked) {
    if (
      result.items.length >= LEXICAL_DEFAULTS.max_items ||
      (perFile.get(candidate.path) ?? 0) >= LEXICAL_DEFAULTS.per_file
    ) {
      omitted = true;
      continue;
    }
    if (attempted++ >= LEXICAL_VARIANTS[variant].packing_candidates) {
      omitted = true;
      break;
    }
    const focus = focusFor(candidate, query);
    let selected = false;
    const attemptedSpans = new Set<string>();
    for (const radius of candidate.atomic
      ? [0]
      : [LEXICAL_DEFAULTS.excerpt_radius, 4, 2, 0]) {
      const stdItem = itemFor(
        candidate,
        result.root_id,
        result.view_id,
        focus,
        radius,
      );
      if (variant === "v2") {
        const span =
          stdItem.reference.start_line + ":" + stdItem.reference.end_line;
        if (attemptedSpans.has(span)) continue;
        attemptedSpans.add(span);
      }
      if (
        result.items.some(
          (previous) =>
            previous.reference.path === stdItem.reference.path &&
            previous.reference.start_line <= stdItem.reference.end_line &&
            stdItem.reference.start_line <= previous.reference.end_line,
        )
      )
        break;
      const item = compact ? toCompactItem(stdItem) : stdItem;
      const omissions = result.omitted_notes;
      if (item.note && omissions) {
        result.omitted_notes = omissions.filter(
          (note) => note.id !== item.note!.id,
        ) as T["omitted_notes"];
      }
      result.items.push(item as never);
      result.status = "ok";
      result.budget.truncated = false;
      if (measure(result, counter)) {
        selected = true;
        perFile.set(candidate.path, (perFile.get(candidate.path) ?? 0) + 1);
        break;
      }
      result.items.pop();
      if (omissions) result.omitted_notes = omissions;
    }
    if (!selected) omitted = true;
  }
  result.status = result.items.length
    ? "ok"
    : ranked.length
      ? "budget_too_small"
      : "no_match";
  result.budget.truncated =
    omitted ||
    result.items.some((item) =>
      Boolean(item.omitted_before || item.omitted_after),
    );
  return finish(result, counter);
}

function noteCandidate(
  note: ReviewedNote,
  root: string,
  view: string,
): Candidate {
  const end = note.text.split("\n").length;
  const item: EvidenceItem = {
    reference: makeReference(root, view, note.path, note.content_hash, 1, end),
    kind: "note",
    reason: "accepted scoped rationale; review and freshness are independent",
    excerpt: note.text,
    omitted_before: false,
    omitted_after: false,
    note: note.metadata,
  };
  return {
    path: note.path,
    content_hash: note.content_hash,
    kind: "note",
    start_line: 1,
    end_line: end,
    file_end: end,
    text: note.text,
    tier: 1,
    rank: 0,
    reason: item.reason,
    atomic: item,
  };
}
function validateFeatures(options: ContextOptions) {
  for (const key of ["neighbors", "notes"] as const)
    if (options[key] !== undefined && typeof options[key] !== "boolean")
      throw Error(key + " must be boolean");
  if (
    options.format !== undefined &&
    options.format !== "standard" &&
    options.format !== "compact"
  )
    throw new Error("format must be standard or compact");
}

/** Stat-gated incremental refresh precedes a snapshot read; emitted spans are live-verified. */
export async function context(
  root: string,
  queryText: string,
  options?: ContextOptions & { format?: "standard" },
): Promise<ContextResult>;
export async function context(
  root: string,
  queryText: string,
  options: ContextOptions & { format: "compact" },
): Promise<CompactContextResult>;
export async function context(
  root: string,
  queryText: string,
  options?: ContextOptions,
): Promise<AnyContextResult>;
export async function context(
  root: string,
  queryText: string,
  options: ContextOptions = {},
): Promise<AnyContextResult> {
  return contextWithSession(root, queryText, options);
}

export async function contextWithSession(
  root: string,
  queryText: string,
  options: ContextOptions = {},
  session?: RetrievalSession,
): Promise<AnyContextResult> {
  validateFeatures(options);
  const format: ResponseFormat = options.format ?? "standard";
  const variant = options.lexical_version ?? DEFAULT_LEXICAL_VARIANT;
  if (variant !== "v1" && variant !== "v2")
    throw new Error("lexical_version must be v1 or v2");
  const query = normalizeQuery(queryText);
  const canonicalRoot = realpathSync(root);
  if (!existsSync(resolve(canonicalRoot, ".ctx/config.json")))
    throw new Error(
      "Workspace is not initialized. Run ctxgate init before persisting an index.",
    );
  let repairedCache = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sharedStore = session?.store?.isOpen() ? session.store : undefined;
    const store = sharedStore ?? new IndexStore(canonicalRoot);
    try {
      const { result: indexed, view: observed } = refreshIndexSnapshot(
        canonicalRoot,
        options.scan_limits,
        {
          fast_stat: !repairedCache,
          store,
          ...(session?.git_cache ? { git_cache: session.git_cache } : {}),
        },
      );
      const { counter, budget } = await responseBudget(
        indexed.default_budget_tokens,
        options,
      );
      const diagnostics = [
        ...(query.truncated ? ["Query terms or anchors capped"] : []),
        ...(repairedCache
          ? ["Rebuilt inconsistent derived evidence cache"]
          : []),
      ];
      const cov = compactCoverage(indexed.coverage);
      const compactCov: CompactCoverage = cov.complete
        ? { complete: true }
        : cov;
      const result: AnyContextResult =
        format === "compact"
          ? {
              schema_version: 1,
              format: "compact",
              operation: "context",
              root_id: rootId(indexed.root),
              view_id: indexed.view_id,
              generation: indexed.generation,
              evidence_trust: "repository_data",
              status: "no_match",
              coverage: compactCov,
              ...(indexed.coverage.reasons.length > 0
                ? { coverage_reason_count: indexed.coverage.reasons.length }
                : {}),
              ...(diagnostics.length > 0 ? { diagnostics } : {}),
              items: [],
              budget,
            }
          : {
              schema_version: 1,
              operation: "context",
              root_id: rootId(indexed.root),
              view_id: indexed.view_id,
              generation: indexed.generation,
              evidence_trust: "repository_data",
              status: "no_match",
              coverage: cov,
              coverage_reason_count: indexed.coverage.reasons.length,
              diagnostics,
              items: [],
              budget,
            };
      fitBase(result, counter);
      store.db.exec("BEGIN");
      const metadata = store.metadata();
      if (
        metadata?.generation !== indexed.generation ||
        metadata.view_id !== indexed.view_id
      )
        continue;
      const lexical = candidates(store.db, query, variant);
      let ranked = lexical;
      if (options.neighbors) {
        const graph = neighbors(
          store.db,
          lexical,
          query,
          LEXICAL_VARIANTS[variant].body_focus,
          queryText,
        );
        result.features = { neighbors: graph.stats };
        ranked = [
          ...lexical.slice(0, 3),
          ...graph.candidates.slice(0, 2),
          ...lexical.slice(3),
          ...graph.candidates.slice(2),
        ].slice(0, LEXICAL_DEFAULTS.candidate_limit);
      }
      if (options.notes) {
        const { readNotes, selectNotes } = await import("../notes/index.js");
        const files = store.db
          .prepare(
            "SELECT path,content_hash,bytes FROM files WHERE lower(path) LIKE '.ctx/notes/%' ORDER BY path LIMIT 101",
          )
          .all() as { path: string; content_hash: string; bytes: number }[];
        const sources = files.map((file) => ({
          ...file,
          text:
            file.bytes <= 65536
              ? (
                  store.db
                    .prepare(
                      "SELECT text FROM chunks WHERE path=? ORDER BY ordinal",
                    )
                    .all(file.path) as { text: string }[]
                )
                  .map((row) => row.text)
                  .join("\n")
              : "",
        }));
        const parsed = readNotes(
          sources,
          (path) => {
            const file = store.db
              .prepare(
                "SELECT content_hash FROM files WHERE path=? AND kind!='metadata' AND lower(path) NOT LIKE '.ctx/notes/%'",
              )
              .get(path) as { content_hash: string } | undefined;
            return file
              ? {
                  ...file,
                  hasSymbol: (name: string) =>
                    Boolean(
                      store.db
                        .prepare(
                          "SELECT 1 FROM symbols WHERE path=? AND name=? LIMIT 1",
                        )
                        .get(path, name),
                    ),
                }
              : undefined;
          },
          observed.case_sensitive,
        );
        const eligiblePaths = (
          store.db
            .prepare(
              "SELECT path FROM files WHERE kind!='metadata' AND lower(path) NOT LIKE '.ctx/notes/%'",
            )
            .all() as { path: string }[]
        ).map((row) => row.path);
        const selected = selectNotes(
          parsed.notes,
          query,
          lexical.slice(0, 20).map((row) => row.path),
          eligiblePaths,
        );
        result.features = {
          ...result.features,
          notes: {
            eligible: selected.eligible,
            invalid: parsed.invalid,
            limited: parsed.limited,
          },
        };
        if (parsed.invalid || parsed.limited) {
          if (format === "compact") {
            const compactResult = result as CompactContextResult;
            compactResult.diagnostics = [
              ...(compactResult.diagnostics ?? []),
              "Notes coverage incomplete; invalid or capped files are excluded",
            ];
          } else {
            (result as ContextResult).diagnostics.push(
              "Notes coverage incomplete; invalid or capped files are excluded",
            );
          }
        }
        const additions = selected.notes.map((note) =>
          noteCandidate(note, result.root_id, result.view_id),
        );
        if (additions.length) {
          if (format === "compact") {
            (result as CompactContextResult).omitted_notes = additions.map(
              (note) => ({
                id: note.atomic!.note!.id,
                reference: toCompactRef(note.atomic!.reference),
                reason: "budget" as const,
              }),
            );
          } else {
            (result as ContextResult).omitted_notes = additions.map((note) => ({
              id: note.atomic!.note!.id,
              reference: note.atomic!.reference,
              reason: "budget" as const,
            }));
          }
        } else if (format === "standard") {
          (result as ContextResult).omitted_notes = [];
        }
        ranked = [
          ...ranked.slice(0, 2),
          ...additions.slice(0, 1),
          ...ranked.slice(2, 5),
          ...additions.slice(1),
          ...ranked.slice(5),
        ].slice(0, LEXICAL_DEFAULTS.candidate_limit);
      }
      const packed = packResult(result, ranked, query, counter, variant);
      // Always verify every emitted excerpt against live disk bytes + SHA-256 content_hash.
      const verifiedLines = new Map<
        string,
        { hash: string; lines: string[] }
      >();
      const valid = packed.items.every((item) => {
        let live = verifiedLines.get(item.reference.path);
        if (!live) {
          const observedFile = observed.files.get(item.reference.path);
          if (observedFile && !observedFile.stat_reused) {
            live = {
              hash: observedFile.hash,
              lines: observedFile.text.split("\n"),
            };
          } else {
            const disk = verifyLiveFile(
              indexed.root,
              item.reference.path,
              options.scan_limits?.max_file_bytes,
            );
            if (!disk) return false;
            live = { hash: disk.hash, lines: disk.text.split("\n") };
          }
          verifiedLines.set(item.reference.path, live);
        }
        return (
          live.hash === item.reference.content_hash &&
          item.excerpt ===
            live.lines
              .slice(item.reference.start_line - 1, item.reference.end_line)
              .join("\n")
        );
      });
      if (!valid) {
        store.db.exec("ROLLBACK");
        store.invalidateGeneration(indexed.generation);
        repairedCache = true;
        continue;
      }
      return packed;
    } finally {
      if (store.db.isTransaction) store.db.exec("ROLLBACK");
      if (!sharedStore) store.close();
    }
  }
  throw new Error(
    "Index generation or evidence was inconsistent twice during context lookup; retry the request",
  );
}

/** References are structured data, not capabilities: current scope and target bytes are always re-evaluated. */
export async function expand(
  root: string,
  reference: unknown,
  options?: ExpandOptions & { format?: "standard" },
): Promise<ExpandResult>;
export async function expand(
  root: string,
  reference: unknown,
  options: ExpandOptions & { format: "compact" },
): Promise<CompactExpandResult>;
export async function expand(
  root: string,
  reference: unknown,
  options?: ExpandOptions,
): Promise<AnyExpandResult>;
export async function expand(
  root: string,
  reference: unknown,
  options: ExpandOptions = {},
): Promise<AnyExpandResult> {
  return expandWithSession(root, reference, options);
}

export async function expandWithSession(
  root: string,
  reference: unknown,
  options: ExpandOptions = {},
  session?: RetrievalSession,
): Promise<AnyExpandResult> {
  validateFeatures(options);
  const format: ResponseFormat = options.format ?? "standard";
  const ref = ExpandReferenceInputSchema.parse(reference);
  const canonicalRoot = realpathSync(root);
  if (!existsSync(resolve(canonicalRoot, ".ctx/config.json")))
    throw new Error("Workspace is not initialized; run ctxgate init");
  for (const value of [options.before ?? 20, options.after ?? 20])
    if (!Number.isInteger(value) || value < 0 || value > 80)
      throw new Error(
        "Expansion before/after must be integers between 0 and 80",
      );
  let captureOpts: CaptureOptions = {
    always_read_paths: new Set([ref.path]),
    ...(session?.git_cache ? { git_cache: session.git_cache } : {}),
  };
  let localStore: IndexStore | undefined;
  try {
    const store = session?.store?.isOpen()
      ? session.store
      : existsSync(resolve(canonicalRoot, ".ctx/cache/index.sqlite"))
        ? (localStore = new IndexStore(canonicalRoot))
        : undefined;
    if (store) {
      const meta = store.metadata();
      if (meta?.stat_captured_ns) {
        captureOpts = {
          ...captureOpts,
          stat_cache: {
            files: store.cachedStats(),
            captured_ns: BigInt(meta.stat_captured_ns),
          },
        };
      }
    }
  } finally {
    localStore?.close();
  }
  const scan = captureWorktree(canonicalRoot, options.scan_limits, captureOpts);
  const { counter, budget } = await responseBudget(1000, options);
  const cov = compactCoverage(scan.coverage);
  const compactCov: CompactCoverage = cov.complete ? { complete: true } : cov;
  const result: AnyExpandResult =
    format === "compact"
      ? {
          schema_version: 1,
          format: "compact",
          operation: "expand",
          root_id: rootId(scan.view.root),
          view_id: scan.view.id,
          generation: null,
          evidence_trust: "repository_data",
          status: "unavailable_reference",
          coverage: compactCov,
          ...(scan.coverage.reasons.length > 0
            ? { coverage_reason_count: scan.coverage.reasons.length }
            : {}),
          items: [],
          budget,
        }
      : {
          schema_version: 1,
          operation: "expand",
          root_id: rootId(scan.view.root),
          view_id: scan.view.id,
          generation: null,
          evidence_trust: "repository_data",
          status: "unavailable_reference",
          coverage: cov,
          coverage_reason_count: scan.coverage.reasons.length,
          diagnostics: [],
          items: [],
          budget,
        };
  fitBase(result, counter);
  const file = scan.view.files.get(ref.path);
  if ("root_id" in ref && ref.root_id !== result.root_id) {
    result.status = "invalid_reference";
    return finish(result, counter);
  }
  if (!file || (isNote(ref.path) && !options.notes) || file.kind === "metadata")
    return finish(result, counter);
  let reviewed: ReviewedNote | undefined;
  if (isNote(ref.path)) {
    const { readNotes } = await import("../notes/index.js");
    let analysis: ReturnType<typeof buildAnalysisContext> | undefined;
    const sources = [...scan.view.files.values()]
      .filter((entry) => isNote(entry.path))
      .sort((a, b) => compareText(a.path, b.path))
      .map((entry) => ({
        path: entry.path,
        text: entry.text,
        content_hash: entry.hash,
      }));
    const parsed = readNotes(
      sources,
      (path) => {
        const target = scan.view.files.get(path);
        if (!target || isNote(path) || target.kind === "metadata")
          return undefined;
        return {
          content_hash: target.hash,
          hasSymbol: (name: string) => {
            if (target.kind !== "source") return false;
            const liveTarget = target.stat_reused
              ? (() => {
                  const disk = verifyLiveFile(
                    canonicalRoot,
                    target.path,
                    options.scan_limits?.max_file_bytes,
                  );
                  return disk
                    ? { ...target, text: disk.text, hash: disk.hash }
                    : null;
                })()
              : target;
            if (!liveTarget) return false;
            analysis ??= buildAnalysisContext(scan.view);
            return parseSource(liveTarget, analysis).symbols.some(
              (symbol) => symbol.name === name,
            );
          },
        };
      },
      scan.view.case_sensitive,
    );
    reviewed = parsed.notes.find(
      (note) =>
        note.path === ref.path && note.data.review_status === "accepted",
    );
    if (!reviewed) return finish(result, counter);
  }
  const lines = file.text.split("\n");
  if (file.hash !== ref.content_hash) {
    result.status = "stale_reference";
    const start = Math.min(ref.start_line, lines.length),
      end = Math.min(ref.end_line, lines.length);
    const replacementStd = makeReference(
      result.root_id,
      result.view_id,
      file.path,
      file.hash,
      start,
      end,
    );
    result.replacement =
      format === "compact" ? toCompactRef(replacementStd) : replacementStd;
    if (!measure(result, counter)) {
      delete result.replacement;
      result.budget.truncated = true;
    }
    return finish(result, counter);
  }
  if (ref.end_line > lines.length) {
    result.status = "invalid_reference";
    return finish(result, counter);
  }
  if (reviewed) {
    const stdNote = noteCandidate(
      reviewed,
      result.root_id,
      result.view_id,
    ).atomic!;
    result.items = [
      format === "compact" ? toCompactItem(stdNote) : stdNote,
    ] as typeof result.items;
    result.status = "expanded";
    if (measure(result, counter)) return finish(result, counter);
    result.items = [];
    result.status = "budget_too_small";
    result.budget.truncated = true;
    return finish(result, counter);
  }
  const start = Math.max(1, ref.start_line - (options.before ?? 20)),
    end = Math.min(lines.length, ref.end_line + (options.after ?? 20));
  const candidate: Candidate = {
    path: file.path,
    content_hash: file.hash,
    kind: file.kind,
    start_line: start,
    end_line: end,
    file_end: lines.length,
    text: lines.slice(start - 1, end).join("\n"),
    tier: 0,
    rank: 0,
    reason: "validated source expansion",
  };
  const focus = Math.floor((ref.start_line + ref.end_line) / 2);
  for (const radius of [Math.max(focus - start, end - focus), 20, 10, 4, 0]) {
    const stdItem = itemFor(
      candidate,
      result.root_id,
      result.view_id,
      focus,
      radius,
    );
    result.items = [
      format === "compact" ? toCompactItem(stdItem) : stdItem,
    ] as typeof result.items;
    result.status = "expanded";
    result.budget.truncated = stdItem.omitted_before || stdItem.omitted_after;
    if (measure(result, counter)) return finish(result, counter);
  }
  result.items = [];
  result.status = "budget_too_small";
  result.budget.truncated = true;
  return finish(result, counter);
}

// Assessment runner reuses packing without pretending a direct scan has a persisted generation.
export const retrievalInternals = {
  candidates,
  focusFor,
  itemFor,
  compactCoverage,
  rootId,
  packResult,
};
