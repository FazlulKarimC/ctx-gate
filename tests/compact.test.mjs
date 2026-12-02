import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../dist/mcp/index.js";
import {
  PACKAGE_VERSION,
  CompactContextResultSchema,
  CompactExpandResultSchema,
  context,
  expand,
  renderResult,
} from "../dist/index.js";
import { tokenCounter } from "../dist/retrieval/budget.js";

async function fixture(t, beforeCleanup) {
  const parent = resolve(".cache/tests");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "compact-"));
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

test("PACKAGE_VERSION matches package.json and MCP server advertises the same version", async (t) => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(PACKAGE_VERSION, pkg.version);

  let server, client;
  const root = await fixture(t, async () => {
    await client?.close();
    await server?.close();
  });
  server = createMcpServer(root);
  client = new Client({ name: "version-check", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  assert.equal(client.getServerVersion()?.version, pkg.version);
});

test("compact wire format hoists root_id/view_id, preserves exact o200k_base budget, and works seamlessly with expand & MCP", async (t) => {
  let server, client;
  const root = await fixture(t, async () => {
    await client?.close();
    await server?.close();
  });
  const counter = await tokenCounter("o200k_base");

  const standard = await context(root, "session", {
    encoding: "o200k_base",
    budget_tokens: 2000,
    format: "standard",
  });
  const compact = await context(root, "session", {
    encoding: "o200k_base",
    budget_tokens: 2000,
    format: "compact",
  });

  CompactContextResultSchema.parse(compact);
  assert.equal(compact.format, "compact");
  assert.equal(compact.root_id, standard.root_id);
  assert.equal(compact.view_id, standard.view_id);
  assert.ok(compact.items.length >= standard.items.length);

  // Every compact item strips redundant schema_version/root_id/view_id while keeping full SHA-256 content_hash.
  for (const item of compact.items) {
    assert.equal("schema_version" in item.reference, false);
    assert.equal("root_id" in item.reference, false);
    assert.equal("view_id" in item.reference, false);
    assert.match(item.reference.content_hash, /^[a-f0-9]{64}$/);
  }

  const compactRendered = renderResult(compact);
  assert.equal(compact.budget.bytes, Buffer.byteLength(compactRendered));
  assert.equal(compact.budget.count, counter.count(compactRendered));
  assert.ok(compact.budget.count < standard.budget.count);
  assert.ok(compact.budget.bytes < standard.budget.bytes);

  // expand() accepts compact references directly and returns compact or standard envelopes.
  const compactRef = compact.items[0].reference;
  const expanded = CompactExpandResultSchema.parse(
    await expand(root, compactRef, {
      encoding: "o200k_base",
      format: "compact",
    }),
  );
  assert.equal(expanded.status, "expanded");
  assert.equal(expanded.items[0].reference.path, compactRef.path);

  // MCP end-to-end with compact mode + stale_reference detection.
  server = createMcpServer(root);
  client = new Client({ name: "compact-mcp", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);

  const mcpCtx = CompactContextResultSchema.parse(
    JSON.parse(
      (
        await client.callTool({
          name: "ctx_context",
          arguments: {
            query: "session",
            encoding: "o200k_base",
            format: "compact",
          },
        })
      ).content[0].text,
    ),
  );
  const targetRef = mcpCtx.items[0].reference;
  const targetPath = join(root, targetRef.path);
  await writeFile(
    targetPath,
    (await readFile(targetPath, "utf8")) + "\n// edited after compact ref\n",
  );
  const staleRes = await client.callTool({
    name: "ctx_expand",
    arguments: { reference: targetRef, format: "compact" },
  });
  assert.equal(staleRes.isError, true);
  const stalePayload = CompactExpandResultSchema.parse(
    JSON.parse(staleRes.content[0].text),
  );
  assert.equal(stalePayload.status, "stale_reference");
  assert.ok(stalePayload.replacement);
  assert.notEqual(
    stalePayload.replacement.content_hash,
    targetRef.content_hash,
  );
});
