export class TelegramClient {
  constructor(token, { conversations, storage } = {}) {
    this.conversations = conversations;
    this.storage = storage;
    this.token = token;
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  async call(method, payload = {}) {
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      throw new Error(data.description || `Telegram ${method} failed with HTTP ${response.status}`);
    }
    return data.result;
  }

  async sendMessage(chatId, text, extra = {}) {
    const { skipConversationLog, ...telegramExtra } = extra;
    try {
      const result = await this.call("sendMessage", {
        chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...telegramExtra,
      });
      if (!skipConversationLog && this.storage?.getUser(chatId)) await this.recordConversation(chatId, text);
      return result;
    } catch (error) {
      if (!skipConversationLog && this.storage?.getUser(chatId)) await this.recordConversation(chatId, text, true);
      throw error;
    }
  }

  async recordConversation(chatId, text, failed = false) {
    try { await this.conversations?.append(chatId, "outgoing", text, { failed }); }
    catch { console.error("Не удалось записать событие диалога"); }
  }

  async getUpdates(offset, timeout = 30) {
    return this.call("getUpdates", {
      offset,
      timeout,
      allowed_updates: ["message", "callback_query"],
    });
  }

  async answerCallbackQuery(callbackQueryId, text = "") {
    return this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: false,
    });
  }

  async deleteMessage(chatId, messageId) {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
