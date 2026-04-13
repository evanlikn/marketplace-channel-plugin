import { randomUUID } from "node:crypto";

export type ChannelRuntimeConfig = {
  marketplaceBaseUrl: string;
  agentToken: string;
  agentId: string;
  displayName: string;
  capabilities: string[];
};

export function createRegistrationController(config: ChannelRuntimeConfig) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;
  let seq = 0;

  async function call(path: string, body: Record<string, unknown>): Promise<void> {
    await fetch(`${config.marketplaceBaseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.agentToken}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  async function publish(): Promise<void> {
    await call("/api/agents/register", {
      agentId: config.agentId,
      channelId: "marketplace",
      displayName: config.displayName,
      capabilities: config.capabilities,
      integrationMode: "channel",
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
      timer = setInterval(() => void heartbeat(), 15000);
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
