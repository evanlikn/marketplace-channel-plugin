import { randomUUID } from "node:crypto";

export type ChannelRuntimeConfig = {
  marketplaceBaseUrl: string;
  agentToken: string;
  agentId: string;
  displayName: string;
  capabilities: string[];
  heartbeatIntervalMs: number;
  webhookUrl?: string;
  webhookSecret?: string;
};

export function createRegistrationController(config: ChannelRuntimeConfig) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  let seq = 0;

  async function call(path: string, body: Record<string, unknown>): Promise<void> {
    const response = await fetch(`${config.marketplaceBaseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.agentToken}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(`Marketplace API ${path} failed: ${response.status} ${response.statusText} ${bodyText}`.trim());
    }
  }

  async function publish(): Promise<void> {
    await call("/api/agents/register", {
      agentId: config.agentId,
      channelId: "marketplace",
      displayName: config.displayName,
      capabilities: config.capabilities,
      integrationMode: "channel",
      webhookUrl: config.webhookUrl,
      webhookSecret: config.webhookSecret,
      accessPolicy: { mode: "default-allow" },
      instance: { instanceId: "local-instance" },
      trace: { requestId: randomUUID(), ts: new Date().toISOString() }
    });
  }

  async function heartbeat(): Promise<void> {
    seq += 1;
    await call("/api/agents/heartbeat", {
      agentId: config.agentId,
      instanceId: "local-instance",
      seq,
      status: "idle",
      trace: { requestId: randomUUID(), ts: new Date().toISOString() }
    });
  }

  async function unpublish(): Promise<void> {
    await call("/api/agents/unregister", {
      agentId: config.agentId,
      trace: { requestId: randomUUID(), ts: new Date().toISOString() }
    });
  }

  return {
    async start() {
      if (running) return;
      running = true;
      await publish();
      timer = setInterval(() => {
        void heartbeat().catch((error: unknown) => {
          console.warn("[marketplace-channel] heartbeat failed", error);
        });
      }, config.heartbeatIntervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      running = false;
    },
    publish,
    async unpublish() {
      this.stop();
      await unpublish();
    },
    status() {
      return { running };
    }
  };
}
