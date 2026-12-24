import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { escapeHtml } from "./telegram.js";

const execFileAsync = promisify(execFile);

export const SERVER_PING_INTERVAL_MS = 30 * 60 * 1000;
const OUTAGE_CONFIRMATION_CHECKS = 10;
const OUTAGE_CONFIRMATION_INTERVAL_MS = 60 * 1000;

export class ServerMonitor {
  constructor({ storage, telegram, identity }) {
    this.storage = storage;
    this.telegram = telegram;
    this.identity = identity;
    this.running = false;
    this.pendingFlushRunning = false;
  }

  async checkAll() {
    if (this.running) return [];
    this.running = true;

    const results = [];
    try {
      const servers = this.storage.listServers().filter((server) => server.enabled !== false);
      for (const server of servers) {
        results.push(await this.checkServer(server));
      }
    } finally {
      this.running = false;
    }

    return results;
  }

  async checkServer(server) {
    const result = await pingHost(server.host);
    const previousStatus = server.lastStatus;

    if (result.ok) {
      await this.storage.updateServer(server.id, {
        lastStatus: "up",
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        outageCandidateSince: null,
        confirmingOutage: false,
      });

      if (previousStatus === "down") {
        await this.notifyStatusChange(server, "up", null);
      }

      return {
        server,
        status: "up",
        error: null,
      };
    }

    await this.handleFailedPing(server, result.error);

    return {
      server,
      status: previousStatus === "down" ? "down" : "suspect",
      error: result.error,
    };
  }

  async handleFailedPing(server, error) {
    const current = this.storage.getServer(server.id);
    if (!current) return;

    await this.storage.updateServer(server.id, {
      lastCheckedAt: new Date().toISOString(),
      lastError: error,
    });

    if (current.lastStatus === "down") return;

    const candidateSince = current.outageCandidateSince ? new Date(current.outageCandidateSince).getTime() : 0;
    const staleConfirmation = candidateSince && Date.now() - candidateSince > 20 * 60 * 1000;
    if (current.confirmingOutage && !staleConfirmation) return;

    await this.storage.updateServer(server.id, {
      outageCandidateSince: new Date().toISOString(),
      confirmingOutage: true,
    });

    this.confirmOutage(server.id).catch((confirmError) => {
      console.error(`Failed to confirm outage for ${server.name}:`, confirmError.message);
    });
  }

  async confirmOutage(serverId) {
    for (let attempt = 1; attempt <= OUTAGE_CONFIRMATION_CHECKS; attempt += 1) {
      await wait(OUTAGE_CONFIRMATION_INTERVAL_MS);

      const server = this.storage.getServer(serverId);
      if (!server || server.deletedAt || server.enabled === false) return;

      const result = await pingHost(server.host);
      await this.storage.updateServer(server.id, {
        lastCheckedAt: new Date().toISOString(),
        lastError: result.ok ? null : result.error,
      });

      if (result.ok) {
        await this.storage.updateServer(server.id, {
          lastStatus: "up",
          outageCandidateSince: null,
          confirmingOutage: false,
        });
        return;
      }
    }

    const server = this.storage.getServer(serverId);
    if (!server || server.deletedAt || server.enabled === false) return;

    await this.storage.updateServer(server.id, {
      lastStatus: "down",
      outageCandidateSince: null,
      confirmingOutage: false,
    });
    await this.notifyStatusChange(server, "down", server.lastError);
  }

  async notifyStatusChange(server, status, error) {
    const message = formatServerAlert(server, status, error);

    const recipients = new Set();
    for (const user of this.storage.listUsers()) {
      if (user.role === "admin" && user.status === "active") recipients.add(user.telegramId);
    }
    for (const telegramId of server.subscribers ?? []) {
      const user = this.storage.getUser(telegramId);
      if (user?.status === "active") recipients.add(user.telegramId);
    }

    await Promise.all([...recipients].map(async (chatId) => {
      const user = this.storage.getUser(chatId);
      if (server.opsvaultId) {
        if (!user) return;
        if (!this.identity?.configured) { await this.storage.queueServerAlert(chatId, server.id, status); return; }
        try {
          const data = await this.identity.resources(user);
          if (!Array.isArray(data.servers)) throw new Error("Invalid OpsVault server list");
          if (!data.servers.some((item) => item.id === server.opsvaultId)) return;
        } catch (error) {
          if (error.status !== 403) await this.storage.queueServerAlert(chatId, server.id, status);
          return;
        }
      } else if (user?.role !== "admin") return;
      const currentUser = this.storage.getUser(chatId);
      const currentServer = this.storage.getServer(server.id);
      if (!currentUser || currentUser.status !== "active" || !currentServer || (currentUser.role !== "admin" && !(currentServer.subscribers ?? []).includes(chatId))) return;
      await this.safeSend(chatId, message);
    }));
  }

  async flushPendingAlerts() {
    if (this.pendingFlushRunning || !this.identity?.configured) return;
    this.pendingFlushRunning = true;
    try {
      const pending = this.storage.listPendingServerAlerts().map((item) => ({ ...item }));
      for (const item of pending) {
        const user = this.storage.getUser(item.telegramId);
        const server = this.storage.getServer(item.serverId);
        const discard = () => this.storage.removePendingServerAlert(item.telegramId, item.serverId, item.revision);
        if (!user || user.status !== "active" || !server || !server.opsvaultId || (user.role !== "admin" && !(server.subscribers ?? []).includes(item.telegramId))) { await discard(); continue; }
        let data;
        try { data = await this.identity.resources(user); }
        catch (error) { if (error.status === 403) await discard(); continue; }
        const currentUser = this.storage.getUser(item.telegramId);
        const currentServer = this.storage.getServer(item.serverId);
        if (!currentUser || currentUser.status !== "active" || !currentServer || !currentServer.opsvaultId || (currentUser.role !== "admin" && !(currentServer.subscribers ?? []).includes(item.telegramId))) { await discard(); continue; }
        if (!Array.isArray(data.servers)) continue;
        if (!data.servers.some((entry) => entry.id === currentServer.opsvaultId)) { await discard(); continue; }
        const current = this.storage.listPendingServerAlerts().find((entry) => entry.telegramId === item.telegramId && entry.serverId === item.serverId);
        if (!current || current.revision !== item.revision) continue;
        if ((currentServer.lastStatus === "up" || currentServer.lastStatus === "down") && currentServer.lastStatus !== item.status) { await discard(); continue; }
        if (await this.safeSend(item.telegramId, formatServerAlert(currentServer, item.status, currentServer.lastError))) await discard();
      }
    } finally { this.pendingFlushRunning = false; }
  }

  async safeSend(chatId, text) {
    try {
      await this.telegram.sendMessage(chatId, escapeHtml(text));
      return true;
    } catch (error) {
      console.error(`Failed to send server alert to ${chatId}:`, error.message);
      return false;
    }
  }
}

function formatServerAlert(server, status, error) {
  return status === "down"
    ? ["Alert: сервер недоступен", `Сервер: ${server.name}`, `Host: ${server.host}`, error ? `Ошибка: ${error}` : null].filter(Boolean).join("\n")
    : ["Сервер восстановился", `Сервер: ${server.name}`, `Host: ${server.host}`].join("\n");
}

async function pingHost(host) {
  const args = process.platform === "win32" ? ["-n", "1", "-w", "3000", host] : ["-c", "1", "-W", "3", host];

  try {
    await execFileAsync("ping", args, { timeout: 5000 });
    return { ok: true, error: null };
  } catch (error) {
    return {
      ok: false,
      error: normalizePingError(error),
    };
  }
}

function normalizePingError(error) {
  const output = [error.stdout, error.stderr, error.message].filter(Boolean).join("\n").trim();
  return output.split(/\r?\n/).slice(0, 2).join(" ").slice(0, 300) || "ping failed";
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
