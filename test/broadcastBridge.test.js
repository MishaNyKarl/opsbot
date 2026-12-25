import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BroadcastStore } from "../src/broadcastStore.js";
import { BroadcastBridge } from "../src/broadcastBridge.js";
import { TelegramClient } from "../src/telegram.js";

test("backfills bot history and replies idempotently and keeps retrying failures", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opsbot-bridge-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const broadcasts = new BroadcastStore(dir, {}); await broadcasts.load();
  broadcasts.data.broadcasts.push({ id: "abcdef0123456789", authorId: "1", content: { type: "text", text: "News" }, recipients: ["2"], attachments: [], createdAt: new Date().toISOString() });
  broadcasts.data.replies.push({ id: "a0556e3f-c8ad-46c1-8c8f-0b3728a887aa", broadcastId: "abcdef0123456789", senderId: "2", content: { type: "text", text: "Answer" }, createdAt: new Date().toISOString() });
  const users = [{ telegramId: "1", status: "active", role: "admin", username: "admin", tags: [] }, { telegramId: "2", status: "active", role: "buyer", username: "buyer", tags: ["team"] }];
  const storage = { listUsers: () => users, getUser: (id) => users.find((user) => user.telegramId === String(id)) };
  const events = []; let failReply = true;
  const identity = { configured: true, async call(endpoint, body) {
    if (endpoint === "broadcasts/claim") return { item: null };
    if (body.kind === "reply" && failReply) { failReply = false; throw new Error("offline"); }
    events.push(body); return { ok: true };
  } };
  const bridge = new BroadcastBridge({ broadcasts, storage, identity, bot: {} });
  await bridge.run();
  await bridge.run();
  assert.equal(events.filter((e) => e.kind === "broadcast").length, 1);
  assert.equal(events.filter((e) => e.kind === "reply").length, 1);
  assert.equal(events.find((e) => e.kind === "reply").item.senderName, "buyer");
  assert.equal(events.filter((e) => e.kind === "directory").length, 2);
});

test("portal claim persists the message and attachments before invoking delivery", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opsbot-claim-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const broadcasts = new BroadcastStore(dir, {}); await broadcasts.load();
  const storage = { getUser: () => ({ telegramId: "1", status: "active" }), listUsers: () => [] };
  let claimCount = 0, delivered;
  const identity = { configured: true, async call(endpoint) {
    if (endpoint === "broadcasts/claim") return { item: claimCount++ ? null : { id: "0123456789abcdef", authorId: "1", tag: "team", content: { type: "text", text: "Hello" }, uploads: [{ id: "11111111-1111-4111-8111-111111111111", kind: "document", name: "file.txt" }] } };
    return { ok: true };
  }, async broadcastFile() { return Buffer.from("file bytes"); } };
  const bot = { broadcastRecipients: () => [{ telegramId: "2" }], async deliverBroadcast(author, draft) { delivered = { author, draft }; } };
  const bridge = new BroadcastBridge({ broadcasts, storage, identity, bot });
  await bridge.claim();
  assert.equal(delivered.author, "1");
  assert.deepEqual(delivered.draft.recipients, ["2"]);
  const saved = broadcasts.get("0123456789abcdef");
  assert.equal((await broadcasts.readFile(saved.attachments[0].localFile)).toString(), "file bytes");
  assert.equal(saved.fromPortal, true);
});

test("portal file upload uses multipart and preserves reply controls", async () => {
  const telegram = new TelegramClient("test-token");
  const original = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => { captured = { url: String(url), options }; return { ok: true, async json() { return { ok: true, result: { message_id: 7 } }; } }; };
  try {
    const result = await telegram.sendContent("2", { type: "document", name: "report.txt", text: "Caption", uploadBytes: Buffer.from("data") }, { reply_markup: { inline_keyboard: [[{ text: "Ответить", callback_data: "reply" }]] } });
    assert.equal(result.message_id, 7);
    assert.match(captured.url, /sendDocument$/);
    assert.equal(captured.options.body.get("caption"), "Caption");
    assert.equal(captured.options.body.get("document").name, "report.txt");
    assert.match(captured.options.body.get("reply_markup"), /reply/);
  } finally { globalThis.fetch = original; }
});

test("portal job reaches selected recipients once and retains reply buttons", async (t) => {
  const { Bot } = await import("../src/bot.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opsbot-real-delivery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const broadcasts = new BroadcastStore(dir, {}); await broadcasts.load();
  const users = [{ telegramId: "1", role: "buyer", status: "active", tags: [] }, { telegramId: "2", role: "buyer", status: "active", tags: ["team"] }, { telegramId: "3", role: "buyer", status: "active", tags: ["other"] }];
  const storage = { getUser: (id) => users.find((user) => user.telegramId === String(id)), listUsers: () => users };
  const sent = [];
  const telegram = { async sendContent(id, content, extra) { sent.push({ id, content, extra }); }, async sendMessage() { return { message_id: 1 }; } };
  const bot = new Bot({ broadcasts, storage, telegram, bootstrapAdminIds: new Set() });
  const identity = { async call() { return { item: { id: "fedcba9876543210", authorId: "1", tag: "team", content: { type: "text", text: "News" }, uploads: [{ id: "11111111-1111-4111-8111-111111111111", kind: "document", name: "file.txt" }] } }; }, async broadcastFile() { return Buffer.from("file bytes"); } };
  const bridge = new BroadcastBridge({ broadcasts, storage, telegram, identity, bot });
  await bridge.claim();
  assert.deepEqual(sent.map((item) => item.id), ["2"]);
  assert.equal(sent[0].content.type, "document");
  assert.equal(sent[0].content.text, "News");
  assert.equal(sent[0].content.uploadBytes.toString(), "file bytes");
  assert.equal(sent[0].extra.reply_markup.inline_keyboard[0][0].callback_data, "broadcast_reply:fedcba9876543210");
  assert.equal(broadcasts.get("fedcba9876543210").status, "sent");
  assert.deepEqual(broadcasts.get("fedcba9876543210").recipients, ["2"]);
  await bot.saveBroadcastReply({ from: { id: 2 }, text: "Ответ" }, "fedcba9876543210");
  assert.equal(broadcasts.data.replies[0].delivery, "delivered");
  assert.equal(sent.at(-1).id, "1");
  assert.equal(sent.at(-1).content.text, "Ответ");
});
