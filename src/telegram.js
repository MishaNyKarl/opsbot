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

  async sendContent(chatId, content, extra = {}) {
    if (content.type === "text") return this.sendMessage(chatId, escapeHtml(content.text), { ...extra, skipConversationLog: true });
    const method = { photo: "sendPhoto", document: "sendDocument", voice: "sendVoice" }[content.type];
    if (!method) throw new Error("Неподдерживаемый тип сообщения");
    if (content.uploadBytes) {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      if (content.text) form.append("caption", content.text);
      if (extra.reply_markup) form.append("reply_markup", JSON.stringify(extra.reply_markup));
      let mime = "application/octet-stream";
      if (content.type === "photo") {
        const bytes = content.uploadBytes;
        mime = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
          : bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP" ? "image/webp" : "image/jpeg";
      }
      form.append(content.type, new Blob([content.uploadBytes], { type: mime }), content.name || "attachment");
      const response = await fetch(`${this.baseUrl}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(60000) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error("Не удалось отправить вложение в Telegram");
      return data.result;
    }
    return this.call(method, { chat_id: chatId, [content.type]: content.fileId,
      ...(content.text ? { caption: content.text } : {}), ...extra });
  }

  async downloadFile(fileId) {
    const file = await this.call("getFile", { file_id: fileId });
    if (!file.file_path || (file.file_size && file.file_size > 20 * 1024 * 1024)) throw new Error("Файл слишком большой или недоступен");
    const response = await fetch(`https://api.telegram.org/file/bot${this.token}/${file.file_path}`);
    if (!response.ok) throw new Error("Не удалось сохранить файл Telegram");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 20 * 1024 * 1024) throw new Error("Файл больше 20 МБ");
    return bytes;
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
