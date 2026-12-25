import fs from "node:fs/promises";
import path from "node:path";

// Only Telegram message identifiers and deadlines are persisted; never message text.
export class SecretMessages {
  constructor(filePath, telegram) {
    this.filePath = filePath;
    this.telegram = telegram;
    this.entries = [];
    this.queue = Promise.resolve();
    this.running = false;
  }

  async load() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (!Array.isArray(parsed.entries) || parsed.entries.some((entry) => !entry || !/^\d+$/.test(String(entry.chatId)) || !Number.isSafeInteger(entry.messageId) || entry.messageId <= 0 || !Number.isFinite(entry.deleteAfter))) throw new Error("Invalid deletion queue");
      this.entries = parsed.entries;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async save() {
    this.queue = this.queue.catch(() => {}).then(async () => {
      const tmp = `${this.filePath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ entries: this.entries }), { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, this.filePath);
    });
    return this.queue;
  }

  async add(chatId, messageId, delayMs = 180000) {
    if (!/^\d+$/.test(String(chatId)) || !Number.isSafeInteger(messageId) || messageId <= 0) throw new Error("Invalid Telegram message identifier");
    if (!Number.isFinite(delayMs) || delayMs < 1 || delayMs > 180000) throw new Error("Invalid deletion delay");
    this.entries.push({ chatId: String(chatId), messageId, deleteAfter: Date.now() + delayMs, createdAt: Date.now(), warned: false });
    await this.save();
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (const entry of [...this.entries]) {
        if (entry.deleteAfter > Date.now()) continue;
        let deleted = false;
        try { await this.telegram.deleteMessage(entry.chatId, entry.messageId); deleted = true; }
        catch (error) {
          if (/message to delete not found/i.test(error.message)) deleted = true;
          else {
            if (!entry.warned) {
              try {
                await this.telegram.sendMessage(entry.chatId, "Не удалось удалить сообщение с секретами. Удалите его вручную в Telegram.", { skipConversationLog: true });
                entry.warned = true;
              } catch {}
            }
            if (Date.now() - (entry.createdAt ?? entry.deleteAfter - 60000) >= 48 * 60 * 60 * 1000) {
              console.error("Не удалось удалить секретное сообщение до истечения срока Telegram.");
              deleted = true;
            } else entry.deleteAfter = Date.now() + 60000;
          }
        }
        if (deleted) this.entries = this.entries.filter((item) => item !== entry);
      }
      await this.save();
    } finally { this.running = false; }
  }
}
