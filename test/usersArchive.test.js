import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "../src/bot.js";
import { OpsvaultIdentity } from "../src/opsvaultIdentity.js";

function fixture() {
  const users = [
    { telegramId: "1", name: "Admin", role: "admin", status: "active", opsvaultLinked: true },
    { telegramId: "2", name: "Employee", role: "buyer", status: "active", opsvaultLinked: true, username: "employee" },
    { telegramId: "3", name: "Other", role: "buyer", status: "pending" },
  ];
  const sent = [];
  const storage = {
    listUsers: () => users,
    getUser: (id) => users.find((user) => user.telegramId === String(id)),
    async upsertUser(update) { Object.assign(this.getUser(update.telegramId), update); },
    async setUserRole(id, role) { Object.assign(this.getUser(id), { role, status: "active" }); },
    listAccounts: () => [],
  };
  const telegram = { async answerCallbackQuery() {}, async sendMessage(id, text, extra) { sent.push({ id: String(id), text, extra }); } };
  const identity = { configured: true, async status() { return { linked: true, username: "ops-user" }; }, async inspect(list) { return { users: list.map((u) => ({ telegram_id: Number(u.telegramId), status: u.telegramId === "2" ? "linked" : "unlinked", username: u.telegramId === "2" ? "ops-user" : "" })) }; } };
  const bot = new Bot({ storage, telegram, identity, bootstrapAdminIds: new Set(["1"]) });
  const callback = (id, data) => bot.handleCallback({ id: "q", data, from: { id: Number(id), username: id === "2" ? "employee" : "admin" }, message: { chat: { id: Number(id), type: "private" } } });
  const message = (id, text) => bot.handleMessage({ text, from: { id: Number(id), username: id === "2" ? "employee" : "admin" }, chat: { id: Number(id), type: "private" } });
  return { bot, users, sent, identity, callback, message };
}

test("live OpsVault status appears in list and card; failed lookup is unknown", async () => {
  const f = fixture();
  await f.callback("1", "buyers");
  const list = f.sent.at(-1);
  assert.doesNotMatch(list.text, /статус неизвестен/);
  assert.match(list.extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data === "buyer:1").text, /админ бота/);
  assert.doesNotMatch(list.extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data === "buyer:2").text, /админ бота/);
  assert.match(list.extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data === "buyer:2").text, /✅/);
  assert.match(list.extra.reply_markup.inline_keyboard.flat().find((button) => button.callback_data === "buyer:3").text, /ожидает подтверждения/);
  await f.callback("1", "buyer:2");
  assert.match(f.sent.at(-1).text, /OpsVault: подключён \(ops-user\)/);
  assert.match(f.sent.at(-1).text, /Роль в боте: пользователь/);
  await f.callback("1", "buyer:1");
  assert.match(f.sent.at(-1).text, /Роль в боте: администратор/);
  f.identity.inspect = async () => { throw new Error("offline"); };
  await f.callback("1", "buyer:2");
  assert.match(f.sent.at(-1).text, /OpsVault: неизвестно/);
});

test("archive hides user, blocks old callbacks, and start requires admin reapproval", async () => {
  const f = fixture();
  await f.callback("2", "archive_confirm:3");
  assert.equal(f.users[2].status, "pending");
  await f.callback("1", "archive_user:2");
  assert.equal(f.users[1].status, "active");
  await f.callback("1", "archive_confirm:2");
  assert.equal(f.users[1].status, "archived");
  await f.callback("1", "buyers");
  assert.ok(!f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "buyer:2"));
  await f.callback("1", "archived_users");
  assert.ok(f.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "buyer:2"));
  await f.callback("1", "approve:2");
  assert.equal(f.users[1].status, "archived");
  await f.callback("2", "servers");
  assert.match(f.sent.at(-1).text, /отправьте \/start/i);
  await f.message("2", "hello");
  assert.equal(f.users[1].status, "archived");
  await f.message("2", "/start");
  assert.equal(f.users[1].status, "pending");
  assert.ok(f.sent.some((item) => item.id === "1" && /Новая заявка/.test(item.text)));
  await f.callback("1", "approve:2");
  assert.equal(f.users[1].status, "active");
});

test("archive protects bootstrap administrators and keeps user archived when OpsVault is unavailable", async () => {
  const f = fixture();
  f.users.push({ telegramId: "4", name: "Second admin", role: "admin", status: "active" });
  await f.callback("4", "archive_confirm:1");
  assert.equal(f.users[0].status, "active");
  await f.callback("1", "archive_confirm:2");
  f.identity.status = async () => { throw new Error("offline"); };
  await f.message("2", "/start");
  assert.equal(f.users[1].status, "archived");
  assert.match(f.sent.at(-1).text, /попробуйте отправить \/start позже/i);
});

test("read-only batch API sends only Telegram IDs", async () => {
  const identity = new OpsvaultIdentity({ baseUrl: "https://example.test", secret: "test" });
  let request;
  identity.call = async (path, payload) => { request = { path, payload }; return { users: [] }; };
  await identity.inspect([{ telegramId: "2", username: "stale" }]);
  assert.deepEqual(request, { path: "link/inspect", payload: { telegram_ids: [2] } });
});
