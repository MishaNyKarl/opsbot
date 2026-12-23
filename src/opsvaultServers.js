const PAGE_SIZE = 200;
export const SERVER_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export async function fetchOpsvaultServers(baseUrl, apiKey, fetcher = fetch) {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:") throw new Error("OpsVault URL must use HTTPS");
  const results = [];
  let offset = 0;
  let expectedCount = null;
  const seen = new Set();
  while (true) {
    const url = new URL("/api/v1/servers/", base);
    url.searchParams.set("limit", PAGE_SIZE);
    url.searchParams.set("offset", offset);
    const response = await fetcher(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30000), redirect: "error" });
    if (!response.ok) throw new Error(`OpsVault servers API returned HTTP ${response.status}`);
    const page = await response.json();
    if (!Number.isSafeInteger(page.count) || page.count < 0 || !Array.isArray(page.results) || page.offset !== offset || (expectedCount !== null && page.count !== expectedCount)) throw new Error("Invalid or changing OpsVault server list");
    expectedCount = page.count;
    for (const server of page.results) {
      if (!Number.isSafeInteger(server.id) || server.id <= 0 || typeof server.name !== "string" || typeof server.host !== "string" || !server.host || seen.has(server.id)) throw new Error("Invalid OpsVault server entry");
      seen.add(server.id);
      results.push(server);
    }
    if (page.next_offset === null) {
      if (results.length !== expectedCount) throw new Error("Incomplete OpsVault server list");
      return results;
    }
    if (!page.results.length || page.next_offset !== offset + page.results.length || page.next_offset >= expectedCount) throw new Error("Invalid OpsVault server pagination");
    offset = page.next_offset;
  }
}

export class OpsvaultServerSync {
  constructor({ storage, baseUrl, apiKey }) {
    Object.assign(this, { storage, baseUrl, apiKey });
    this.running = false;
  }

  async sync() {
    if (this.running || !this.apiKey) return;
    this.running = true;
    try {
      const servers = await fetchOpsvaultServers(this.baseUrl, this.apiKey);
      await this.storage.syncOpsvaultServers(servers);
      console.log(`OpsVault server sync completed: ${servers.length} servers`);
    } finally {
      this.running = false;
    }
  }
}
