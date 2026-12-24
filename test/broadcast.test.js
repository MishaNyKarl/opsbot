import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "../src/bot.js";

function fixture() {
  const users = [
    { telegramId: "1", name: "Admin", role: "admin", status: "active" },
    { telegramId: "2", name: "Alice", role: "buyer", status: "active", tags: ["команда"] },
    { telegramId: "3", name: "Bob", role: "buyer", status: "active", tags: ["команда"] },
    { telegramId: "4", name: "Pending", role: "buyer", status: "pending", tags: ["команда"] },
  ];
  const sent = [];
  const storage = {
    listUsers: () => users,
    getUser: (id) => users.find((user) => user.telegramId === String(id)),
    async upsertUser(update) { Object.assign(this.getUser(update.telegramId), update); },
    listAccounts: () => [],
  };
  const telegram = {
    async answerCallbackQuery() {},
    async sendMessage(id, text, extra) {
      sent.push({ id: String(id), text, extra });
      if (String(id) === "3" && text === "Объявление") throw new Error("blocked");
    },
  };
  const bot = new Bot({ storage, telegram, bootstrapAdminIds: new Set() });
  const callback = (userId, data) => bot.handleCallback({ id: "q", data, from: { id: Number(userId) }, message: { chat: { id: Number(userId), type: "private" } } });
  return { bot, users, sent, callback };
}

test("user cards manage tags and only admins can edit them", async () => {
  const { bot, users, sent, callback } = fixture();
  await callback("2", "tag_user:3");
  assert.match(sent.at(-1).text, /только администратору/);
  assert.equal(bot.pendingInputs.has("2"), false);
  await callback("1", "buyers");
  assert.ok(sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "buyer:4"));
  await callback("1", "buyer:2");
  assert.ok(sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === "tag_user:2"));
  await callback("1", "tag_user:2");
  await bot.handlePendingInput({ from: { id: 1 }, chat: { id: 1 } }, bot.pendingInputs.get("1"), "Dev, Команда, dev");
  assert.deepEqual(users[1].tags, ["dev", "команда"]);
  await callback("1", "tag_user:2");
  users[0].status = "pending";
  await bot.handlePendingInput({ from: { id: 1 }, chat: { id: 1 } }, bot.pendingInputs.get("1"), "другое");
  assert.deepEqual(users[1].tags, ["dev", "команда"]);
});

test("group broadcast requires preview and confirmation, excludes inactive users and reports failures", async () => {
  const { bot, sent, callback } = fixture();
  await bot.previewBroadcast("1", "команда", "Объявление");
  assert.equal(sent.filter((item) => item.text === "Объявление").length, 0);
  const draft = bot.broadcastDrafts.get("1");
  assert.deepEqual(draft.recipients, ["2", "3"]);
  let done;
  const originalDeliver = bot.deliverBroadcast.bind(bot);
  bot.deliverBroadcast = (...args) => { done = originalDeliver(...args); return done; };
  await callback("1", `broadcast_send:${draft.id}`);
  await done;
  assert.deepEqual(sent.filter((item) => item.text === "Объявление").map((item) => item.id), ["2", "3"]);
  assert.ok(sent.some((item) => /Доставлено Telegram: 1/.test(item.text) && /Не удалось доставить: 1/.test(item.text)));
  await callback("1", `broadcast_send:${draft.id}`);
  assert.equal(sent.filter((item) => item.text === "Объявление").length, 2);
});

test("broadcast rejects a changed audience and an unapproved sender", async () => {
  const { bot, users, sent, callback } = fixture();
  await bot.previewBroadcast("1", null, "Всем привет");
  const id = bot.broadcastDrafts.get("1").id;
  users[1].status = "pending";
  await callback("1", `broadcast_send:${id}`);
  assert.match(sent.at(-1).text, /Состав аудитории изменился/);
  assert.equal(sent.filter((item) => item.text === "Всем привет").length, 0);
  await callback("3", "broadcast_all");
  assert.match(sent.at(-1).text, /только администратору/);
  assert.equal(bot.pendingInputs.has("3"), false);
});
