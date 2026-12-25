import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "../src/bot.js";

function fixture() {
  const events = [];
  const user = { telegramId: "1", role: "admin", status: "active" };
  const storage = { getUser: () => user, async upsertUser() {} };
  const telegram = { async answerCallbackQuery() {}, async deleteMessage(chat, id) { events.push(["delete", chat, id]); } };
  const bot = new Bot({ storage, telegram, bootstrapAdminIds: new Set() });
  for (const name of ["showServers", "showPersonalServer", "showBuyerAccounts", "showAccountGroup", "showBroadcastGroups", "showConversationUsers", "showConversation", "showBuyers"]) {
    bot[name] = async () => { events.push(["send", name]); return { message_id: 200 }; };
  }
  const callback = (data, label = "→") => bot.handleCallback({ id: "q", data, from: { id: 1 }, message: { message_id: 100, chat: { id: 1, type: "private" }, reply_markup: { inline_keyboard: [[{ text: label, callback_data: data }]] } } });
  return { bot, events, callback };
}

test("pagination replaces the old message after the next page is sent", async () => {
  for (const data of ["buyers:1", "archived_users:1", "my_servers:1", "my_server:3:1", "my_accounts:1", "my_group:abcdef0123456789:1", "broadcast_groups:1", "conversation_users:1", "conversation:2:1"]) {
    const f = fixture();
    await f.callback(data);
    assert.deepEqual(f.events.map((event) => event[0]), ["send", "delete"], data);
    assert.deepEqual(f.events[1], ["delete", "1", 100]);
  }
});

test("non-page navigation and failed page rendering leave the old message", async () => {
  const f = fixture();
  await f.callback("my_group:abcdef0123456789:0", "CAPI Workspace (2)");
  assert.deepEqual(f.events.map((event) => event[0]), ["send"]);
  f.events.length = 0;
  f.bot.showBuyers = async () => { throw new Error("offline"); };
  f.bot.sendText = async () => { f.events.push(["error"]); return { message_id: 201 }; };
  await f.callback("buyers:1");
  assert.deepEqual(f.events.map((event) => event[0]), ["error"]);
});
