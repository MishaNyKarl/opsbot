import { createHash } from "node:crypto";

// Idempotent backfill and a single-claim queue: interrupted sends are never retried automatically.
export class BroadcastBridge {
  constructor({ broadcasts, storage, identity, bot }) {
    this.broadcasts = broadcasts;
    this.storage = storage;
    this.identity = identity;
    this.bot = bot;
    this.hashes = new Map();
    this.running = false;
  }

  async syncEvent(key, payload) {
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    if (this.hashes.get(key) === hash) return;
    await this.identity.call("broadcasts/sync", payload);
    this.hashes.set(key, hash);
  }

  async run() {
    if (this.running || !this.identity?.configured) return;
    this.running = true;
    try {
      const users = this.storage.listUsers().map((user) => ({
        telegramId: String(user.telegramId), name: user.name || "", username: user.username || "",
        status: user.status || "", tags: Array.isArray(user.tags) ? user.tags.filter((tag) => typeof tag === "string" && tag.length <= 64).slice(0, 30) : [],
      }));
      // Heartbeat is sent even if the directory has not changed.
      await this.identity.call("broadcasts/sync", { kind: "directory", users });
      await this.claim();
      let failed = 0;
      for (const record of this.broadcasts.data.broadcasts) {
        const author = this.storage.getUser(record.authorId);
        const item = { ...record, authorName: author?.username || author?.name || "" };
        try { await this.syncEvent(`broadcast:${record.id}`, { kind: "broadcast", item }); }
        catch { failed++; continue; }
        for (const reply of this.broadcasts.data.replies.filter((entry) => entry.broadcastId === record.id)) {
          const sender = this.storage.getUser(reply.senderId);
          try { await this.syncEvent(`reply:${reply.id}`, { kind: "reply", item: { ...reply, senderName: sender?.username || sender?.name || "" } }); }
          catch { failed++; /* Retry this item on the next heartbeat. */ }
        }
      }
      if (failed) console.error(`Не удалось синхронизировать записей рассылок: ${failed}; повторим позже.`);
    } catch { console.error("Синхронизация рассылок с OpsVault временно недоступна."); }
    finally { this.running = false; }
  }

  async claim() {
    if (this.bot.broadcastsInProgress?.size) return;
    const response = await this.identity.call("broadcasts/claim", {});
    const job = response?.item;
    if (!job) return;
    const authorId = String(job.authorId);
    // Persist the claim before delivery. A restart marks this record interrupted.
    let record = this.broadcasts.get(job.id);
    if (record) return;
    record = await this.broadcasts.create({ id: job.id, tag: job.tag, content: job.content, attachments: [], fromPortal: true }, authorId);
    this.bot.broadcastsInProgress?.add(authorId);
    let stage = "author";
    try {
      const author = this.storage.getUser(authorId);
      if (!author || author.status !== "active") throw new Error("inactive author");
      stage = "uploads";
      for (const upload of job.uploads || []) {
        const bytes = await this.identity.broadcastFile(upload.id);
        record.attachments.push(await this.broadcasts.savePortalFile({ type: upload.kind, name: upload.name, text: "", portalUploadId: upload.id }, bytes));
        await this.broadcasts.save();
      }
      stage = "audience";
      const recipients = this.bot.broadcastRecipients(job.tag).map((user) => user.telegramId).sort();
      if (!recipients.length) throw new Error("empty audience");
      stage = "delivery";
      const draft = { id: record.id, tag: record.tag, content: record.content, attachments: record.attachments, recipients, fromPortal: true };
      await this.bot.deliverBroadcast(authorId, draft);
    } catch {
      record.status = "failed";
      record.counts = { reason: { author: "Автор недоступен в боте.", uploads: "Не удалось получить вложение из OpsVault.", audience: "В выбранной группе нет активных получателей.", delivery: "Отправка прервана; проверьте бота перед повтором." }[stage] };
      await this.broadcasts.save();
    } finally { this.bot.broadcastsInProgress?.delete(authorId); }
  }
}
