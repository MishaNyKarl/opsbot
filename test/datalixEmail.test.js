import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Storage } from "../src/storage.js";
import { Bot } from "../src/bot.js";
import { Monitor } from "../src/monitor.js";

test("owner sets Datalix login email and it appears in the server alert", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-datalix-"));
  const originalFetch = globalThis.fetch;
  try {
    const storage = new Storage(path.join(dir, "data.json")); await storage.load();
    await storage.upsertUser({ telegramId: "42", status: "active", role: "buyer" });
    await storage.upsertUser({ telegramId: "43", status: "active", role: "buyer" });
    const account = await storage.addAccount({ buyerTelegramId: "42", name: "datalix_vlad", service: "datalix", credentials: { apiKey: "test", baseUrl: "https://example.test/v1" } });
    const sent = [];
    const telegram = { async sendMessage(id, text) { sent.push({ id, text }); } };
    const bot = new Bot({ storage, telegram, bootstrapAdminIds: new Set(), monitor: {}, serverMonitor: {} });
    await assert.rejects(bot.askDatalixEmail("43", "43", account.id), /владелец/);
    await bot.askDatalixEmail("42", "42", account.id);
    await bot.handlePendingInput({ from: { id: 42 }, chat: { id: 42 } }, bot.pendingInputs.get("42"), "owner@example.com");
    assert.equal(storage.getAccount(account.id).loginEmail, "owner@example.com");
    globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).endsWith("/service/list") ? [{ id: "srv1", productdisplay: "KVM Server" }] : { status: "error" }), { status: 200 });
    const report = await new Monitor({ storage, telegram }).checkAccount(account);
    assert.equal(report.ok, true);
    assert.match(sent.at(-1).text, /Почта входа Datalix: owner@example.com/);
    assert.match(sent.at(-1).text, /KVM Server srv1/);
    assert.doesNotMatch(sent.at(-1).text, /apiKey|Bearer/);
  } finally { globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }); }
});
