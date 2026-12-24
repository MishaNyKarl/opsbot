import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "../src/bot.js";

function fixture(existing = null) {
  const users = new Map(existing ? [[existing.telegramId, existing]] : []), sent = [], notifications = [];
  const storage = {
    getUser: (id) => users.get(String(id)), listUsers: () => [...users.values()],
    async upsertUser(data) { const id = String(data.telegramId), current = users.get(id) || { telegramId: id }; Object.assign(current, data, { telegramId: id }); users.set(id, current); return current; },
    async setUserRole(id, role) { const user = users.get(String(id)); user.role = role; user.status = "active"; },
  };
  const identity = { configured: true, status: async () => ({ linked: false }), start: async () => ({ linked: false, code: "123456789012" }), register: async (u) => { notifications.push(u.opsvaultDraft); return { created: true, delivered: true, username: u.opsvaultDraft.username }; } };
  const telegram = { async sendMessage(id, text, extra) { sent.push({ id, text, extra }); }, async answerCallbackQuery() {} };
  const bot = new Bot({ storage, telegram, identity, bootstrapAdminIds: new Set(), monitor: {}, serverMonitor: {} });
  return { bot, users, sent, notifications, identity };
}
const msg = (text, id = 42, type = "private") => ({ text, from: { id, username: "tester" }, chat: { id, type } });
const callback = (data, id = 42) => ({ id: "q", data, from: { id, username: "tester" }, message: { chat: { id, type: "private" } } });

test("existing user is prompted, and linking never sends a password", async () => {
  const f = fixture({ telegramId: "42", status: "active", role: "buyer" });
  await f.bot.handleMessage(msg("/start"));
  assert.match(f.sent.at(-1).text, /уже есть аккаунт OpsVault/);
  await f.bot.handleCallback(callback("ops_link"));
  assert.match(f.sent.at(-1).text, /123456789012/);
  assert.doesNotMatch(f.sent.at(-1).text, /Пароль/);
  assert.equal(f.users.get("42").opsvaultLinked, false);
});

test("new employee submits draft; only administrator approval creates account", async () => {
  const f = fixture({ telegramId: "1", status: "active", role: "admin" });
  await f.bot.handleMessage(msg("/start"));
  await f.bot.handleCallback(callback("ops_signup"));
  await f.bot.handleMessage(msg("newuser"));
  await f.bot.handleMessage(msg("worker@example.com"));
  await f.bot.handleMessage(msg("Аналитик"));
  assert.equal(f.notifications.length, 0);
  assert.equal(f.users.get("42").status, "pending");
  assert.equal(f.users.get("42").opsvaultDraft.username, "newuser");
  assert.ok(f.sent.some((item) => item.id === "1" && item.text.includes("worker@example.com")));
  await f.bot.handleCallback(callback("approve:42", 1));
  assert.equal(f.notifications.length, 1);
  assert.equal(f.users.get("42").status, "active");
  assert.equal(f.users.get("42").opsvaultDraft, null);
});

test("group chat does not start onboarding or register a user", async () => {
  const f = fixture();
  await f.bot.handleMessage(msg("/start", 42, "group"));
  assert.equal(f.users.size, 0);
  assert.equal(f.sent.length, 0);
});

test("administrator sees registration error when OpsVault rejects an application", async () => {
  const f = fixture({ telegramId: "1", status: "active", role: "admin" });
  f.users.set("42", { telegramId: "42", status: "pending", role: "buyer", username: "employee", opsvaultDraft: { username: "worker", email: "employee@example.com", description: "Аналитик" } });
  f.identity.register = async () => { throw new Error("Эта почта уже зарегистрирована в OpsVault."); };
  await f.bot.handleCallback(callback("approve:42", 1));
  assert.match(f.sent.at(-1).text, /почта уже зарегистрирована/);
  assert.equal(f.users.get("42").status, "pending");
  assert.ok(f.users.get("42").opsvaultDraft);
});
