import test from "node:test";
import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { resolve, join, relative, isAbsolute, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../dist/mcp/index.js";
import { context, expand, refreshIndex } from "../dist/index.js";
import { refreshIndexSnapshot } from "../dist/indexer.js";

async function fixture(t, beforeCleanup) {
  const parent = resolve(".cache/tests");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "fastpath-"));
  await cp(resolve("tests/fixtures/basic-project"), root, {
    recursive: true,
    filter: (path) => !path.includes(sep + "cache"),
  });
  t.after(async () => {
    await beforeCleanup?.();
    const rel = relative(parent, root);
    assert.ok(!rel.startsWith("..") && !isAbsolute(rel));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test("stat-gated warm fast path skips hashing after racy window and detects same-ms same-size edits", async (t) => {
  const root = await fixture(t);
  const target = join(root, "src/db/session.ts");

  refreshIndex(root);
  // Wait past the 2s racy-clean guard, verify once so stat_captured_ns advances safely, then confirm pure stat reuse.
  await new Promise((r) => setTimeout(r, 2150));
  refreshIndexSnapshot(root, {}, { fast_stat: true });

  const fast = refreshIndexSnapshot(root, {}, { fast_stat: true });
  assert.equal(fast.result.parsed_files, 0);
  assert.equal(fast.result.timings_ms.verification, 0);
  assert.equal(fast.view.files.get("src/db/session.ts").stat_reused, true);

  // Same-size edit within the 2s racy window is caught safely.
  const before = await readFile(target, "utf8");
  const replacement = before.replace("readSession", "findSession");
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(before));
  await writeFile(target, replacement);

  const afterSameMs = await context(root, "symbol:findSession");
  assert.equal(afterSameMs.status, "ok");
  assert.equal(afterSameMs.items[0].reference.path, "src/db/session.ts");
  assert.match(afterSameMs.items[0].excerpt, /findSession/);

  const afterOld = await context(root, "symbol:readSession");
  assert.equal(
    afterOld.items.some(
      (item) =>
        item.reference.path === "src/db/session.ts" &&
        /readSession/.test(item.excerpt),
    ),
    false,
  );
});

test("timestamp-preserving same-size edits invalidate via ctime_ns and live-byte check", async (t) => {
  const root = await fixture(t);
  const target = join(root, "src/db/session.ts");
  const original = await readFile(target, "utf8");
  const initial = await context(root, "symbol:readSession");
  assert.equal(initial.status, "ok");

  const info = await stat(target);
  const modified = original.replace("readSession", "keepSession");
  assert.equal(Buffer.byteLength(modified), Buffer.byteLength(original));
  await writeFile(target, modified);
  await utimes(target, info.atime, info.mtime);

  const refreshed = await context(root, "symbol:keepSession");
  assert.equal(refreshed.status, "ok");
  assert.equal(refreshed.items[0].reference.path, "src/db/session.ts");
  assert.match(refreshed.items[0].excerpt, /keepSession/);

  const stale = await expand(root, initial.items[0].reference);
  assert.equal(stale.status, "stale_reference");
  assert.deepEqual(stale.items, []);
  assert.ok(stale.replacement);
  assert.notEqual(
    stale.replacement.content_hash,
    initial.items[0].reference.content_hash,
  );
});

test("deleted and renamed files reconcile cleanly during fast-path refresh", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "src/tempHelper.ts"),
    "export function ephemeralHelper() { return 42; }\n",
  );
  const first = await context(root, "symbol:ephemeralHelper");
  assert.equal(first.status, "ok");
  assert.equal(first.items[0].reference.path, "src/tempHelper.ts");

  await rename(
    join(root, "src/tempHelper.ts"),
    join(root, "src/renamedHelper.ts"),
  );
  const second = await context(root, "symbol:ephemeralHelper");
  assert.equal(second.status, "ok");
  assert.equal(second.items[0].reference.path, "src/renamedHelper.ts");
  assert.equal(
    second.items.some((item) => item.reference.path === "src/tempHelper.ts"),
    false,
  );

  await rm(join(root, "src/renamedHelper.ts"));
  const third = await context(root, "symbol:ephemeralHelper");
  assert.equal(third.status, "no_match");
});

test("symlink swapped over a previously cached file is excluded and expand returns unavailable_reference", async (t) => {
  const root = await fixture(t);
  const outside = resolve(".cache/tests");
  const secretTarget = join(outside, "symlink-secret-" + Date.now() + ".ts");
  await writeFile(secretTarget, "export const leakedSecret = 'secret';\n");
  t.after(async () => {
    await rm(secretTarget, { force: true });
  });

  const target = join(root, "src/db/session.ts");
  const initial = await context(root, "symbol:readSession");
  assert.equal(initial.status, "ok");
  const ref = initial.items[0].reference;

  await rm(target);
  try {
    await symlink(secretTarget, target);
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      // On Windows without Developer Mode, test directory junction exclusion directly.
      const linkedDirTarget = join(outside, "junction-secret-" + Date.now());
      await mkdir(linkedDirTarget, { recursive: true });
      await writeFile(
        join(linkedDirTarget, "hidden.ts"),
        "export const leakedSecret = 'secret';\n",
      );
      t.after(async () => {
        await rm(linkedDirTarget, { recursive: true, force: true });
      });
      await symlink(linkedDirTarget, join(root, "src/linked"), "junction");
      const junctionCtx = await context(root, "leakedSecret");
      assert.equal(junctionCtx.status, "no_match");
      assert.equal(JSON.stringify(junctionCtx).includes("leakedSecret"), false);
      const expanded = await expand(root, ref);
      assert.equal(expanded.status, "unavailable_reference");
      return;
    }
    throw error;
  }

  const after = await context(root, "leakedSecret");
  assert.equal(after.status, "no_match");
  assert.equal(JSON.stringify(after).includes("leakedSecret"), false);

  const expanded = await expand(root, ref);
  assert.equal(expanded.status, "unavailable_reference");
  assert.deepEqual(expanded.items, []);
});

test("persistent MCP IndexStore sees external writer generation bumps cleanly", async (t) => {
  let server, client;
  const root = await fixture(t, async () => {
    await client?.close();
    await server?.close();
  });
  server = createMcpServer(root);
  client = new Client({ name: "fastpath-mcp-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);

  const r1 = JSON.parse(
    (
      await client.callTool({
        name: "ctx_context",
        arguments: { query: "symbol:readSession" },
      })
    ).content[0].text,
  );
  assert.equal(r1.status, "ok");
  const gen1 = r1.generation;

  await writeFile(
    join(root, "src/externalWriter.ts"),
    "export function externalSymbolUpdate() { return 'ok'; }\n",
  );
  const external = refreshIndex(root);
  assert.ok(external.generation > gen1);

  const r2 = JSON.parse(
    (
      await client.callTool({
        name: "ctx_context",
        arguments: { query: "symbol:externalSymbolUpdate" },
      })
    ).content[0].text,
  );
  assert.equal(r2.status, "ok");
  assert.equal(r2.items[0].reference.path, "src/externalWriter.ts");
  assert.equal(r2.generation, external.generation);
});

test("CRLF line endings preserve exact excerpt provenance across context and expand", async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, "src/crlf.ts"),
    "export function crlfAlpha() {\r\n  return 'win-line-1';\r\n}\r\nexport function crlfBeta() {\r\n  return 'win-line-2';\r\n}\r\n",
  );
  const ctx = await context(root, "symbol:crlfBeta");
  assert.equal(ctx.status, "ok");
  assert.equal(ctx.items[0].reference.path, "src/crlf.ts");
  assert.match(ctx.items[0].excerpt, /win-line-2/);

  const exp = await expand(root, ctx.items[0].reference, {
    before: 1,
    after: 1,
  });
  assert.equal(exp.status, "expanded");
  const lines = (await readFile(join(root, "src/crlf.ts"), "utf8")).split("\n");
  assert.equal(
    exp.items[0].excerpt,
    lines
      .slice(
        exp.items[0].reference.start_line - 1,
        exp.items[0].reference.end_line,
      )
      .join("\n"),
  );
});

test("legacy SQLite cache without stat columns migrates automatically", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, ".ctx/cache"), { recursive: true });
  const db = new DatabaseSync(join(root, ".ctx/cache/index.sqlite"));
  db.exec(`
    CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL);
    CREATE TABLE files(path TEXT PRIMARY KEY,content_hash TEXT NOT NULL,bytes INTEGER NOT NULL,kind TEXT NOT NULL,facts TEXT);
    CREATE TABLE symbols(path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,ordinal INTEGER NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,signature TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,PRIMARY KEY(path,ordinal));
    CREATE TABLE imports(source TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,ordinal INTEGER NOT NULL,specifier TEXT,target TEXT,kind TEXT NOT NULL,form TEXT NOT NULL,resolution TEXT NOT NULL,line INTEGER NOT NULL,detail TEXT NOT NULL,PRIMARY KEY(source,ordinal));
    CREATE TABLE chunks(id INTEGER PRIMARY KEY,path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,ordinal INTEGER NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,text TEXT NOT NULL);
    CREATE VIRTUAL TABLE chunk_search USING fts5(exact_identifiers,subtokens,path,signature,body);
  `);
  db.close();

  const res = await context(root, "symbol:readSession");
  assert.equal(res.status, "ok");
  const migrated = new DatabaseSync(join(root, ".ctx/cache/index.sqlite"));
  try {
    const cols = migrated
      .prepare("PRAGMA table_info(files)")
      .all()
      .map((c) => c.name);
    assert.ok(cols.includes("mtime_ns"));
    assert.ok(cols.includes("ctime_ns"));
    assert.ok(cols.includes("ino"));
    const row = migrated
      .prepare("SELECT mtime_ns,ctime_ns,ino FROM files WHERE path=?")
      .get("src/db/session.ts");
    assert.ok(row.mtime_ns && row.ctime_ns && row.ino !== null);
  } finally {
    migrated.close();
  }
});
