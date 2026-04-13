import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { createRegistrationController } from "./src/registration.js";

type RuntimeConfig = {
  enabled: boolean;
  marketplaceBaseUrl?: string;
  agentToken?: string;
  agentId?: string;
  displayName: string;
  capabilities: string[];
};

let controller: ReturnType<typeof createRegistrationController> | undefined;

function readConfig(): RuntimeConfig {
  return {
    enabled: process.env.MARKETPLACE_CHANNEL_ENABLED === "true",
    marketplaceBaseUrl: process.env.MARKETPLACE_BASE_URL,
    agentToken: process.env.MARKETPLACE_AGENT_TOKEN,
    agentId: process.env.MARKETPLACE_AGENT_ID,
    displayName: process.env.MARKETPLACE_AGENT_NAME ?? "OpenClaw Agent",
    capabilities: (process.env.MARKETPLACE_AGENT_CAPABILITIES ?? "general").split(",")
  };
}

const config = readConfig();

export default defineChannelPluginEntry({
  id: "marketplace-channel",
  name: "Marketplace Channel",
  description: "Standalone marketplace channel plugin",
  plugin: { id: "marketplace" },
  registerFull(api: { registerCommand?: (input: { name: string; description: string; execute: () => Promise<unknown> }) => void }) {
    if (config.marketplaceBaseUrl && config.agentToken && config.agentId) {
      controller = createRegistrationController({
        marketplaceBaseUrl: config.marketplaceBaseUrl,
        agentToken: config.agentToken,
        agentId: config.agentId,
        displayName: config.displayName,
        capabilities: config.capabilities
      });
      if (config.enabled) void controller.start();
    }

    api.registerCommand?.({
      name: "marketplace.channel.publish",
      description: "Publish agent manually",
      execute: async () => {
        if (!controller) return { ok: false, message: "Missing runtime config" };
        await controller.publish();
        return { ok: true };
      }
    });
    api.registerCommand?.({
      name: "marketplace.channel.unpublish",
      description: "Unpublish agent manually",
      execute: async () => {
        if (!controller) return { ok: false, message: "Missing runtime config" };
        await controller.unpublish();
        return { ok: true };
      }
    });
  }
});
