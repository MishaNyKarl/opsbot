export class OpsvaultIdentity {
  constructor({ baseUrl, secret }) {
    this.baseUrl = baseUrl;
    this.integrationSecret = secret;
  }
  get configured() { return Boolean(this.integrationSecret); }
  async call(path, payload) {
    if (!this.configured) throw new Error("Связь с OpsVault временно не настроена.");
    const base = new URL(this.baseUrl);
    if (base.protocol !== "https:") throw new Error("Для связи с OpsVault нужен HTTPS.");
    const response = await fetch(new URL(`/api/v1/opsbot/${path}/`, base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.integrationSecret}` },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.detail || "OpsVault временно недоступен.");
      error.status = response.status;
      throw error;
    }
    return data;
  }
  status(user) { return this.call("link/status", this.identity(user)); }
  inspect(users) { return this.call("link/inspect", { telegram_ids: users.map((user) => Number(user.telegramId)) }); }
  resources(user) { return this.call("resources", this.identity(user)); }
  totp(user, targetId) { return this.call("totp", { ...this.identity(user), target_id: Number(targetId) }); }
  secret(user, kind, targetId) { return this.call("secret", { ...this.identity(user), kind, target_id: Number(targetId) }); }
  start(user) { return this.call("link/start", this.identity(user)); }
  register(user) { return this.call("register", { ...this.identity(user), ...user.opsvaultDraft }); }
  identity(user) { return { telegram_id: Number(user.telegramId), telegram_username: user.username || "" }; }
}
