import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bot } from "../src/bot.js";
import { ServerMonitor } from "../src/serverMonitor.js";
import { SecretMessages } from "../src/secretMessages.js";
import { TelegramClient } from "../src/telegram.js";
import { Storage } from "../src/storage.js";
import { OpsvaultIdentity } from "../src/opsvaultIdentity.js";

function fixture() {
  const users = [{ telegramId: "1", name: "Employee", username: "employee", role: "buyer", status: "active" }, { telegramId: "2", name: "Admin", username: "admin", role: "admin", status: "active" }];
  const servers = [{ id: "local-7", opsvaultId: 7, name: "Visible server", host: "192.0.2.7", subscribers: ["1", "2"] }];
  const allowed = new Set(["1"]), sent = [], queued = [];
  const storage = {
    getUser: (id) => users.find((user) => user.telegramId === String(id)),
    listUsers: () => users,
    async upsertUser(update) { Object.assign(this.getUser(update.telegramId), update); },
    listServers: () => servers,
    getServer: (id) => servers.find((server) => server.id === id),
    listAccounts: () => [],
    async subscribeServer() { throw new Error("must not subscribe without access"); },
  };
  const identity = {
    configured: true,
    async resources(user) { return allowed.has(user.telegramId) ? { services: [{ id: 5, name: "Visible", type: "VPN" }], servers: [{ id: 7, name: "Visible server", host: "192.0.2.7", port: 22, accounts: [{ id: 9, type: "SSH" }] }] } : { services: [], servers: [] }; },
    async secret(user) { if (!allowed.has(user.telegramId)) throw new Error("Доступ отозван"); return { credentials: { login: "login", password: "private-value" } }; },
  };
  const telegram = { async answerCallbackQuery() {}, async deleteMessage() {}, async sendMessage(id, text, extra) { sent.push({ id: String(id), text, extra }); return { message_id: sent.length }; } };
  const secretMessages = { async add(...args) { queued.push(args); } };
  const bot = new Bot({ storage, telegram, identity, secretMessages, bootstrapAdminIds: new Set(), serverMonitor: {} });
  const callback = (id, data) => bot.handleCallback({ id: "q", data, from: { id: Number(id), username: id === "1" ? "employee" : "admin" }, message: { chat: { id: Number(id), type: "private" } } });
  return { bot, users, servers, sent, queued, allowed, identity, storage, telegram, callback };
}

test("personal lists and old server buttons require live OpsVault permissions, even for bot admins", async () => {
  const f = fixture();
  await f.callback("1", "my_accounts");
  const group = f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data?.startsWith("my_group:"));
  assert.ok(group);
  await f.callback("1", group.callback_data);
  assert.ok(f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "my_service:5"));
  await f.callback("1", "servers");
  assert.ok(f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "my_server:7"));
  await f.callback("2", "servers");
  assert.match(f.sent.at(-1).text, /нет доступных серверов/);
  await f.callback("2", "server:local-7");
  assert.match(f.sent.at(-1).text, /доступ отозван/);
  f.allowed.delete("1");
  await f.callback("1", "server:local-7");
  assert.match(f.sent.at(-1).text, /доступ отозван/);
  await f.callback("1", "subscribe_server:local-7");
  assert.match(f.sent.at(-1).text, /доступ отозван/);
});

test("secret is sent directly, protected and without conversation logging", async () => {
  const f = fixture();
  await f.callback("1", "secret:service:5");
  const message = f.sent.find((item) => item.text.includes("private-value"));
  assert.equal(message.id, "1");
  assert.equal(message.extra.protect_content, true);
  assert.equal(message.extra.skipConversationLog, true);
  assert.equal(f.queued.length, 1);
  assert.equal(f.sent.some((item) => item.text.includes("Да, получить")), false);
});

test("Telegram client does not write secret messages to the conversation log", async () => {
  const logged = [], payloads = [];
  const telegram = new TelegramClient("test", { storage: { getUser: () => ({}) }, conversations: { async append(...args) { logged.push(args); } } });
  telegram.call = async (_method, payload) => { payloads.push(payload); return { message_id: 1 }; };
  await telegram.sendMessage("1", "private-value", { skipConversationLog: true, protect_content: true });
  assert.equal(logged.length, 0);
  assert.equal(payloads[0].protect_content, true);
  assert.equal("skipConversationLog" in payloads[0], false);
});

test("long SSH keys are split into protected messages and all parts are scheduled for deletion", async () => {
  const f = fixture();
  f.identity.secret = async () => ({ credentials: { login: "root", password: "", ssh_key: "x".repeat(5500) } });
  await f.callback("1", "secret:server:9");
  const parts = f.sent.filter((item) => item.extra?.protect_content);
  assert.equal(parts.length, 3);
  assert.equal(f.queued.length, 3);
  assert.ok(parts.every((part) => part.extra.skipConversationLog && part.text.length < 3000));
});

test("revoked secret permission is checked before delivery", async () => {
  const f = fixture();
  f.allowed.delete("1");
  await f.callback("1", "secret:server:9");
  assert.match(f.sent.at(-1).text, /Проверьте доступ/);
  assert.equal(f.sent.some((item) => item.text.includes("private-value")), false);
});

test("permission revoked during the secret request prevents Telegram delivery", async () => {
  const f = fixture();
  f.identity.secret = async () => {
    f.allowed.delete("1");
    return { credentials: { login: "login", password: "private-value" } };
  };
  await f.callback("1", "secret:service:5");
  assert.match(f.sent.at(-1).text, /Доступ к аккаунту отозван/);
  assert.equal(f.sent.some((item) => item.text.includes("private-value")), false);
});

test("if cleanup cannot be scheduled, bot tries to delete the secret immediately", async () => {
  const f = fixture();
  const deleted = [];
  f.bot.secretMessages.add = async () => { throw new Error("disk unavailable"); };
  f.telegram.deleteMessage = async (...args) => { deleted.push(args); };
  await f.callback("1", "secret:service:5");
  assert.equal(deleted.length, 1);
  assert.match(f.sent.at(-1).text, /удалите сообщение вручную/);
});

test("server alerts do not go to subscribers or bot admins without live server access", async () => {
  const f = fixture();
  const monitor = new ServerMonitor({ storage: f.storage, telegram: f.telegram, identity: f.identity });
  await monitor.notifyStatusChange(f.servers[0], "down", null);
  assert.deepEqual(f.sent.map((item) => item.id), ["1"]);
  f.sent.length = 0;
  f.allowed.delete("1");
  await monitor.notifyStatusChange(f.servers[0], "down", null);
  assert.equal(f.sent.length, 0);
});

test("server alerts wait for OpsVault and are retried only after a fresh access check", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-pending-alerts-"));
  try {
    const storage = new Storage(path.join(dir, "data.json")); await storage.load();
    await storage.upsertUser({ telegramId: "1", status: "active", role: "buyer" });
    await storage.syncOpsvaultServers([{ id: 7, name: "Server", host: "192.0.2.7" }]);
    const server = storage.listServers()[0];
    await storage.subscribeServer(server.id, "1");
    await storage.updateServer(server.id, { lastStatus: "down" });
    let online = false, permitted = true;
    const identity = { configured: true, async resources() { if (!online) throw new Error("offline"); return { servers: permitted ? [{ id: 7 }] : [] }; } };
    const sent = [];
    const telegram = { async sendMessage(id, text) { sent.push({ id, text }); } };
    const monitor = new ServerMonitor({ storage, telegram, identity });
    await monitor.notifyStatusChange(server, "down", null);
    assert.equal(storage.listPendingServerAlerts().length, 1);
    assert.equal(sent.length, 0);
    const restored = new Storage(path.join(dir, "data.json")); await restored.load();
    assert.equal(restored.listPendingServerAlerts().length, 1);
    online = true;
    await monitor.flushPendingAlerts();
    assert.equal(sent.length, 1);
    assert.equal(storage.listPendingServerAlerts().length, 0);
    online = false;
    await monitor.notifyStatusChange(server, "down", null);
    online = true; permitted = false;
    await monitor.flushPendingAlerts();
    assert.equal(sent.length, 1);
    assert.equal(storage.listPendingServerAlerts().length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a later queued server state is not removed by completion of an older attempt", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-pending-race-"));
  try {
    const storage = new Storage(path.join(dir, "data.json")); await storage.load();
    await storage.queueServerAlert("1", "server", "down");
    const old = { ...storage.listPendingServerAlerts()[0] };
    await storage.queueServerAlert("1", "server", "up");
    await storage.removePendingServerAlert("1", "server", old.revision);
    assert.equal(storage.listPendingServerAlerts()[0].status, "up");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("secret deletion queue persists only message IDs and retries across restarts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-delete-"));
  try {
    const file = path.join(dir, "deletions.json"), deleted = [];
    const telegram = { async deleteMessage(id, messageId) { deleted.push([id, messageId]); } };
    const q = new SecretMessages(file, telegram); await q.load(); await q.add("1", 33);
    q.entries[0].deleteAfter = 0; await q.save();
    assert.doesNotMatch(await readFile(file, "utf8"), /private-value|password|login/);
    const restored = new SecretMessages(file, telegram); await restored.load(); await restored.drain();
    assert.deepEqual(deleted, [["1", 33]]);
    assert.deepEqual(restored.entries, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("failed secret deletion warns the recipient and retries later", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-delete-fail-"));
  try {
    const warnings = [];
    const telegram = { async deleteMessage() { throw new Error("network error"); }, async sendMessage(...args) { warnings.push(args); } };
    const q = new SecretMessages(path.join(dir, "deletions.json"), telegram);
    await q.load(); await q.add("1", 33);
    q.entries[0].deleteAfter = 0;
    await q.drain();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][1], /удалите его вручную/i);
    assert.ok(q.entries[0].deleteAfter > Date.now());
    q.entries[0].deleteAfter = 0;
    await q.drain();
    assert.equal(warnings.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("2FA is shown only on request, protected, logged by OpsVault and scheduled for expiry", async () => {
  const f = fixture();
  const resources = f.identity.resources;
  f.identity.resources = async (user) => {
    const result = await resources(user);
    for (const service of result.services) service.has_totp = true;
    return result;
  };
  let requests = 0;
  f.identity.totp = async () => { requests++; return { code: "123456", remaining: 30 }; };
  await f.callback("1", "my_service:5");
  assert.equal(requests, 0);
  assert.ok(f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "totp_service:5"));
  await f.callback("1", "totp_service:5");
  assert.equal(requests, 1);
  const code = f.sent.find((item) => item.text.includes("123456"));
  assert.equal(code.extra.protect_content, true);
  assert.equal(code.extra.skipConversationLog, true);
  assert.ok(f.queued[0][2] > 0 && f.queued[0][2] <= 30000);
});

test("2FA is not sent when access is revoked during the request", async () => {
  const f = fixture();
  f.identity.totp = async () => { f.allowed.delete("1"); return { code: "123456", remaining: 30 }; };
  await f.callback("1", "totp_service:5");
  assert.equal(f.sent.some((item) => item.text.includes("123456")), false);
  assert.match(f.sent.at(-1).text, /отозван/);
});

test("real OpsVault client keeps its secret method callable and authenticates requests", async () => {
  const client = new OpsvaultIdentity({ baseUrl: "https://example.test", secret: "integration-token" });
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), authorization: options.headers.Authorization, payload: JSON.parse(options.body) });
    return { ok: true, async json() { return { credentials: { login: "name", password: "value" } }; } };
  };
  try {
    assert.equal(client.configured, true);
    assert.deepEqual(await client.secret({ telegramId: "123", username: "buyer" }, "service", 5), { credentials: { login: "name", password: "value" } });
    assert.deepEqual(calls, [{ url: "https://example.test/api/v1/opsbot/secret/", authorization: "Bearer integration-token", payload: { telegram_id: 123, telegram_username: "buyer", kind: "service", target_id: 5 } }]);
  } finally { globalThis.fetch = originalFetch; }
});

test("requesting service credentials also returns 2FA and a button to request it again", async () => {
  const f = fixture();
  const resources = f.identity.resources;
  f.identity.resources = async (user) => {
    const result = await resources(user);
    for (const service of result.services) service.has_totp = true;
    return result;
  };
  let requests = 0;
  f.identity.totp = async () => { requests++; return { code: "123456", remaining: 30 }; };
  await f.callback("1", "secret:service:5");
  const credentials = f.sent.find((item) => item.text.includes("private-value"));
  assert.ok(credentials.extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "totp_service:5"));
  const code = f.sent.find((item) => item.text.includes("123456"));
  assert.equal(code.extra.protect_content, true);
  assert.equal(code.extra.skipConversationLog, true);
  assert.equal(f.queued.length, 2);
  const repeat = code.extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data)?.callback_data;
  assert.equal(repeat, "totp_service:5");
  await f.callback("1", repeat);
  assert.equal(requests, 2);
  assert.equal(f.sent.filter((item) => item.text.includes("123456")).length, 2);
});

test("credentials without configured 2FA do not trigger a code request", async () => {
  const f = fixture();
  let requests = 0;
  f.identity.totp = async () => { requests++; return { code: "123456", remaining: 30 }; };
  await f.callback("1", "secret:service:5");
  assert.equal(requests, 0);
  assert.ok(f.sent.some((item) => item.text.includes("private-value")));
});

test("old confirmation buttons do not issue secrets after the update", async () => {
  const f = fixture();
  await f.callback("1", "secret_confirm:0123456789abcdef");
  assert.match(f.sent.at(-1).text, /подтверждение устарело/);
  assert.equal(f.sent.some((item) => item.text.includes("private-value")), false);
});

test("account groups combine linked services and similar names, and recheck access", async () => {
  const f = fixture();
  f.identity.resources = async (user) => f.allowed.has(user.telegramId) ? { services: [
    { id: 1, name: "Chat GPT 1", type: "AI", group_name: "" },
    { id: 2, name: "Chat GPT 2", type: "AI", group_name: "" },
    { id: 3, name: "CAPI Workspace · admin", type: "Другое", group_name: "CAPI Workspace" },
    { id: 4, name: "CAPI Workspace · member", type: "Другое", group_name: "CAPI Workspace" },
    { id: 5, name: "Creative Studio · user", type: "Другое", group_name: "Creative Studio" },
  ], servers: [] } : { services: [], servers: [] };
  await f.callback("1", "my_accounts");
  const buttons = f.sent.at(-1).extra.reply_markup.inline_keyboard.flat();
  const chat = buttons.find((button) => button.text === "Chat GPT (2)");
  const capi = buttons.find((button) => button.text === "CAPI Workspace (2)");
  assert.ok(chat && capi);
  assert.ok(buttons.some((button) => button.text === "Creative Studio (1)"));
  await f.callback("1", capi.callback_data);
  const accountButtons = f.sent.at(-1).extra.reply_markup.inline_keyboard.flat();
  assert.ok(accountButtons.some((button) => button.callback_data === "my_service:3"));
  assert.ok(accountButtons.some((button) => button.callback_data === "my_service:4"));
  assert.ok(!accountButtons.some((button) => button.callback_data === "my_service:1"));
  f.allowed.delete("1");
  await f.callback("1", capi.callback_data);
  assert.match(f.sent.at(-1).text, /Группа недоступна/);
});

test("credentials are copyable, escaped and kept for three minutes; 2FA has a copy button", async () => {
  const f = fixture();
  const resources = f.identity.resources;
  f.identity.resources = async (user) => {
    const result = await resources(user);
    for (const service of result.services) service.has_totp = true;
    return result;
  };
  f.identity.secret = async () => ({ credentials: { login: "buyer@example.test", password: "a<&>b" } });
  f.identity.totp = async () => ({ code: "123456", remaining: 30 });
  await f.callback("1", "secret:service:5");
  const message = f.sent.find((item) => item.text.includes("Пароль:"));
  assert.match(message.text, /Логин: <code>buyer@example.test<\/code>/);
  assert.match(message.text, /Пароль: <code>a&lt;&amp;&gt;b<\/code>/);
  assert.match(message.text, /через три минуты/);
  const buttons = message.extra.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.find((button) => button.text === "Скопировать логин").copy_text.text, "buyer@example.test");
  assert.equal(buttons.find((button) => button.text === "Скопировать пароль").copy_text.text, "a<&>b");
  const code = f.sent.find((item) => item.text.includes("123456"));
  assert.equal(code.extra.reply_markup.inline_keyboard.flat().find((button) => button.text === "Скопировать 2FA").copy_text.text, "123456");
  assert.equal(code.extra.protect_content, true);
  assert.ok(f.queued[1][2] <= 30000);
});

test("secret deletion defaults to three minutes while explicit 2FA expiry stays shorter", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opsbot-delete-time-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const q = new SecretMessages(path.join(dir, "deletions.json"), {});
  await q.load();
  const before = Date.now();
  await q.add("1", 33);
  await q.add("1", 34, 5000);
  assert.ok(q.entries[0].deleteAfter - before >= 180000);
  assert.ok(q.entries[0].deleteAfter - before < 181000);
  assert.ok(q.entries[1].deleteAfter - before < 6000);
});
