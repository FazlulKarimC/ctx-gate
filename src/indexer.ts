import { performance } from "node:perf_hooks";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type Coverage } from "./contracts/index.js";
import {
  captureWorktree,
  digest,
  isConfigurationPath,
  isNotePath,
  verifyLiveFile,
  type CaptureOptions,
  type GitIgnoreCache,
  type ScanLimits,
} from "./workspace/snapshot.js";
import {
  buildAnalysisContext,
  parseSource,
  resolveImports,
  chunksFor,
  ANALYZER_VERSION,
  type SyntaxFacts,
  type ImportFact,
} from "./analyzer/index.js";
import { IndexStore, type IndexMetadata } from "./store/index.js";

export interface RefreshOptions extends ScanLimits {
  verify_hashes?: boolean;
}
export interface InternalRefreshOptions {
  fast_stat?: boolean;
  store?: IndexStore;
  git_cache?: GitIgnoreCache;
}

export function refreshIndex(root: string, options: RefreshOptions = {}) {
  const { verify_hashes: _verifyHashes, ...limits } = options;
  return refreshIndexSnapshot(root, limits, { fast_stat: false }).result;
}

/** Internal retrieval path retains the exact observed bytes for evidence validation. */
export function refreshIndexSnapshot(
  root: string,
  options: ScanLimits = {},
  internal: InternalRefreshOptions = {},
) {
  if (!existsSync(resolve(root, ".ctx/config.json")))
    throw new Error(
      "Workspace is not initialized. Run ctxgate init before persisting an index.",
    );
  const totalStart = performance.now();
  let conflict = "";
  let allowFastStat = Boolean(internal.fast_stat);
  let fallbackUsed = false;
  const sharedStore = internal.store?.isOpen() ? internal.store : undefined;
  for (let attempt = 0; attempt < 2;) {
    const store = sharedStore ?? new IndexStore(root);
    try {
      const previous = store.metadata();
      const cachedStats =
        allowFastStat &&
        previous?.analyzer === ANALYZER_VERSION &&
        previous.stat_captured_ns
          ? store.cachedStats()
          : null;
      const captureNowNs = BigInt(Date.now()) * 1_000_000n;
      const captureOptions: CaptureOptions = {
        ...(cachedStats && previous?.stat_captured_ns
          ? {
              stat_cache: {
                files: cachedStats,
                captured_ns: BigInt(previous.stat_captured_ns),
              },
            }
          : {}),
        ...(internal.git_cache ? { git_cache: internal.git_cache } : {}),
      };
      const scan = captureWorktree(root, options, captureOptions);
      if (store.path !== resolve(scan.view.root, ".ctx/cache/index.sqlite")) {
        throw new Error("Resolved root mismatch with cache path");
      }
      const configHash = digest(JSON.stringify(scan.config));
      const beforeGeneration = previous?.generation ?? 0;

      // Zero-change fast exit when stat-gated discovery matches the persisted generation.
      if (
        allowFastStat &&
        previous &&
        previous.analyzer === ANALYZER_VERSION &&
        previous.view_id === scan.view.id &&
        previous.config_hash === configHash &&
        previous.notes_isolated === true &&
        previous.scan_coverage &&
        JSON.stringify(previous.scan_coverage) === JSON.stringify(scan.coverage)
      ) {
        const statsToRefresh = cachedStats
          ? [...scan.view.files.values()].filter((file) => {
              if (!file.stat) return false;
              const old = cachedStats.get(file.path);
              return (
                old &&
                (old.mtime_ns !== file.stat.mtime_ns ||
                  old.ctime_ns !== file.stat.ctime_ns ||
                  old.ino !== file.stat.ino)
              );
            })
          : [];
        const hasFreshlyHashed = [...scan.view.files.values()].some(
          (file) =>
            !file.stat_reused &&
            !isConfigurationPath(file.path) &&
            !isNotePath(file.path),
        );
        const publishStart = performance.now();
        if (
          statsToRefresh.length > 0 ||
          (hasFreshlyHashed &&
            previous.stat_captured_ns !== captureNowNs.toString())
        ) {
          store.db.exec("BEGIN IMMEDIATE");
          try {
            if ((store.metadata()?.generation ?? 0) === beforeGeneration) {
              if (statsToRefresh.length > 0) {
                const updateStat = store.db.prepare(
                  "UPDATE files SET mtime_ns=?,ctime_ns=?,ino=? WHERE path=?",
                );
                for (const file of statsToRefresh) {
                  updateStat.run(
                    file.stat!.mtime_ns,
                    file.stat!.ctime_ns,
                    file.stat!.ino,
                    file.path,
                  );
                }
              }
              if (hasFreshlyHashed) {
                store.db
                  .prepare(
                    "INSERT INTO metadata(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                  )
                  .run(
                    JSON.stringify({
                      ...previous,
                      stat_captured_ns: captureNowNs.toString(),
                    }),
                  );
              }
            }
            store.db.exec("COMMIT");
          } catch (error) {
            if (store.db.isTransaction) store.db.exec("ROLLBACK");
            throw error;
          }
        }
        const coverage = previous.coverage as Coverage;
        let reusedSources = 0;
        for (const file of scan.view.files.values())
          if (file.kind === "source") reusedSources++;
        const result = {
          schema_version: 1 as const,
          operation: "index" as const,
          status: coverage.complete ? "complete" : "incomplete",
          root: scan.view.root,
          view_id: scan.view.id,
          generation: beforeGeneration,
          analyzer: ANALYZER_VERSION,
          database: store.path,
          default_budget_tokens: scan.config.budget_tokens,
          files: scan.view.files.size,
          source_files: reusedSources,
          parsed_files: 0,
          reused_files: reusedSources,
          removed_files: 0,
          symbol_count: Number(
            (
              store.db.prepare("SELECT count(*) total FROM symbols").get() as {
                total: number;
              }
            ).total,
          ),
          import_count: Number(
            (
              store.db.prepare("SELECT count(*) total FROM imports").get() as {
                total: number;
              }
            ).total,
          ),
          bytes: scan.bytes,
          coverage,
          exclusions: scan.exclusions,
          recovered_cache: store.recovered,
          git: scan.git,
          timings_ms: {
            scan: scan.scan_ms,
            configuration: 0,
            parse: 0,
            resolution: 0,
            verification: 0,
            publish: performance.now() - publishStart,
            total: performance.now() - totalStart,
          },
        };
        return { result, view: scan.view };
      }

      const contextStart = performance.now();
      const cached = store.cachedFiles();
      // Repair older caches locally: notes must not affect FTS/BM25 statistics.
      const legacyNotes = new Set(
        (
          store.db
            .prepare(
              "SELECT DISTINCT path FROM chunk_search WHERE lower(path) LIKE '.ctx/notes/%'",
            )
            .all() as { path: string }[]
        ).map((row) => row.path),
      );
      const context = buildAnalysisContext(scan.view);
      const metadataSame =
        previous?.analyzer === ANALYZER_VERSION &&
        previous.context_hash === context.fingerprint &&
        previous.config_hash === configHash;
      // Ensure every file needing parse or chunk generation has live text loaded.
      let missingTextForChanged = false;
      const changedPaths = new Set<string>();
      const liveTextOverrides = new Map<
        string,
        typeof scan.view.files extends ReadonlyMap<string, infer V> ? V : never
      >();
      for (const file of scan.view.files.values()) {
        const old = cached.get(file.path);
        const unchanged =
          old?.content_hash === file.hash &&
          old.kind === file.kind &&
          metadataSame &&
          !legacyNotes.has(file.path);
        const needsWrite =
          !unchanged || (file.kind === "source" && !old?.facts);
        if (needsWrite) {
          changedPaths.add(file.path);
          if (file.stat_reused) {
            const live = verifyLiveFile(
              scan.view.root,
              file.path,
              options.max_file_bytes,
            );
            if (live && live.hash === file.hash) {
              liveTextOverrides.set(file.path, {
                ...file,
                text: live.text,
                stat_reused: false,
              });
            } else {
              missingTextForChanged = true;
              break;
            }
          }
        }
      }
      if (missingTextForChanged && allowFastStat && !fallbackUsed) {
        allowFastStat = false;
        fallbackUsed = true;
        continue;
      }

      const prepared = new Map<
        string,
        { facts: SyntaxFacts | null; changed: boolean }
      >();
      let parsed = 0,
        reused = 0;
      const reasons: Coverage["reasons"] = [
        ...scan.coverage.reasons,
        ...context.reasons,
      ];
      const parseStart = performance.now();
      for (const file of scan.view.files.values()) {
        const effectiveFile = liveTextOverrides.get(file.path) ?? file;
        const old = cached.get(file.path);
        const unchanged =
          old?.content_hash === file.hash &&
          old.kind === file.kind &&
          metadataSame &&
          !legacyNotes.has(file.path);
        let facts: SyntaxFacts | null = null;
        if (file.kind === "source") {
          if (unchanged && old.facts) {
            facts = old.facts;
            reused++;
          } else {
            facts = parseSource(effectiveFile, context);
            parsed++;
          }
          for (const error of facts.errors)
            reasons.push({
              code: "syntax_or_project_error",
              message: error,
              path: file.path,
            });
        }
        prepared.set(file.path, {
          facts,
          changed: !unchanged || (file.kind === "source" && !old?.facts),
        });
      }
      const parseMs = performance.now() - parseStart;
      const resolutionStart = performance.now();
      const imports: ImportFact[] = [];
      for (const file of scan.view.files.values()) {
        const facts = prepared.get(file.path)!.facts;
        if (facts) imports.push(...resolveImports(file, facts, context));
      }
      for (const item of imports)
        if (
          !["resolved_local", "external_declared", "builtin"].includes(
            item.resolution,
          )
        )
          reasons.push({
            code: item.resolution,
            message: item.detail,
            path: item.source,
          });
      const resolutionMs = performance.now() - resolutionStart;
      const coverage: Coverage = {
        complete: reasons.length === 0,
        checked_files: scan.view.files.size,
        skipped_files: scan.coverage.skipped_files,
        reasons,
      };
      // Strict double-scan verification for explicit index; stat+changed-file verification on fast_stat.
      const verificationOptions: CaptureOptions = allowFastStat
        ? {
            ...(cachedStats && previous?.stat_captured_ns
              ? {
                  stat_cache: {
                    files: cachedStats,
                    captured_ns: BigInt(previous.stat_captured_ns),
                  },
                }
              : {}),
            always_read_paths: changedPaths,
            ...(internal.git_cache ? { git_cache: internal.git_cache } : {}),
          }
        : {};
      const verification = captureWorktree(root, options, verificationOptions);
      if (
        verification.view.id !== scan.view.id ||
        digest(JSON.stringify(verification.config)) !== configHash ||
        JSON.stringify(verification.coverage) !== JSON.stringify(scan.coverage)
      ) {
        conflict = "Working tree changed while indexing";
        attempt++;
        continue;
      }
      const removed = [...cached.keys()].filter(
        (path) => !scan.view.files.has(path),
      );
      const identical =
        metadataSame &&
        previous?.view_id === scan.view.id &&
        previous.notes_isolated === true &&
        JSON.stringify(previous.coverage) === JSON.stringify(coverage) &&
        ![...prepared.values()].some((item) => item.changed);
      let generation = beforeGeneration;
      const publishStart = performance.now();
      store.db.exec("BEGIN IMMEDIATE");
      try {
        if ((store.metadata()?.generation ?? 0) !== beforeGeneration) {
          conflict = "Another index writer published a generation";
          store.db.exec("ROLLBACK");
          attempt++;
          continue;
        }
        if (!identical) {
          for (const path of removed) store.removeFile(path);
          const putFile = store.db.prepare(
            "INSERT INTO files(path,content_hash,bytes,kind,facts,mtime_ns,ctime_ns,ino) VALUES (?,?,?,?,?,?,?,?)",
          );
          const putSymbol = store.db.prepare(
            "INSERT INTO symbols VALUES (?,?,?,?,?,?,?)",
          );
          const putChunk = store.db.prepare(
            "INSERT INTO chunks(path,ordinal,start_line,end_line,text) VALUES (?,?,?,?,?)",
          );
          const putSearch = store.db.prepare(
            "INSERT INTO chunk_search(rowid,exact_identifiers,subtokens,path,signature,body) VALUES (?,?,?,?,?,?)",
          );
          const updateStat = store.db.prepare(
            "UPDATE files SET mtime_ns=?,ctime_ns=?,ino=? WHERE path=?",
          );
          for (const file of scan.view.files.values()) {
            const item = prepared.get(file.path)!;
            if (!item.changed) {
              if (file.stat) {
                updateStat.run(
                  file.stat.mtime_ns,
                  file.stat.ctime_ns,
                  file.stat.ino,
                  file.path,
                );
              }
              continue;
            }
            store.removeFile(file.path);
            putFile.run(
              file.path,
              file.hash,
              file.bytes,
              file.kind,
              item.facts ? JSON.stringify(item.facts) : null,
              file.stat?.mtime_ns ?? null,
              file.stat?.ctime_ns ?? null,
              file.stat?.ino ?? null,
            );
            item.facts?.symbols.forEach((symbol, index) =>
              putSymbol.run(
                file.path,
                index,
                symbol.name,
                symbol.kind,
                symbol.signature,
                symbol.start_line,
                symbol.end_line,
              ),
            );
            chunksFor(
              liveTextOverrides.get(file.path) ?? file,
              item.facts ?? undefined,
            ).forEach((chunk, index) => {
              const row = putChunk.run(
                file.path,
                index,
                chunk.start_line,
                chunk.end_line,
                chunk.text,
              );
              if (!isNotePath(file.path))
                putSearch.run(
                  row.lastInsertRowid,
                  chunk.identifiers,
                  chunk.subtokens,
                  file.path,
                  chunk.signature,
                  chunk.text,
                );
            });
          }
          store.db.exec("DELETE FROM imports");
          const putImport = store.db.prepare(
            "INSERT INTO imports VALUES (?,?,?,?,?,?,?,?,?)",
          );
          const ordinals = new Map<string, number>();
          for (const item of imports) {
            const ordinal = ordinals.get(item.source) ?? 0;
            putImport.run(
              item.source,
              ordinal,
              item.specifier,
              item.target,
              item.kind,
              item.form,
              item.resolution,
              item.line,
              item.detail,
            );
            ordinals.set(item.source, ordinal + 1);
          }
          generation++;
          const metadata: IndexMetadata = {
            schema_version: 1,
            root: scan.view.root,
            generation,
            view_id: scan.view.id,
            analyzer: ANALYZER_VERSION,
            context_hash: context.fingerprint,
            config_hash: configHash,
            coverage,
            stat_captured_ns: captureNowNs.toString(),
            scan_coverage: scan.coverage,
            notes_isolated: true,
          };
          store.db
            .prepare(
              "INSERT INTO metadata(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            )
            .run(JSON.stringify(metadata));
        } else if (
          previous &&
          (!previous.stat_captured_ns || !previous.scan_coverage)
        ) {
          const updateStat = store.db.prepare(
            "UPDATE files SET mtime_ns=?,ctime_ns=?,ino=? WHERE path=?",
          );
          for (const file of scan.view.files.values()) {
            if (file.stat)
              updateStat.run(
                file.stat.mtime_ns,
                file.stat.ctime_ns,
                file.stat.ino,
                file.path,
              );
          }
          store.db
            .prepare(
              "INSERT INTO metadata(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            )
            .run(
              JSON.stringify({
                ...previous,
                stat_captured_ns: captureNowNs.toString(),
                scan_coverage: scan.coverage,
                notes_isolated: true,
              }),
            );
        }
        store.db.exec("COMMIT");
      } catch (error) {
        if (store.db.isTransaction) store.db.exec("ROLLBACK");
        throw error;
      }
      const result = {
        schema_version: 1 as const,
        operation: "index" as const,
        status: coverage.complete ? "complete" : "incomplete",
        root: scan.view.root,
        view_id: scan.view.id,
        generation,
        analyzer: ANALYZER_VERSION,
        database: store.path,
        default_budget_tokens: scan.config.budget_tokens,
        files: scan.view.files.size,
        source_files: parsed + reused,
        parsed_files: parsed,
        reused_files: reused,
        removed_files: removed.length,
        symbol_count: Number(
          (
            store.db.prepare("SELECT count(*) total FROM symbols").get() as {
              total: number;
            }
          ).total,
        ),
        import_count: imports.length,
        bytes: scan.bytes,
        coverage,
        exclusions: scan.exclusions,
        recovered_cache: store.recovered,
        git: scan.git,
        timings_ms: {
          scan: scan.scan_ms,
          configuration: parseStart - contextStart,
          parse: parseMs,
          resolution: resolutionMs,
          verification: verification.scan_ms,
          publish: performance.now() - publishStart,
          total: performance.now() - totalStart,
        },
      };
      return { result, view: scan.view };
    } finally {
      if (!sharedStore) store.close();
    }
  }
  throw new Error("Index refresh incomplete after one retry: " + conflict);
}
