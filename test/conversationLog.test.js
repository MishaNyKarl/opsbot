import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConversationLog } from "../src/conversationLog.js";
import { Bot } from "../src/bot.js";
import { TelegramClient } from "../src/telegram.js";

test("journal persists events while keeping credentials and free-form text out of storage", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-log-"));
  try {
    const file = path.join(dir, "conversations.json");
    const log = new ConversationLog(file); await log.load();
    await log.append("1", "incoming", "/start");
    await log.append("1", "incoming", "account privateKey123", { pending: "add_account" });
    await log.append("1", "incoming", "plain password");
    await log.append("1", "outgoing", "Введите код 123456 в профиле");
    await log.append("2", "button", "Проверить сейчас");
    const raw = await readFile(file, "utf8");
    assert.doesNotMatch(raw, /privateKey123|plain password|123456/);
    const reloaded = new ConversationLog(file); await reloaded.load();
    assert.equal(reloaded.list("1").length, 4);
    assert.equal(reloaded.list("2")[0].text, "Проверить сейчас");
    assert.equal(reloaded.list("1").at(-1).text, "/start");
    reloaded.events.push({ chatId: "1", kind: "incoming", text: "old", at: new Date(Date.now() - 31 * 86400000).toISOString() });
    await reloaded.prune();
    assert.doesNotMatch(await readFile(file, "utf8"), /old/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("only active admins can open another participant's log", async () => {
  const sent = [];
  const users = [{ telegramId: "1", role: "buyer", status: "active" }, { telegramId: "2", role: "admin", status: "active" }];
  const storage = { getUser(id) { return users.find((user) => user.telegramId === String(id)); }, listUsers() { return users; }, async upsertUser() {} };
  const telegram = { async sendMessage(id, text) { sent.push({ id, text }); }, async answerCallbackQuery() {} };
  const conversations = { async append() {}, list() { return [{ kind: "outgoing", text: "protected log entry", at: new Date().toISOString() }]; } };
  const bot = new Bot({ storage, telegram, conversations, bootstrapAdminIds: new Set() });
  const callback = (id) => ({ id: "q", from: { id }, data: "conversation:1:0", message: { chat: { id, type: "private" } } });
  await bot.handleCallback(callback(1));
  assert.doesNotMatch(sent.at(-1).text, /protected log entry/);
  await bot.handleCallback(callback(2));
  assert.match(sent.at(-1).text, /protected log entry/);
  users[1].status = "pending";
  await bot.handleCallback(callback(2));
  assert.doesNotMatch(sent.at(-1).text, /protected log entry/);
});

test("outgoing delivery failures are logged without logging admin views", async () => {
  const events = [];
  const client = new TelegramClient("unused", { storage: { getUser: () => ({}) }, conversations: { async append(...args) { events.push(args); } } });
  client.call = async () => { throw new Error("failed"); };
  await assert.rejects(client.sendMessage("1", "test"));
  assert.equal(events[0][3].failed, true);
  await assert.rejects(client.sendMessage("1", "private history", { skipConversationLog: true }));
  assert.equal(events.length, 1);
});
