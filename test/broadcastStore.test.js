import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BroadcastStore } from "../src/broadcastStore.js";

test("broadcasts and attachments survive restart with private permissions", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opsbot-broadcast-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const telegram = { async downloadFile() { return Buffer.from("attachment"); } };
  const store = new BroadcastStore(dir, telegram);
  await store.load();
  await store.create({ id: "abcdef0123456789", tag: "buyers", content: { type: "text", text: "Запросы" }, attachments: [{ type: "photo", fileId: "image" }, { type: "document", fileId: "file" }] }, "1");
  await store.addRecipient("abcdef0123456789", "2");
  const reply = await store.addReply("abcdef0123456789", "2", { type: "document", fileId: "telegram-id", text: "отчёт" });
  await store.markReply(reply, "delivered");
  const reopened = new BroadcastStore(dir, telegram);
  await reopened.load();
  assert.deepEqual(reopened.get("abcdef0123456789").recipients, ["2"]);
  assert.equal(reopened.data.replies[0].delivery, "delivered");
  assert.equal(reopened.get("abcdef0123456789").attachments.length, 2);
  for (const attachment of reopened.get("abcdef0123456789").attachments) assert.equal(await fs.readFile(path.join(reopened.directory, attachment.localFile), "utf8"), "attachment");
  assert.equal(await fs.readFile(path.join(reopened.directory, reply.content.localFile), "utf8"), "attachment");
  assert.equal((await fs.stat(reopened.filePath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(reopened.directory)).mode & 0o777, 0o700);
});

test("expired forwarded drafts are removed on restart while active drafts survive", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opsbot-forward-expiry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new BroadcastStore(dir, {});
  await store.load();
  await store.saveForwardDraft("1", { stage: "title", content: { type: "text", text: "private draft" } });
  await store.saveForwardDraft("2", { stage: "audience", title: "News", content: { type: "text", text: "active" } });
  store.data.forwardDrafts["1"].expiresAt = Date.now() - 1;
  await store.save();
  const restored = new BroadcastStore(dir, {});
  await restored.load();
  assert.equal(restored.getForwardDraft("1"), null);
  assert.equal(restored.getForwardDraft("2").title, "News");
  assert.doesNotMatch(await fs.readFile(restored.filePath, "utf8"), /private draft/);
});
