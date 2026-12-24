import fs from "node:fs/promises";
import path from "node:path";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_EVENTS = 2000;
const HIDDEN = "[содержимое скрыто: возможные секретные данные]";

// Unknown free-form text is deliberately hidden: it can contain a password in any format.
export function safeConversationText(text, { kind, pending } = {}) {
  const value = String(text ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  if (kind === "incoming") {
    if (/^\/(?:start|menu|help|id)(?:@\w+)?$/i.test(value)) return value;
    if (pending === "set_datalix_email" && (value === "-" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) return value.slice(0, 254);
    if ((pending === "set_balance" || pending === "set_expiry") && /^\d{1,5}(?:[.,]\d{1,2})?$/.test(value)) return value;
    return HIDDEN;
  }
  if (/парол|password|секрет|secret|api[\s_-]?key|токен|token|код|ошибка:/iu.test(value) || /\b\d{6,}\b/.test(value) || /[A-Za-z0-9_\-/+=]{24,}/.test(value)) return HIDDEN;
  return value.slice(0, 1000);
}

export class ConversationLog {
  constructor(filePath) {
    this.filePath = filePath;
    this.events = [];
    this.queue = Promise.resolve();
  }

  async load() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      this.events = Array.isArray(parsed.events) ? parsed.events : [];
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await this.prune();
  }

  async append(chatId, kind, text, options = {}) {
    const event = { chatId: String(chatId), kind, text: safeConversationText(text, { kind, pending: options.pending }), at: new Date().toISOString() };
    if (options.failed) event.failed = true;
    this.events.push(event);
    return this.prune();
  }

  list(chatId) {
    const cutoff = Date.now() - RETENTION_MS;
    return this.events.filter((event) => event.chatId === String(chatId) && Date.parse(event.at) >= cutoff).reverse();
  }

  async prune() {
    const cutoff = Date.now() - RETENTION_MS;
    const counts = new Map();
    this.events = this.events.filter((event) => Date.parse(event.at) >= cutoff).reverse().filter((event) => {
      const count = counts.get(event.chatId) ?? 0;
      counts.set(event.chatId, count + 1);
      return count < MAX_EVENTS;
    }).reverse();
    this.queue = this.queue.catch(() => {}).then(async () => {
      const tmp = `${this.filePath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ events: this.events }), { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, this.filePath);
    });
    return this.queue;
  }
}
