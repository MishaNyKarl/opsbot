import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fetchOpsvaultServers } from "../src/opsvaultServers.js";
import { Storage } from "../src/storage.js";

test("loads all pages and rejects incomplete responses", async () => {
  const fetcher = async (url) => {
    const offset = Number(url.searchParams.get("offset"));
    return { ok: true, json: async () => ({ count: 2, offset, next_offset: offset ? null : 1, results: [{ id: offset + 1, name: "Server", host: `192.0.2.${offset + 1}` }] }) };
  };
  assert.equal((await fetchOpsvaultServers("https://example.com", "key", fetcher)).length, 2);
  await assert.rejects(fetchOpsvaultServers("https://example.com", "key", async () => ({ ok: true, json: async () => ({ count: 2, offset: 0, next_offset: null, results: [] }) })), /Incomplete/);
});

test("sync preserves subscriptions, manual entries and restores removed servers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-"));
  try {
    const storage = new Storage(path.join(dir, "data.json"));
    await storage.load();
    const existing = await storage.addServer({ name: "Old", host: "192.0.2.1" });
    await storage.subscribeServer(existing.id, "42");
    const manual = await storage.addServer({ name: "Manual", host: "192.0.2.2" });
    await storage.syncOpsvaultServers([{ id: 1, name: "New", host: "192.0.2.1" }]);
    assert.deepEqual(storage.getServer(existing.id).subscribers, ["42"]);
    assert.equal(storage.getServer(existing.id).name, "New");
    await storage.syncOpsvaultServers([]);
    assert.equal(storage.getServer(existing.id), undefined);
    assert.ok(storage.getServer(manual.id));
    await storage.syncOpsvaultServers([{ id: 1, name: "New", host: "192.0.2.1" }]);
    assert.deepEqual(storage.getServer(existing.id).subscribers, ["42"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("VirusTotal monitor reads domains from the current OpsVault host", async () => {
  const { getVirustotalDomainsSnapshot } = await import("../src/providers/virustotalDomains.js");
  const previous = globalThis.fetch;
  let requested;
  globalThis.fetch = async (url) => {
    requested = new URL(url);
    return new Response(JSON.stringify({ results: [], next_offset: null }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await getVirustotalDomainsSnapshot({ apiKey: "test", opsvaultApiKey: "test" });
    assert.equal(requested.origin, "https://portalwiki.club");
    assert.equal(requested.pathname, "/api/v1/domains/");
  } finally { globalThis.fetch = previous; }
});
