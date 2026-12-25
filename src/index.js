import { BroadcastBridge } from "./broadcastBridge.js";
import { BroadcastStore } from "./broadcastStore.js";
import { Bot } from "./bot.js";
import path from "node:path";
import { ConversationLog } from "./conversationLog.js";
import { getConfig } from "./config.js";
import { Monitor } from "./monitor.js";
import { ServerMonitor, SERVER_PING_INTERVAL_MS } from "./serverMonitor.js";
import { OpsvaultIdentity } from "./opsvaultIdentity.js";
import { OpsvaultServerSync, SERVER_SYNC_INTERVAL_MS } from "./opsvaultServers.js";
import { Storage } from "./storage.js";
import { TelegramClient } from "./telegram.js";
import { SecretMessages } from "./secretMessages.js";

const config = getConfig();
const storage = new Storage(config.dataFile);
await storage.load();

for (const telegramId of config.adminIds) {
  const existing = storage.getUser(telegramId);
  if (!existing) {
    await storage.upsertUser({ telegramId, role: "admin", status: "active" });
  } else if (existing.role !== "admin" || existing.status !== "active") {
    await storage.upsertUser({ telegramId, role: "admin", status: "active" });
  }
}

const conversations = new ConversationLog(path.join(path.dirname(config.dataFile), "conversations.json"));
await conversations.load();
setInterval(() => conversations.prune().catch(() => console.error("Не удалось очистить журнал диалогов")), 24 * 60 * 60 * 1000);
const telegram = new TelegramClient(config.telegramToken, { conversations, storage });
const broadcasts = new BroadcastStore(path.dirname(config.dataFile), telegram);
await broadcasts.load();
setInterval(() => broadcasts.pruneForwardDrafts().catch(() => console.error("Не удалось очистить черновики рассылок")), 60 * 60 * 1000);
const identity = new OpsvaultIdentity({ baseUrl: config.opsvaultBaseUrl, secret: config.opsbotIntegrationSecret });
let secretMessages = new SecretMessages(path.join(path.dirname(config.dataFile), "secret-message-deletions.json"), telegram);
try {
  await secretMessages.load();
  await secretMessages.drain();
  setInterval(() => secretMessages?.drain().catch(() => console.error("Не удалось обработать удаление секретных сообщений")), 10000);
} catch {
  console.error("Выдача секретов отключена: очередь удаления недоступна.");
  secretMessages = null;
}
const monitor = new Monitor({ storage, telegram });
const serverMonitor = new ServerMonitor({ storage, telegram, identity });
const bot = new Bot({
  storage,
  telegram,
  conversations,
  broadcasts,
  monitor,
  serverMonitor,
  identity,
  secretMessages,
  bootstrapAdminIds: config.adminIds,
});

const broadcastBridge = new BroadcastBridge({ broadcasts, storage, identity, bot });
broadcastBridge.run();
setInterval(() => broadcastBridge.run(), 15000);

setInterval(() => {
  monitor.checkAll().catch((error) => console.error("Scheduled monitor error:", error));
}, config.checkIntervalMs);

monitor.checkAll().catch((error) => console.error("Initial monitor error:", error));

setInterval(() => {
  serverMonitor.checkAll().catch((error) => console.error("Scheduled server ping error:", error));
}, SERVER_PING_INTERVAL_MS);
setInterval(() => {
  serverMonitor.flushPendingAlerts().catch(() => console.error("Не удалось обработать отложенные серверные уведомления"));
}, 5 * 60 * 1000);

const serverSync = new OpsvaultServerSync({ storage, baseUrl: config.opsvaultBaseUrl, apiKey: config.opsvaultApiKey });
if (config.opsvaultApiKey) {
  const syncServers = () => serverSync.sync().catch((error) => console.error("OpsVault server sync error:", error.message));
  setInterval(syncServers, SERVER_SYNC_INTERVAL_MS);
  await syncServers();
} else {
  console.warn("OpsVault server sync disabled: OPSVAULT_API_KEY is not configured.");
}
serverMonitor.checkAll().catch((error) => console.error("Initial server ping error:", error));
serverMonitor.flushPendingAlerts().catch(() => console.error("Не удалось обработать отложенные серверные уведомления"));

console.log(`Opsbot запущен. Интервал проверки сервисов: ${Math.round(config.checkIntervalMs / 60000)} мин. Интервал ping: ${Math.round(SERVER_PING_INTERVAL_MS / 60000)} мин.`);
await bot.startPolling();
