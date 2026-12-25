import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Broadcast content is deliberately separate from the redacted conversation log.
export class BroadcastStore {
  constructor(directory, telegram) {
    this.directory = path.join(directory, "broadcasts");
    this.filePath = path.join(this.directory, "records.json");
    this.telegram = telegram;
    this.data = { broadcasts: [], replies: [] };
    this.queue = Promise.resolve();
  }

  async load() {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await fs.chmod(this.directory, 0o700);
    try { this.data = JSON.parse(await fs.readFile(this.filePath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  async save() {
    this.queue = this.queue.catch(() => {}).then(async () => {
      const tmp = `${this.filePath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, this.filePath);
    });
    return this.queue;
  }

  get(id) { return this.data.broadcasts.find((item) => item.id === id); }

  async create(draft, authorId) {
    const item = { id: draft.id, authorId: String(authorId), tag: draft.tag, content: draft.content,
      recipients: [], createdAt: new Date().toISOString() };
    if (item.content.fileId) item.content = await this.saveFile(item.content);
    item.attachments = [];
    for (const attachment of draft.attachments || []) item.attachments.push(await this.saveFile(attachment));
    this.data.broadcasts.push(item);
    await this.save();
    return item;
  }

  async addRecipient(id, recipient) {
    const item = this.get(id);
    if (!item.recipients.includes(recipient)) item.recipients.push(recipient);
    await this.save();
  }

  async removeRecipient(id, recipient) {
    const item = this.get(id);
    item.recipients = item.recipients.filter((userId) => userId !== recipient);
    await this.save();
  }

  async addReply(broadcastId, senderId, content) {
    const saved = content.fileId ? await this.saveFile(content) : content;
    const item = { id: randomUUID(), broadcastId, senderId: String(senderId), content: saved,
      createdAt: new Date().toISOString(), delivery: "pending" };
    this.data.replies.push(item);
    await this.save();
    return item;
  }

  async saveFile(content) {
    const filename = randomUUID();
    const data = await this.telegram.downloadFile(content.fileId);
    await fs.writeFile(path.join(this.directory, filename), data, { mode: 0o600, flag: "wx" });
    return { ...content, localFile: filename };
  }

  async markReply(item, delivery) { item.delivery = delivery; await this.save(); }
}
