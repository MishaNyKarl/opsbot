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
    async sendContent(id, content, extra) { return this.sendMessage(id, content.text, extra); },
    async sendMessage(id, text, extra) {
      sent.push({ id: String(id), text, extra });
      if (String(id) === "3" && text === "Объявление") throw new Error("blocked");
    },
  };
  const broadcasts = {
    records: [], replies: [],
    get(id) { return this.records.find((item) => item.id === id); },
    async create(draft, authorId) { this.records.push({ ...draft, authorId, recipients: [] }); },
    async addRecipient(id, recipient) { this.get(id).recipients.push(recipient); },
    async removeRecipient(id, recipient) { const item = this.get(id); item.recipients = item.recipients.filter((value) => value !== recipient); },
    async addReply(broadcastId, senderId, content) { const reply = { broadcastId, senderId, content }; this.replies.push(reply); return reply; },
    async markReply(reply, delivery) { reply.delivery = delivery; },
  };
  const bot = new Bot({ storage, telegram, broadcasts, bootstrapAdminIds: new Set() });
  const callback = (userId, data) => bot.handleCallback({ id: "q", data, from: { id: Number(userId) }, message: { chat: { id: Number(userId), type: "private" } } });
  return { bot, users, sent, callback, broadcasts };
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

test("recipients can reply with text and media, and outsiders cannot", async () => {
  const { bot, sent, callback, broadcasts } = fixture();
  await bot.previewBroadcast("1", "команда", "Балансы");
  const draft = bot.broadcastDrafts.get("1");
  let done;
  const deliver = bot.deliverBroadcast.bind(bot);
  bot.deliverBroadcast = (...args) => { done = deliver(...args); return done; };
  await callback("1", `broadcast_send:${draft.id}`);
  await done;
  assert.ok(sent.find((item) => item.id === "2" && item.text === "Балансы").extra.reply_markup.inline_keyboard[0][0].callback_data.includes(draft.id));
  await callback("4", `broadcast_reply:${draft.id}`);
  assert.equal(bot.pendingInputs.has("4"), false);
  await callback("2", `broadcast_reply:${draft.id}`);
  await bot.handleMessage({ chat: { id: 2, type: "private" }, from: { id: 2 }, text: "brocard $420" });
  await bot.handleMessage({ chat: { id: 2, type: "private" }, from: { id: 2 }, document: { file_id: "file", file_size: 10, file_name: "report.txt" }, caption: "отчёт" });
  assert.equal(broadcasts.replies.length, 2);
  assert.equal(broadcasts.replies[0].delivery, "delivered");
  assert.equal(broadcasts.replies[1].content.type, "document");
  assert.ok(sent.some((item) => item.id === "1" && item.text === "brocard $420"));
  await callback("2", "broadcast_reply_done");
  assert.equal(bot.pendingInputs.has("2"), false);
});

test("forwarded message prompts for title and audience before preview and delivery", async () => {
  const { bot, sent, callback } = fixture();
  await bot.handleMessage({ chat: { id: 1, type: "private" }, from: { id: 1 }, forward_origin: { type: "hidden_user" }, text: "Праздничные дни" });
  assert.match(sent.at(-1).text, /Создать рассылку/);
  await callback("1", "forward_broadcast");
  await bot.handleMessage({ chat: { id: 1, type: "private" }, from: { id: 1 }, text: "Lemonad" });
  await callback("1", "broadcast_all");
  const draft = bot.broadcastDrafts.get("1");
  assert.equal(draft.content.text, "Lemonad\n\nПраздничные дни");
  assert.match(sent.at(-1).text, /Предпросмотр/);
  assert.equal(sent.filter((item) => item.id === "2" && item.text === draft.content.text).length, 0);
});

test("failed answer delivery is recorded and reported to sender", async () => {
  const { bot, sent, callback, broadcasts } = fixture();
  await bot.previewBroadcast("1", "команда", "Запрос");
  const draft = bot.broadcastDrafts.get("1");
  let done;
  const deliver = bot.deliverBroadcast.bind(bot);
  bot.deliverBroadcast = (...args) => { done = deliver(...args); return done; };
  await callback("1", `broadcast_send:${draft.id}`);
  await done;
  await callback("2", `broadcast_reply:${draft.id}`);
  bot.telegram.sendContent = async () => { throw new Error("offline"); };
  await bot.handleMessage({ chat: { id: 2, type: "private" }, from: { id: 2 }, voice: { file_id: "voice", file_size: 100 } });
  assert.equal(broadcasts.replies[0].content.type, "voice");
  assert.equal(broadcasts.replies[0].delivery, "failed");
  assert.match(sent.at(-1).text, /сохранён, но отправить автору не удалось/);
});
